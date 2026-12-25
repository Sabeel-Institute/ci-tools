# Screens and layout

## A control ignores your theme colours
`Switch` ignores `thumbColor`/`trackColor`, and the RNW-specific
`activeThumbColor`/`activeTrackColor` are gone in 0.21 — it renders Material
teal. Build toggles from `Pressable` and views you control. Assume any RNW
control wrapping a platform widget may not be themeable, and confirm with a
screenshot rather than trusting the props.

## One icon stays blank on a slow connection, and Sentry reports "12000ms timeout exceeded"
On web, `@expo/vector-icons` loads its font from the first `Icon` to mount:
that icon renders an empty `<Text />` until expo-font's `loadAsync` resolves,
and on web `loadAsync` waits on `fontfaceobserver` with a 12 s limit. On a slow
connection the check gives up and rejects, and nothing catches it:
`componentDidMount` awaits it with no catch, and expo-font's own try/catch
cannot see the async rejection (upgrading expo-font does not help). So that
one icon, usually the first in the nav, stays blank for the session, and an
unhandled rejection reaches your error reporter. Every icon that mounts later
draws, because `loadAsync` injected the `@font-face` rule synchronously and
`Font.isLoaded` on web only checks that the rule exists.

Fix: start the load yourself before anything renders, from a web-only seam
(`iconFont.web.ts` beside a native no-op), and drop the rejection:

```ts
// iconFont.web.ts, called from index.ts before registerRootComponent
export function loadIconFont(): void {
  Icon.loadFont().catch(() => {}); // a timed-out check, not a failed font
}
```

The rule is in place before the first icon mounts, so every icon sees the
font as loaded and draws; the browser swaps the glyphs in when the file
arrives. Prove it in Playwright: `page.route` the font with a 15 s delay, sign
in, and assert every nav icon has glyph text and no `pageerror` arrives. Run
the same check without the call to see it fail (the timeout reaches the page).
A smaller font (a subset holding only the glyphs you use) makes the timeout
rarer, but does not remove it.

## `accessibilityState` reaches the screen and never the DOM
react-native-web 0.21 maps none of `accessibilityState.checked`, `.selected`
or `.expanded` to ARIA: the rendered element carried the active background or
thumb position and no state attribute, so a browser screen reader cannot tell
on from off, and `getByRole('switch', { checked: true })` or `{ expanded: true }`
finds nothing. Pass the ARIA prop as well, with the same value:

```tsx
<Pressable accessibilityRole="switch" accessibilityState={{ checked: on }} aria-checked={on} />
<Pressable accessibilityRole="button" accessibilityState={{ selected }} aria-pressed={selected} />
<Pressable accessibilityRole="button" accessibilityState={{ expanded }} aria-expanded={expanded} />
```

## A raw DOM element inside your app renders in Times, at the wrong size
The moment you mount something react-native-web did not render — a
`contenteditable` from a rich-text library, a third-party web widget, anything
reached through a `.web.tsx` seam — its text comes out in the browser's default
serif at the browser's default size, sitting inside an app that is otherwise
sans.

RNW resolves `fontFamily: 'System'` to a font stack and writes it onto **each
`Text` element's own class**. It never sets it on `body`, and `View` does not set
it either, so there is nothing in the ancestor chain for a foreign element to
inherit. Font size is the same story: your app has a type scale, the UA has
`16px`, and a bare element gets the UA's. A `TextInput` on native is a third
answer again (RN defaults to 14), so the same editor can differ from the app in
one direction on web and the other on native.

Nothing catches this. Colour lint rules do not look inside CSS strings, the
element is styled correctly by every assertion you wrote, and the layout is not
broken — only the typeface is, and only in a region you probably screenshot
rarely because it is behind an "edit" affordance.

Set the font explicitly on the foreign element, from the same tokens the app
uses, and be careful about specificity: an **inline** `fontSize` beats the class
rule you added, so keep both in one place rather than half in each.

Then assert it by comparison, not by restating the stack:

