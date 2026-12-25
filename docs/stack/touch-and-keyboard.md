# Touch, gestures, popovers and the keyboard

## A button in a dialog does nothing, then works on the third tap
Reported as slowness — "there's no immediate response, sometimes several
seconds" — because from the outside a tap that is discarded and a tap that is
slow look identical. It is neither: the taps are being eaten.

The shape is a scrolling container with a text field in it and the button that
acts on that field. A sheet, a picker with a filter above the rows, an inline
composer inside a list. You tap the button, nothing happens, you tap again.

`ScrollView`'s default is `keyboardShouldPersistTaps="never"`, and React
Native's own source says what that does:

> the keyboard is up, `keyboardShouldPersistTaps` is `'never'` (the default),
> and a new touch starts with a non-textinput target (in which case **the first
> tap should be sent to the scroll view and dismiss the keyboard, then the
> second tap goes to the actual interior view**)

The scroll view returns `true` from `onStartShouldSetResponderCapture`, so it
takes the responder in the **capture** phase and the `Pressable` under the
finger never becomes responder. `onPress` never runs — and, the tell that
separates this from every "my handler is slow" theory, **the control never
shows its pressed state either**.

**Under edge-to-edge on Android it does not stop at one tap.** The guard is "a
`TextInput` is focused AND a soft keyboard may be open", and the second half is
`_keyboardMetrics != null`, cleared by `keyboardDidHide` — an event RN does not
reliably deliver when the IME is tracked through WindowInsets. The keyboard goes
away, the field keeps focus (the caret is still blinking in it), and the scroll
view goes on eating taps with nothing on screen to explain why.

Confirm it from a screen recording before changing anything, because "slow" and
"discarded" need different fixes and the user cannot tell them apart:

- Step through frames and find the touch indicator (enable *Show taps* in
  developer options). If it is inside the control's bounds, delivery is fine.
- Sample the control's **fill colour** across the tap. `Pressable` renders a
  pressed style; measure it rather than eyeballing it. A tap that leaves the
  fill at full strength never started a press, which is a different bug from a
  press whose handler took a second.
- Check whether a caret is still blinking in a field elsewhere on screen. That
  is the precondition, and it survives the keyboard being dismissed.

The fix is `keyboardShouldPersistTaps="handled"` on every scroller that
contains controls: a tap a child handles reaches it, a tap nothing handles still
dismisses the keyboard. `"always"` is right only for a scroller with nothing
tappable in it.

**Guard it with lint, not a test.** If your e2e is Playwright — and on this
stack it is, because the web surface is the one a browser can drive — no test
you can write will see this: it is native responder behaviour with no DOM
equivalent. A green suite says nothing at all here.

```js
// eslint.config.mjs — the bar is "say something", not "say handled";
// `always` is a legitimate answer, silence is not.
{
  selector:
    'JSXOpeningElement[name.name=/^(ScrollView|FlatList|SectionList)$/]' +
    ':not(:has(JSXAttribute[name.name="keyboardShouldPersistTaps"]))',
  message: 'Set keyboardShouldPersistTaps — the default eats the next tap.',
}
```

Two traps in placing that rule. `no-restricted-syntax` is one rule name, and
**flat config replaces a rule rather than merging it** — a second block setting
it over the same files silently disables the first, and `npm run lint` still
passes. Declare the selector sets as constants and spread every set that applies
into each block. Then prove the rule can fail: introduce one violation of *each*
set, see both errors, revert. A green run you have not falsified is not evidence
the rule is live.

## Two adjacent icon buttons and you keep hitting the wrong one
Reported as "you have to use the very tip of your finger" to tell two icons
apart — often a save/cancel pair, where the cost of a mis-hit is highest.

`hitSlop` does not enlarge an element. It paints an invisible margin **outside**
it, and neighbours' margins **overlap**: two icons 4px apart with 12px of
horizontal slop each share a 20px band belonging to both, and which one receives
the touch is arbitrary. The gap being smaller than the combined slop is the whole
bug, so it appears exactly where controls are tightest and matters most.

Give the control a real laid-out box instead — `minWidth`/`minHeight` of 44 with
the ink centred inside it. Laid-out boxes cannot overlap, so adjacent targets are
always unambiguous, and 44 is the platform accessibility minimum rather than a
number that felt right. Rows of these then want a SMALL gap, not a large one: the
separation is already inside the target, and keeping the old gap can push a
one-row control bar past a phone's width.

Audit for this by measuring, not squinting: assert the rendered boxes are 44×44
and that the gap between them is ≥ 0.

