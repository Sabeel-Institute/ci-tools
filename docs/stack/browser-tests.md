# Browser tests with Playwright

## Waiting for a nav label is not waiting for the screen
`await page.getByText('People').waitFor()` then acting on the list is a trap when
"People" is ALSO the nav item or the menu entry that got you there: it is already
on screen, so the wait returns instantly and the next line samples a list that
has not loaded. In a test it looks like a flake; in a SEED script it is worse —
the loop finds nothing, exits, and the script reports success having done
nothing. One seed here silently produced a one-person board for weeks, so every
manual screenshot and every hand-test ran against an unrepresentative state.
Wait for the thing you are about to act on (the row, the Approve button), never
for the label of the screen it sits on.

**`isVisible()` is a sample, not a wait.** It answers about this instant and
returns false for anything a live query has not delivered yet, so a check
written as `if (!(await x.isVisible())) skip()` silently skips. One role audit
reported "not a member" for an ADMIN that way — the board was simply two seconds
behind the nav bar. If the answer decides what the test concludes, use
`waitFor()` and treat the timeout as the negative result.

## A reload times out on `networkidle` once anyone is signed in
`page.reload({ waitUntil: 'networkidle' })` (or `waitForLoadState('networkidle')`)
in Playwright runs out its whole timeout and fails the step, with nothing wrong
on screen. A signed-in Firebase web app holds Firestore's listen channel open
for as long as the session lasts, so the network never goes idle. The first
`goto` before sign-in settles, which is why the same option looks fine at the
top of the script. Wait for `load` and then for the element you are about to
act on. A comment in one script saying so did not stop the next script from
doing it; a unit test that scans every browser script for the option did.

## Your browser harness collects console.error and misses console.warn
A failed live subscription typically ends up at `console.warn` — the SDK's own
listener errors do, and so does most hand-written reporting around them. A
harness that collects only `console.error` is blind to every one of them, and
these are exactly the failures that render as an ordinary empty state, so no
outcome-based check notices either.

Collect a run-wide list of them across every page, and fail on any:

```js
page.on('console', (m) => {
  if (m.type() === 'warning' && / listener\b/.test(m.text())) denials.push(m.text());
});
// …at the end
check('not one live subscription was refused in the whole walkthrough', !denials.length);
```

A denial is never correct in a flow the app itself drives, so this needs no
per-screen knowledge and catches denials on screens no check ever reads. Where
some are genuinely expected (a session ending — see [errors-and-sentry.md](errors-and-sentry.md),
"Signing out does not unsubscribe first"),
have the app MARK those in the log line and exclude the marked ones, rather than
loosening the check.

## A filled field empties itself, and the error blames the BUTTON
Playwright `fill()`s a text field, then clicks the submit button, and the click
times out 30s later reporting that the button is disabled. The button looks
broken. It is not: the FIELD is empty by the time the click is attempted, and
the button is gated on the text.

These are controlled React inputs. `fill()` sets the DOM value and dispatches an
input event, but a Firestore snapshot landing in the same tick makes React
re-render from state that has not caught up, and the field reverts to empty. It
bites hardest in seeding/automation loops, where the PREVIOUS write's snapshot
arrives while you are filling the next value — so the first item succeeds and
the second hangs, which looks like the form breaking after one use.

**Checking the value right after filling is not enough.** That check passes; the
wipe happens after it. Retry the whole fill-then-act cycle instead:

```js
async function fillThen(page, placeholder, value, act) {
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    await page.getByPlaceholder(placeholder).fill(value);
    try { await act({ timeout: 4000 }); return; }   // short timeout is the point
    catch { await page.waitForTimeout(500); }        // wiped, or still busy — refill
  }
  throw new Error(`${placeholder} kept being cleared`);
}
```

The short per-attempt timeout is what converts a 30-second dead wait into a
retry. And apply it to EVERY controlled input in the script, not just the one
that failed — the others are the same gun, unfired.