```js
const f = await page.evaluate(() => {
  const norm = (v) => v.replace(/\s+/g, '').replace(/"/g, '').toLowerCase();
  const foreign = document.querySelector('[contenteditable="true"]');
  const native = /* any element RNW rendered, e.g. a button's text node */;
  return {
    a: norm(getComputedStyle(foreign).fontFamily),
    b: norm(getComputedStyle(native).fontFamily),
  };
});
// a === b, computed against a real rendered control — hardcoding the expected
// stack would just restate the assumption that produced the bug.
```

## A swipe pager puts EVERY page in the accessibility tree at once
A carousel/pager built on a horizontal `ScrollView` lays out all its pages —
that is how swiping works — so all of them are in the accessibility tree
simultaneously. Sighted users see one page; a screen reader walks every page's
content with nothing to say which page it is in, and any control the page
template repeats is announced once per page ("Add card", nine times).

It also breaks test selectors in a way that looks like a product bug: a
role-based lookup for a control that is visually unique resolves to N elements
and fails as a strict-mode violation.

Hide the off-screen pages, using all three spellings, because they are three
platforms' names for the same idea:

```jsx
<View
  aria-hidden={!onScreen}                                     // react-native-web
  accessibilityElementsHidden={!onScreen}                     // iOS
  importantForAccessibility={onScreen ? 'auto' : 'no-hide-descendants'}  // Android
>
```

**Verify against the accessibility TREE, not the DOM.** `querySelectorAll`
returns `aria-hidden` nodes happily, so a DOM-based audit reports identical
numbers before and after the fix and the fix looks ineffective. Playwright's
role engine skips `aria-hidden` subtrees — the same rule a screen reader
follows — so a role-locator count is the tree count. Assert BOTH, because
`tree === 1` alone also passes when the screen renders nothing:

```js
const tree = await page.getByRole('button', { name: 'Add card', exact: true }).count();
const dom  = await page.evaluate(() => document.querySelectorAll('[role="button"]').length);
// expect tree === 1 && dom > 1
```

(`page.accessibility.snapshot()` is removed in current Playwright — reach for
role locators instead.)

## Pager BUTTONS flip the header back and forth; swiping does not
Symptom: tapping a next/prev arrow makes the header name the new page, snap back
to the old one, then settle on the new one — a visible stutter on one tap. The
same move by SWIPE is clean, which is what makes it look like a rendering
glitch rather than a logic bug.

The button handler does two things: it sets the page state immediately, so the
header answers the tap, and then calls `scrollTo({ animated: true })`. That
animation fires `onScroll` every frame, and your handler rounds
`contentOffset.x / width` back to a page index — which for the first half of the
animation is still the page being LEFT. So the handler overwrites the state you
just set, then corrects itself on arrival. A finger never does this, because it
moves the offset itself and nothing sets the index ahead of it.

Filter the frames a programmatic scroll passes through:

```jsx
const animatingTo = useRef(null);

function goTo(i) {
  animatingTo.current = i;
  setPage(i);                                   // header answers the tap
  scroller.current?.scrollTo({ x: i * width, animated: true });
}

function onScroll(e) {
  const next = Math.round(e.nativeEvent.contentOffset.x / width);
  if (animatingTo.current !== null) {
    if (next === animatingTo.current) animatingTo.current = null;
    return;                                     // ignore the pages in between
  }
  if (next !== page) setPage(next);
}
// onScrollBeginDrag clears the ref: a finger beats an animation, and without
// this an interrupted animation leaves the header stuck forever.
```

**A screenshot cannot catch this** — the settled state is correct. Sample the
header during the transition instead, collapse consecutive duplicates, and
assert you see at most two values.

## A paged horizontal ScrollView paints the WRONG page first
Symptom: coming back to a screen that restores a remembered page, the header
names one page while the body shows another — and if that other page is empty it
reads as "my data is gone".

Restoring page state is synchronous, restoring scroll position is not. A
`scrollTo` from `onLayout` (or deferred a frame) runs after a paint, so the first
frame shows offset 0 under a header that already says page N. `contentOffset`
looks like the fix but is only reliably honoured on **mount** — setting it on an
already-mounted ScrollView is not applied on Android.