## The keyboard covers the field you are typing into
Under **edge-to-edge** (`edgeToEdgeEnabled=true`, the default on newer Android)
two things stop working at once, and neither announces itself:

- `android:windowSoftInputMode="adjustResize"` no longer shrinks the window, so
  the keyboard **overlays** content;
- React Native's own `Keyboard` events **do not fire at all**.

That second one is the trap. The obvious fix — listen for `keyboardDidShow` and
add bottom padding — compiles, runs, throws nothing, and does **nothing**,
because the listener never fires. It looks like a fix and is inert.

Use **`react-native-keyboard-controller`**, which tracks the IME through
WindowInsets — the only mechanism that survives edge-to-edge:

```tsx
<KeyboardProvider>            {/* must wrap the app */}
  <KeyboardAwareScrollView keyboardShouldPersistTaps="handled" bottomOffset={96}>
```

It is native-only with **no web implementation**, so put it behind a platform
seam and let web use a plain ScrollView — browsers already scroll a focused
input into view. Verify the native library does not reach the web bundle.

Also set **`keyboardShouldPersistTaps="handled"`** regardless. Without it the
first tap while the keyboard is up only dismisses the keyboard, so the button
under your finger never fires and every submit appears to need two taps.

**Known remaining gap:** `bottomOffset` clears the *focused field*, not the
submit button beneath it. On an emulator that button can stay behind the
keyboard even with a generous offset. Emulator IME inset behaviour diverges from
real hardware — confirm on a device before concluding either way.

**A `Modal` needs the same treatment, separately.** A dialog is a window of its
own, and the keyboard overlays it just the same: a centred panel goes on
centring on the whole screen, so the last button of a tall dialog — its Cancel —
sits under the keys, and the page's `KeyboardAwareScrollView` does not reach
it. Wrap the modal's content in the library's
`<KeyboardAvoidingView behavior="padding">` (it watches `Modal`s for the IME on
Android), so the panel centres in the room above the keyboard; cap the panel's
height so its body scrolls. Or, for a shared dialog component, read
`useKeyboardState((k) => k.height)`, which follows the IME into the dialog's
window too (`ModalAttachedWatcher` in its Android source), and add it to the
backdrop's bottom padding; call it before any early return. Behind the same web
seam — a browser resizes the page for its own keyboard.

**Proving it takes a screenshot; Maestro cannot tell.** A "tap Cancel with the
keyboard up, the dialog closes" step passed with the lift removed: Maestro taps
an element's centre, and a button mostly under the keys can still have its
centre above them. Nor can it see a spacer the keyboard's height: React Native
gives a `testID` a resource-id only through its accessibility delegate, and
Android leaves an empty view out of the tree even with
`importantForAccessibility="yes"` and `collapsable={false}`. The window behind
the dialog is not in the hierarchy either, so nothing on the page beneath can
anchor a relative assertion. Take the screenshot with the keyboard up, and run
the flow once with the height forced to 0 to see the difference in it.

## There is no dropdown primitive in React Native
Use a platform seam: `<select>` on web (keyboard nav, type-ahead and scrolling
for free), a height-bounded modal list on native. Rendering one button per option
is the trap — fine with three options, fills the screen with twelve.

## Your popover is positioned correctly and something still draws over it

The floating layer — an autocomplete list, a menu, a tooltip — lands exactly
where you meant, carries `zIndex: 10` and `elevation: 8`, and a control further
down the screen still paints across it. Raising its `zIndex` changes nothing.

**react-native-web gives every `View` `position: relative` AND `zIndex: 0`.** So
every View in your tree is a stacking context, and a `zIndex` inside one cannot
out-paint anything outside it, at any value. The popover is sealed in by its
nearest positioned ancestor.

The trap is that **lifting the ancestor appears to fix it.** Raise the box that
holds the editor and the button beside the popover stops covering it — so the
bug looks closed. It is not: the popover is still sealed, just one level higher,
and the next section down the page — a sibling of the box you raised, not of the
popover — still draws over the BOTTOM of the list. That half-fix survives review
because the symptom that was seen is gone.

**Render floating layers at the app root, not in place.** One layer as the last
child of the root, positioned in SCREEN coordinates, publishes to it from
wherever the anchor is measured. Keep the placement arithmetic relative to the
field — that is what makes a sideways clamp mean "inside the field" — and add
the field's own origin at the one point where you hand it over. Nothing can seal
it in, because nothing is above it. Two details that bite: the layer needs
`pointerEvents="box-none"` or it swallows every touch in the app, and it should
be fed by an external store rather than a context holding a node, or every
keystroke that filters the list re-renders the whole app.