## The screen underneath is still in the DOM, so `.first()`/`.last()` lie
A native-stack navigator on react-native-web keeps the screen you navigated away
from **mounted**, hidden with `display: none`. Its text, its test ids and its
fields are all still queryable. So a positional text locator can resolve to the
screen *underneath* the one on screen — and because that element will never
become visible, Playwright retries against it until the timeout and the run dies
at a step that has nothing wrong with it.

It bites hardest where the same label exists on both screens (a picker field, a
name, a status word), and it is timing-dependent: the wrong element wins only in
the window between the tap and the pushed screen mounting, so the suite fails
intermittently and the failing step looks arbitrary. Two sibling apps were each
losing roughly one run in two to this before it was named.

The locator strategies are **not** equivalent here:

| | sees hidden nodes? |
|---|---|
| `getByText` / `getByLabel` / CSS `locator()` | **yes** |
| `getByTestId` | **yes** — it is a plain attribute selector, despite feeling "precise" |
| `getByRole` | no — role engines skip `display:none`, as a screen reader does |

So "use a test id instead of text" is not the fix, and documenting it as one is
worse than saying nothing. The fix is to filter first, or to navigate by role:

```js
const firstOnScreen = (l) => l.filter({ visible: true }).first();
const lastOnScreen  = (l) => l.filter({ visible: true }).last();
await lastOnScreen(page.getByText('Pick an activity')).click();
```

Make it a **property of the file**, not a patch at the two call sites that
happened to bite: a bare `.first()`/`.last()` on a text or test-id locator
anywhere in a navigation-driving suite is the same bug waiting for a different
day. A harness that navigates purely by role never meets this at all.

## A squashed `<input type="date">` reports no overflow at all
The natural way to ask "is this control narrower than its content" is
`scrollWidth > clientWidth`. On a date or time input that is **always false**,
however badly it is crushed: Chromium draws the widget in a UA shadow root that
clips rather than scrolls, so the element reports a clean bill of health while
showing `08` where a date should be.

The trap is that the same signal *works* on `<select>` and on a text input — it
overflows by real pixels — which is exactly enough plausibility to survive review
and to make the date case look like "no problem here" rather than "no signal
here". Two harnesses on this stack wrote that check independently and both were
inert on the exact bug that motivated them; both were caught only by squashing a
field on purpose and watching the suite stay green.

Ask the control what it would take **naturally**: clone it out of the flex row,
let it size to its content, measure, discard. No threshold, no per-type special
case, and it answers for every control kind.

```js
const clone = el.cloneNode(false);
Object.assign(clone.style, {
  position: 'absolute', visibility: 'hidden',
  width: 'auto', maxWidth: 'none', flex: 'none',
});
document.body.appendChild(clone);
const natural = clone.getBoundingClientRect().width;
clone.remove();
if (natural - el.getBoundingClientRect().width > 2) { /* squashed */ }
```

Measured on a date field squashed by a `flex: 1` wrapper (flexBasis 0) sitting
beside two non-shrinking buttons — the shape that causes this in the first place:

| | `scrollWidth - clientWidth` | min-content shortfall |
|---|---|---|
| healthy | 0 | 0 |
| squashed to 58px | **0** — blind | 85px |

Why it matters beyond the check: a field squashed this way **bleeds nothing and
overlaps nothing**, so a sweep's other geometry is all correct and all silent. It
is invisible to every structural check and visible instantly in a screenshot,
which is the combination that keeps it in a shipped app.

## The header Back is an `<a>`, so `getByRole('button')` never finds it
"The screen underneath is still in the DOM" makes `getByRole` the safe engine. It has one trap of its own on
this stack: **the navigator's back control is not a button.**

`PlatformPressable` renders `role="link"` whenever it is given an `href`, and a
stack navigator gives it one as soon as the app has a `linking` config — which is
also what makes the browser's own Back work, so any web build worth testing has
it. The accessible name is `Go back` when there is no previous title, and
`<Previous title>, back` when there is.

A "can you leave this screen?" check written as
`getByRole('button', { name: /back/i })` therefore matches nothing, and reports
**every pushed screen in the app** as a dead end. That is a check failing on its
own selector rather than on the thing it is checking, and it is convincing:
dozens of failures, all naming real screens.