What works: measure the width on a **wrapper**, mount the ScrollView only once
the width is known, scroll from **`onContentSizeChange`** (the first moment the
pages exist and a scroll can land), and keep it invisible until it is on the
right page — a blank frame beats a wrong one. Guard the reveal on "is there
actually a page to restore", or a remembered index that no longer exists (columns
deleted since) leaves the screen permanently blank.

## Verifying a horizontal pager by dumping text LIES to you
`uiautomator dump` returns every page of a horizontal ScrollView, on-screen or
not, because they are all in the hierarchy. Grepping the dump for a column's text
"finds" it regardless of scroll position, so a broken pager looks fine and a
fixed one looks broken.

Check the node **bounds** — an off-screen page collapses to zero or negative
width — or take a screenshot and look. This is the same class as a green web
suite proving nothing about a native layout: the check ran, and measured
something other than what you asked.

## A screen renders on web but is BLANK on device
Header and buttons draw; the main content does not.

A View with **no flex** between a `flex: 1` container and a `flex: 1` child sizes
to its *content*, so the child collapses to zero height on native. Anything that
sizes to its own content (a header row) still draws, which makes it look like
one section is missing rather than the layout being broken.
react-native-web resolves the same tree differently, so web looks fine
throughout.

Suspect any conditional style that can evaluate to `undefined`:

```jsx
<View style={capped ? styles.capped : undefined}>   // collapses on native
<View style={[!scroll && styles.fill, capped ? styles.capped : null]}>  // fixed
```

**Never diagnose this from the web build.** The web/native divergence *is* the
bug.

## Android Back / edge-swipe exits the app instead of going back
A hand-rolled navigation stack is invisible to Android, so the OS sees an
activity with nothing to pop and leaves the app from any screen.

```ts
BackHandler.addEventListener('hardwareBackPress', () => {
  if (stack.length > 1) { pop(); return true; }  // consume
  return false;                                   // at root, let Android exit
});
```

Returning `false` at the root is deliberate — exiting from the first screen is
what people expect. `BackHandler` is a no-op shim on react-native-web, so it is
safe to call unconditionally. Browser Back is a *separate* problem: a custom
stack pushes no history entries.

## Giving every screen a URL makes every screen reachable by every ROLE
The moment a linking config exists, each registered screen has an address, and
an address can be requested by anyone signed in. If one navigator holds the
screens for two populations — staff and members, teacher and student, admin and
customer — each can now land on the other's.

Nobody types these URLs. **A browser tab outlives the person signed into it.**
On a shared device the first user finishes on some deep page, signs out, the
next signs in, and the router restores the stored path under the new account.
Every query on that screen is then denied, one report per listener, from a
screen the app never offered.

Security rules still hold, so nothing leaks — which is exactly why this survives
review. What ships is the *wrong screen*, fully rendered: forms, action buttons,
headings addressed to someone else, all inert.

**Register only the screens a role may use, and build the linking config from
the same split.** A path outside the current role then matches nothing and the
container falls back to the initial route — their own home, which is the right
answer. Conditional children work directly:

```tsx
{isMember ? <Stack.Screen name="MyItems" …/> : <>{/* every staff screen */}</>}
```

Two follow-ons. A screen genuinely used by both goes in a shared table included
by each, so it is explicit rather than accidental. And an assertion that the
route merely *renders* is not enough — check the other role's URL yields their
own home, because "the screen is blank" and "the screen is forbidden" look alike.

## A wrapping button row CRUSHES its buttons on device, but not on web
A row of controls styled `flexDirection: row, flexWrap: wrap` with items at
`{ flexGrow: 1, flexShrink: 1, flexBasis: 150 }` looks correct on
react-native-web at every width — items either share a line evenly or wrap. On
device, Yoga will instead **squeeze** a line that does not quite fit, and it does
not distribute the squeeze evenly: one button ends up a fraction of its
neighbour's width, narrower than its own label, which then breaks *mid-word*
("Publ / ish"). **Set `flexShrink: 0`** on the row items: a line then either fits
or wraps, and both are readable. Keep `flexGrow: 1` so a lone button still fills
the row, and add `maxWidth: '100%'` for the one case shrink was covering (a basis
wider than the container on a very narrow screen).