**Check it with `elementFromPoint`, on EVERY row.** Position assertions cannot
see this: *where is it* and *what is on top of it* are different questions, and a
suite that only asks the first stays green through the entire bug.
`elementFromPoint` at a row's centre asks the question a click asks, so it cannot
be satisfied by a stacking rule that looks right and resolves differently —
assert the element it returns IS the row (or inside it).

Probe every row, not the first. A list drawn downward is covered from the
BOTTOM, so the first row is the one least likely to be affected and a first-row
check passes cleanly against exactly this bug. Widen the query so more than one
row is showing before probing — one candidate is never far enough down to reach
anything — and click the LAST row, which is what a covered row cannot do: an
automation framework's actionability check fails on precisely that.

## A popover opens and closes itself a fraction of a second later

It appears in the right place, then disappears on its own. On web it is fine at
every width. The give-away is that every appearance lasts the SAME length of
time — if that constant matches a blur timeout in your own code, the popover is
not closing, it is being closed because the field lost focus.

**Suspect a `zIndex` on an ancestor of the focused input.** In one measured
case, a style putting `zIndex`/`elevation` on the focused `TextInput`'s ancestor
at the moment the popover opened cost the field its focus; removing it was the
fix. The mechanism is UNPROVEN — worth saying, because the obvious explanation
is wrong: `ViewGroupDrawingOrderHelper` only computes a custom drawing order,
and under Fabric `ReactViewGroup.updateDrawingOrder` is a no-op with the comment
"z-order is managed at the C++ layer". A Fabric reorder applied as remove+insert
would detach and re-attach the view and would explain it, but read the source
for your version before repeating that as fact.

Either way the rule is cheap and safe: do not put `zIndex` on an ancestor of a
focused input. Use `elevation` for draw order on Android, or better, render the
floating layer at the app root so nothing needs lifting. CSS `z-index` reparents
nothing, so the web build stays green throughout — this is a device-only seam.

Never put `zIndex` on an ancestor of a focused input. For draw order on Android
use `elevation`, which raises the layer without touching the view tree. Better
still, don't lift anything: render the floating layer at the app root, where it
needs no help out-painting anyone.

**Diagnosing it is a frame count, not a log.** Screen-record the device, extract
frames at the native rate, and establish the ORDER — does the popover appear
before or after the keyboard starts moving? Here the popover appeared with the
keyboard fully up and the keyboard began dismissing ~80ms later, which rules out
"the keyboard closed and took the popover with it" and points at the mount. Then
measure every appearance: a constant duration is a timer, and the timer names the
file to open.

## A hand-rolled slider/drag works on web but freezes on device
A custom `PanResponder` drag bar (slider, scrubber) inside a `ScrollView` is
fine on web — the pointer maps to a mouse and nothing competes for it — and
fails on device: a real finger-drag always has a vertical component, the native
ScrollView claims the gesture, the pan terminates, and the thumb freezes while
the finger keeps moving. `onPanResponderTerminationRequest: () => false` does not
reliably override the *native* ScrollView on Android. Stop hand-rolling the
gesture and use the native **`@react-native-community/slider`**, which consumes
touch at the platform level. Two things that bite when you switch:
- It has **no web build** (no `browser` field, no `.web.js`) — importing it into
  a shared component breaks the web bundle. Add a `Scrubber.web.tsx` seam that
  keeps the PanResponder version (which worked on web) or an `<input
  type="range">`.
- After a programmatic seek, the player keeps emitting the OLD position for a
  beat; bind the slider to the shown position and ignore progress ticks until the
  player reports a value near the seek target, or the thumb snaps backwards the
  instant you release it.