Query by label and let the role fall where it may:

```js
const back = (page) =>
  page.getByLabel(/(^|,\s*)(go\s+)?back$/i).filter({ visible: true }).first();
```

...and in an in-page evaluation, look at `[role="button"], [role="link"], button,
a[href]` rather than buttons alone.

Worth knowing beyond tests: it is a real link with a real `href`, so a
middle-click or "open in new tab" on your back arrow does something, and it is
keyboard-focusable as a link.

## A fire-and-forget write, then a navigation, reads back as "it did not persist"
A handler that calls `updateDoc(...)` without awaiting it returns immediately.
Navigate or reload in the next line and the page can be torn down with the write
still unsent — so the assertion after the reload sees the OLD value. That is
indistinguishable from the persistence bug the check exists to catch, and it
sends you looking at rules, listeners and the SDK's offline cache.

Wait for something the *round trip* changes before navigating. A control bound to
a snapshot listener rather than to local state is ideal: it flipping is proof the
write reached the server and came back.

```js
await toggle.click();
await page.waitForFunction(() => {
  const s = document.querySelectorAll('[role="switch"]');
  return s.length > 0 && s[s.length - 1].checked === false;   // listener-driven
}, undefined, { timeout: 15000 });
await page.goto(base);   // only now
```

## Your geometric checks are unanchored: assert the viewport actually applied
A layout sweep measures the DOM against the DOM — this element against that one,
this column against the scroller that holds it. That makes every check internally
consistent and completely **silent about which width it ran at**. The width came
from a Playwright viewport option and was believed.

Nothing in such a file can tell you the option applied. If one silently did not,
every check still passes, every screenshot is mislabelled, and "N checks across
five widths" becomes a sentence about nothing. It is the *a tour that cannot fail
is a screenshot generator* rule one level up — at the tour's premise rather than
at its steps, which is where nobody thinks to look.

Two independently written harnesses, different codebases, different assertion
sets, both sabotaged the same way (viewport set to `w - 40` while still claiming
`w`):

| | result at the wrong width |
|---|---|
| harness A | **124 of 127 checks passed** — the only 3 failures were the new premise check |
| harness B | 55 of 64 — 4 premise checks, plus 5 genuine failures from a check that happens to be sensitive to *absolute* width |

The agreeing half is the finding: in both, **every anchoring-dependent check
passed** — bleed, overlap, right-edge clipping, escape routes, breakpoint layout.
Not one could tell. B's extra five are worth naming precisely so they are not
mistaken for coverage: a "control narrower than its content" check fired because
280px is below anything that app was designed for. That is luck of sabotage size
— it would not have fired at 5px — not a substitute for the check.

Assert it directly, once per **context** and before the tour:

```js
const at = await page.evaluate(() => ({
  layout: document.documentElement.clientWidth,   // the layout box, not innerWidth
  window: window.innerWidth,
}));
check(`${tag} laid out at ${width}px`, at.layout === width,
      `clientWidth = ${at.layout}, innerWidth = ${at.window}`);
```

Per context, not per width: each browser context carries its own `viewport`
option, so checking one says nothing about the next. Per context and not per
screen either — one honest line per context beats a screenful of noisy ones. And
**before** the tour, so a bad viewport fails ahead of the geometry rather than
after a screen of it has been measured against the wrong reference.

Watch for a dead reference width while you are in there. If the sweep threads a
`width` argument down to assertions that have stopped using it, `no-unused-vars`
will not save you: it defaults to `args: 'after-used'`, so a parameter followed by
used ones is never reported. In the two harnesses above the same dead argument was
invisible in one and caught in the other, decided by nothing but its position in
the signature. `args: 'all'` with `argsIgnorePattern: '^_'` is the setting that
sees it — measure the violation count before adopting, it differs sharply between
codebases.

## Confirmation dialogs silently do nothing under Playwright
Playwright **auto-dismisses** `window.confirm`. Register the handler, and assert
on the text so the test proves a confirmation was demanded:

```js
page.on('dialog', async (d) => { lastConfirm.set(page, d.message()); await d.accept(); });
```