Two things make this expensive to find: it does not reproduce under
react-native-web at *any* viewport width, and it is metric-dependent enough that
you may not reproduce it on your emulator either (density and font-scale sweeps
can all come back clean while a real phone shows it). When you cannot reproduce
the trigger, **fix the mechanism** — with shrink disabled a control cannot be
narrower than its basis regardless of *why* the line did not fit — and say
plainly that the trigger is unconfirmed.

## Text with `numberOfLines` PAINTS OVER its neighbour on device, invisibly on web
A `<Text numberOfLines={1}>` sharing a flex row with a sibling — an icon button,
a chevron, a count — needs **`flexShrink: 1`**. Without it Yoga measures the text
against the row's *full* inner width, then lays it out *beside* the sibling, so
the row's content is wider than the row. `numberOfLines` does not save you: the
text still truncates with an ellipsis, at the wrong width, so it looks
deliberate.

What makes it expensive is the platform split. **RNW gives `View` a default
`overflow: hidden`, so web clips the overrun and looks perfect.** Native `View`
defaults to `overflow: visible`, so on device the text is drawn *on top of* the
neighbouring control — a long title sitting across a "‹ Prev" button, which
reads as a rendering glitch rather than a layout bug. Every screenshot you take
in the browser will say the screen is fine.

Audit for the shape rather than the symptom: grep `numberOfLines` and check each
one is either `flexShrink: 1`, `flex: 1`, or the row's only child. Two details
worth deciding once:

- The **centred** variant is the one people forget — a `justifyContent: center`
  row still needs shrink, and it is easy to write `!center && styles.shrink`
  reasoning that centring somehow constrains the width. It does not.
- Where the text *is* the row, with empty space above and below it, prefer
  `numberOfLines={2}` with `textAlign: 'center'` over truncating at one line.

Prove it with geometry, not eyeballs: in Playwright, compare the text's
`getBoundingClientRect().right` against the sibling control's `left`. That check
is meaningful even on web, where the clipping hides the overlap.

**Comparing two elements to each other is safe; comparing one to the VIEWPORT
depends on the scrollbar, so measure before believing either story.**

Measured on Playwright's bundled headless Chromium on Linux: the scrollbar is an
**overlay**, and the inset is **zero** — at the document level and on an
`overflow-y: scroll` element alike.

```
viewport 320 · innerWidth 320 · documentElement.clientWidth 320
scroller rect 320 · scroller clientWidth 320 · inset 0
```

So on that runner `innerWidth` and the layout box are the same number and none of
this matters. `--disable-features=OverlayScrollbar` does **not** flip it back, so
do not spend time trying to reproduce the classic case there.

It matters where a **classic** scrollbar is in effect — another OS, a headed run,
a different browser — because it takes ~15px out of the layout box, and the two
common checks then fail in *opposite* directions:

| check | with a classic scrollbar |
|---|---|
| "is this column centred?" vs `innerWidth` | false **positive** — a centred column reads ~7px off |
| "does the page bleed?" as `scrollWidth - innerWidth` | false **negative** — under-reports, hiding up to ~15px of real overflow |

The false negative is the one to care about: a guard that quietly under-reports
still catches large overflows, so it degrades invisibly rather than going red.

Measuring against the layout box costs nothing and is right on both kinds of
runner, so just do it and stop thinking about scrollbars:

```js
const vw = Math.min(document.documentElement.clientWidth, window.innerWidth);
// and for a scroll container:
const inner = { left: el.getBoundingClientRect().left + el.clientLeft,
                width: el.clientWidth };
```