## You cannot verify a drag gesture with `adb` — it can't simulate an RN pan
`adb input swipe` and even discrete `adb input motionevent DOWN/MOVE/UP` do NOT
produce a faithful continuous React Native pan: `gestureState.dx` stays near zero
or oscillates instead of accumulating, so a drag "test" lands nowhere near the
target and looks broken even when the code is correct (and looks fine even when
it isn't). Do not trust adb to prove a JS pan works or fails. A *native*
component (the slider above) does respond to `adb input swipe` because it handles
raw touch — which is one more reason to prefer it: it's the only version you can
actually drive headlessly. For a JS PanResponder, the ground truth is a real
device (or logging the `dx`/grant/terminate sequence from logcat to see what the
responder actually received).

## A reorderable list wants a drag handle, not up/down buttons
When the *order* of a list is user-controlled (board columns, a sortable set of
options), reorder it by **dragging a handle**, not with per-row ↑/↓ buttons. The
buttons are one tap per position, read as unfinished, and don't scale. This stack
ships **no gesture library** (no reanimated / gesture-handler — a deliberate
omission), so hand-roll the drag rather than pulling one in: an HTML5-drag
`.web.tsx` (`draggable` + `onDragStart/onDragOver/onDrop`, reusing the board's
card-drag pattern) and a PanResponder `.tsx` sibling, both with a
`drag-indicator` handle. A short list (a handful of rows, fixed row height, no
nested scroll) is very hand-rollable; measure one row, translate the dragged one,
swap indices past the half-row line, commit on release. Adding
reanimated+gesture-handler for this would be a major architectural change — don't,
without a deliberate decision.

## A `busy` flag is state, so it cannot stop a same-frame double tap
`const [busy, setBusy] = useState(false)` plus `disabled={busy}` is the usual
guard, and it is a frame late: two taps inside one frame both read the value from
before the first, and the DOM still carries the old handler because React has not
re-rendered. It covers a slow double tap and nothing faster.

Where a duplicate is genuinely harmful — a native single-slot API, a payment, a
non-idempotent write — gate on a **ref**, read and written synchronously in the
handler, and keep the state purely for rendering. Write both through one
begin/end pair so they cannot drift.

```tsx
const busyRef = useRef<string | null>(null);
const begin = (id: string) => {
  if (busyRef.current !== null) return false;   // synchronous, no render needed
  busyRef.current = id;
  setActive(id);                                 // for the UI only
  return true;
};
```

Check the flag reaches the control, too. A panel where every other button took
`disabled={busy}` had exactly one action that did not, and that was the one that
broke.

## A submit button "does nothing" for seconds, so users tap it repeatedly
Firestore's `addDoc`/`updateDoc` promises resolve on **server acknowledgement**,
which can take many seconds on a phone. If the UI waits for that before clearing
the field or showing progress, the button looks dead.

Clear the input immediately and show a busy state; Firestore applies the write
locally, so the item appears on its own. Restore the text if the write actually
fails — losing what someone typed is worse than a moment of uncertainty. Disable
while in flight so repeated taps cannot post duplicates.

## Anything you render near a focused input is probably behind the keyboard
A keyboard-aware scroller positions the FOCUSED element and nothing else. Two
symmetrical failures follow, and neither is visible from the code:

- **Below the input**: the scroller leaves a fixed offset under the field (enough
  for its submit button, no more). An autocomplete or hint rendered in that gap
  is simply under the keyboard. Symptom: you type `@`, see the list's *heading*
  and no rows at all.
- **Above the input**: content inserted above a field that is ALREADY focused
  pushes it down, and the scroller does not re-run — so the list is visible and
  the box you are typing into is not.

The fix for both is to take the popover out of layout: `position: 'absolute'`
with `bottom: '100%'` on a wrapper around the field. The field never moves from
where the scroller put it, and the list floats over whatever is above.

```tsx
<View>                                  {/* relative by default */}
  {open ? <View style={{ position: 'absolute', bottom: '100%',
                         left: 0, right: 0, zIndex: 10, elevation: 8 }}>…</View> : null}
  <TextField … />
</View>
```

`zIndex` AND `elevation` — web/iOS stack on the first, Android on the second.

**Screenshot each attempt on a device.** All three states here — invisible below,
field-hidden above, correct as a popover — looked equally fine in the source.

## A nested ScrollView needs its own `keyboardShouldPersistTaps`
It is not inherited from the screen's scroll view. Without it the first tap on a
row while the keyboard is up only dismisses the keyboard; the press never fires
and the row reads as dead. A picker opened from a BUTTON never shows this,
because no keyboard is up — so the bug only appears in the one list that is used
while typing, which is the one nobody thinks to re-check.

No automated test can catch its removal on web, because web has no soft
keyboard. Say so out loud rather than implying the suite covers it.

## Closing an autocomplete on blur destroys the click that was about to pick
A click fires **mousedown → blur → click**. Hide the list on blur and the row is
gone before the click lands, so picking silently stops working — you trade a
popover that lingers for one that cannot be used.

Defer the close (~200ms) and let a focus cancel it. If the pick already refocuses
the input, it cancels its own pending close for free.

The two behaviours are one change and must be asserted together: "clicking away
closes it" AND "clicking a row still picks". Mutating the grace period to zero
should turn the SECOND one red — if it does not, the pick is not really covered.

## Key repeat is faster than a render
Held arrow keys fire about every 33ms; React re-renders in about 16. Two moves
can land against the same state value, so the highlight moves one step instead
of two and the list feels like it is sticking. Same fix as any state-vs-frame
race: keep a ref alongside and read it in the handler.