## Button labels break mid-word at large accessibility font sizes
`allowFontScaling` is on by default, so a user at Android's largest font setting
(scale 2.0) renders your 15sp label at 30sp. A single word wider than the button
does not shrink or ellipsise — it **breaks mid-word**: "Submit att / endance".
Fix it on the shared button primitive, not per screen:
`numberOfLines={2} adjustsFontSizeToFit minimumFontScale={0.7}`. Two lines lets a
multi-word label wrap at a word boundary (which is fine and readable); the font
only scales down when a single word still will not fit. Do not simply pin
`numberOfLines={1}` — that truncates, and do not disable font scaling, which is
an accessibility setting the person deliberately chose. Sweep `adb shell settings
put system font_scale 2.0` before shipping any dense control-heavy screen.

## Emoji arrows ignore text colour
`◀`/`▶` render as colour glyphs. Use text-presentation characters (`‹`, `›`, `▾`)
or draw them.

## Branch layout on WIDTH, not platform
A tablet deserves the desktop layout; a narrow window deserves the phone one.
Treat drag-and-drop as a *capability* layered on the wide layout, not a platform
feature.

## The desktop view is a phone screen stretched sideways
A phone-first app opened on a laptop looks amateurish: full-width primary buttons
become bars all the way across the window, list rows are wide mostly-empty
strips, and a single capped column strands the content in whitespace. Nothing is
"broken" — it is just the phone layout with the width turned up, and it reads as
unfinished on the monitors most desk users have.

The shapes that are right on a phone are wrong on a desktop, so make them
**responsive to width**, not fixed:

- **Buttons.** Full-width is a good primary-action shape on a phone; on a wide
  screen a standalone button should size to its label. Bake this into the button
  primitive (`alignSelf: isWide ? 'flex-start' : 'stretch'`), so every screen is
  fixed at once — a button inside a row is already content-width, so only the
  stretched column-child case changes. Keep a `block` escape hatch: the rare
  single-action screen (sign-in) whose one primary button should still span its
  container looks stranded when that button shrinks to its label.
- **Reading columns vs. grids are different maximums.** Text and forms want a
  *narrow* column (~640) so lines stay readable and fields aren't stretched;
  card LISTS want a *wide* column and a **grid** that flows into as many columns
  as fit (`flexWrap` + `flexBasis` ~250px, capped so a lone last card doesn't
  stretch), collapsing to one column on a phone. A single `maxWidth` for
  "content" cannot serve both — give the screen wrapper a `width` variant
  (`read` / `list` / `full`).
- **Native form controls size to their widest option, not the current one.** A
  `<select>` reserves collapsed width for its longest `<option>`; a short current
  value then sits in a box sized for the longest one. `field-sizing: content`
  makes it hug the selection (progressive enhancement — it no-ops on older
  engines).
- A persistent nav bar changes what each screen needs: a tab-root screen reached
  only from the bar is never pushed, so its per-screen Back button is dead and
  sits stranded — drop it.

You cannot reason your way to "it looks designed" — **open it at a real desktop
width** (1400–1600 in Playwright) *and* at a phone width, and look. The 840px
column that looks fine in a review is the tell.

## A spinner sized to ring a button lands ON the button (Android)
`ActivityIndicator` given a numeric `size` draws its arc well inside its bounds
on Android, so sized a few pixels larger than a round button it sits on the
button's rim. react-native-web draws the circle at the bounds, so the browser
looks right. Draw the ring yourself: a bordered circle with one side in the
accent, rotated on the native driver (a web animation on the web).

## Scroll targets must use the row PITCH, not the row height
`scrollTo({ y: index * ROW_HEIGHT })` drifts by one gap per row whenever rows
have a margin. Four pixels is invisible at row two and most of a row by row
twelve, so the far end of a list scrolls to the wrong item. Derive one
`ROW_PITCH = ROW_HEIGHT + ROW_GAP` and use it for the row, the scroll and the
height cap.

And do not FIX the row height at all: text scales with the reader's system font
size, so a fixed height clips names at large accessibility settings. Use a
minimum and measure the real pitch from the first row's `onLayout`.
