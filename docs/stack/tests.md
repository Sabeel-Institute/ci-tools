# Tests that prove something

## "Verified by screenshot" — of the one screen that proves nothing
You captured a screenshot, it looked right, you shipped, and the bug was on a
screen you never saw.

The sign-in screen is the only screen an unauthenticated screenshot can reach,
and it exercises almost none of the app — no board, no forms, no empty states, no
lists. A green sign-in shot is not evidence about any of them. This bites hardest
for changes that touch *every* screen (a theme, a shared component): the one
screen you can trivially capture is the least representative.

To look at the real screens, get **past** auth against the emulators: a
`__DEV__`-only sign-in row (rendered only when pointed at the emulators) lets a
Playwright/adb script click a seeded user, then seed data by driving the UI, then
screenshot the authenticated screens — board, card, settings, the empty states.
Correct values in the token/source file survive right up until you look at the
rendered screen; layout gaps and contrast misuse both pass every "the code is
right" check and only appear here.

## Your cleanup missed the documents that have no document
Listing a collection returns its **documents**. A path that exists only as the
parent of a subcollection is not one of them — Firestore has no requirement that
`users/{uid}` exist for `users/{uid}/devices/{token}` to. So the usual
between-tests cleanup —

```ts
const snap = await db.collection('users').get();
await Promise.all(snap.docs.map(async (d) => {
  const kids = await d.ref.collection('devices').get();   // never runs for a
  await Promise.all(kids.docs.map((k) => k.ref.delete())); // parentless path
  await d.ref.delete();
}));
```

— silently leaves behind exactly the rows belonging to the users who have a
subcollection and no document, which is the interesting population: the ones who
never touched the screen that creates the parent.

The leftovers then make the NEXT test look like a code bug — an idempotency
marker that appears already claimed, a device list that is longer than it should
be. The console shows them (it renders parentless paths in italics); a list query
does not.

```ts
await db.recursiveDelete(db.collection('users'));   // Admin SDK
```

Same trap when counting: a "how many users have registered a device" query
against the parent collection undercounts for the same reason.

## Test files sharing one emulator must not run in parallel
Two test files that each call `clearFirestore()` in `beforeEach` will wipe each
other's seed mid-run when the runner parallelises files. The failures are
plausible-looking permission denials and missing documents, they move between
runs, and each file passes alone — which reads as flakiness in the emulator
rather than in the invocation.

Runners default to parallel. Pin it in the script, not in your memory of how to
invoke it: `vitest run --no-file-parallelism`. If a suite passes file-by-file and
fails together, check this before anything else.

## A seed or test silently did nothing, repeatedly
Duplicate records, or an approval loop that approved nobody.

**A live query returns empty before it returns data, and empty is
indistinguishable from absent.** Sampling the UI immediately after navigating
gets the empty state, so an "already exists?" guard says no and creates another.

Wait for the list to *render* before deciding something is absent, and verify
against the database directly rather than the UI.

## A check that asserts on ABSENCE passes when the query is broken
The most dangerous test shape in this stack: fetch a list, assert the bad thing
is not in it.

Every failure of the fetch — wrong endpoint, wrong field name, an error body, an
auth failure — produces *no items*, which is exactly what "the bad thing is gone"
looks like. The check then passes forever without ever exercising the mechanism.

A real example: verifying that an auth-create trigger deleted a self-registered
account, by polling the Auth emulator's
`/emulator/v1/projects/<id>/accounts` and asserting the email was absent. That
endpoint is **DELETE-only**; the GET returned
`{"message":"Method GET not allowed"}`, so `userInfo` was `undefined`, the array
was empty, and the check passed unconditionally — including against a build with
the protection deliberately removed.

Two habits that catch it:

- **Assert on a positive fact instead.** Don't ask "is the account absent from
  this list" — *use the credential* and require the specific error
  (`EMAIL_NOT_FOUND`). A wrong endpoint then fails the check instead of passing
  it, and the error string is proof the request was understood.
- **Mutate the thing under test and watch the check go red.** This is the only
  way to distinguish a passing check from a vacuous one, and it costs one run.
  Any assertion of the form "X is not present" is worth this treatment.
- **Redundant guards make a single mutation lie.** Break one of two guards that
  each cover the case alone and the suite stays green — which reads as "the test
  is vacuous" when the test is fine. Mutate back to the shape that actually
  shipped, all guards at once. Two separate single-guard mutations both came back
  green before the combined one turned red at the real defect.

## A new test file is never run, and the totals hide it
A suite invoked by an explicit file list — `vitest run test/a.test.ts test/b.test.ts`
— silently ignores anything you add. There is a reason to list files (different
emulator sets per pass, avoiding trigger cross-talk), so the fix is not globbing:
it is a test that reads the package script back and fails if any file on disk is
missing from it.

```js
const listed = `${pkg.scripts['test:integration:rules']} ${pkg.scripts['test:integration:fn']}`;
const missing = readdirSync('test/integration')
  .filter((f) => f.endsWith('.test.ts') && !listed.includes(`test/integration/${f}`));
expect(missing).toEqual([]);
```

The signature is nasty because **nothing looks wrong**: the run is green, and the
file and test counts are unchanged — which reads as "my change added no tests"
rather than "my tests did not run". Compare counts before and after adding a
suite; if they did not move, the suite is not running.

## A test that restates a constant drifts from it
A script that writes out `timeZone: 'America/New_York'` — even with a comment
explaining the bug it was added to fix — keeps saying that after the app's
`ORG_TIMEZONE` moves. The result was an assertion that could not pass between
23:00 and midnight local: the test wrote tomorrow's date and the app grouped the
card under "next 7 days".

Import the app's own function (`todayInOrgTz()`), do not re-derive it. And when a
check fails twice and passes once on identical code, measure before calling it a
flake — print what each side actually computed. This one was one `node -e` away
from obvious for weeks.

## …and importing it instead can make the test assert nothing at all
The remedy above has a failure mode of its own in a workspace monorepo. If the
other workspaces resolve your shared package to its **built** output rather than
to `src/`, a test that imports a constant sees `undefined` whenever that build is
stale — and `expect(payload.channelId).toBe(PUSH_CHANNEL_ID)` is then
`undefined === undefined`, which **passes**. The test is green, the mutation you
introduced to falsify it is green, and nothing anywhere is being checked.

It hides well, because the root scripts paper over it: `npm test` usually has a
`pretest` that builds the package first, so CI is honest and only the tight loop
(`npx vitest run path/to/one.test.ts`) is lying. That is exactly the loop you use
while writing the test.

Two cheap defences, and use both:

```ts
// 1. Prove the import has a value, in the same file as the assertions.
it('is a real id, not an undefined import', () => {
  expect(PUSH_CHANNEL_ID).toMatch(/\S/);
});
```

2. When you falsify a new assertion, read the failure **message**, not just the
red. `expected undefined to be 'your-alerts'` is a real falsification;
`expected undefined to be undefined` never appears at all, because it passes — so
a mutation that produces *fewer* failures than you expected is the tell. Two
assertions where only one goes red is the same signal.

## A shared email domain makes substring matching useless
Any people-picker that matches on the whole email address will match EVERYONE in
a single-domain organisation: every letter of `acme.com` appears in every
address, so typing `@a`, `@c`, `@m`, `@o` or `@e` narrows nothing. Match the
local part (the handle) and the display name; the local part is what the address
adds anyway.

While there: rank matches at the START above matches in the middle, or "s" puts
*Fai-s-al* above *Sara* and looks broken.

## An ordering guarantee is invisible on the happy path
"Do A before B so a failure between them is recoverable" cannot be tested by
asserting the end state: on success both orders end identically. Reversing them
left an entire 251-test suite green.

Extract the operation and inject the first step so a test can make it throw:

```ts
export async function applyDelete(id, actor, sweep = realSweep) {
  const n = await sweep(id, actor);   // fails here → the record survives
  await db().doc(`things/${id}`).delete();
  return n;
}
```

That one parameter is the whole difference between a documented guarantee and an
enforced one. Any comment of the form "ORDER MATTERS" is a prompt to check
whether a test would actually notice it being reversed.

## A guard with its own test is not a guard anything calls
Extracting `requireX(req, id)` and unit-testing it thoroughly proves the guard
answers correctly. It proves nothing about whether the twenty callables that are
supposed to consult it actually do — and deleting the line from any one of them
leaves both the guard's tests and every suite in the repo green, while that one
action is open to everyone.

The fix is a table, one row per call site, driven through the real handler.
`onCall()` returns a function carrying **`.run(request)`** for exactly this: pass
a hand-built `CallableRequest` and the whole handler executes — validation,
lookups, guard and all. Two assertions per row, because one is not enough:

- the caller who must be refused gets **the guard's own error code**, and
- the caller who must be admitted is **not** refused with that code.

Payload validation and missing documents fire identically for both callers, so
only the second assertion distinguishes "refused because of scope" from "refused
because the fixture was junk" — which is what a single negative row silently
degrades into. Keep the positive assertion deliberately weak on everything else;
several rows will then fail for their own honest reasons (no credentials, no
uploaded object, a precondition), and pinning those pins the fixture instead of
the promise.

Then hold the table to the source, or it rots the moment someone adds a callable:
count the `requireX(` call sites in the source directory and assert the table has
that many rows — with a `> n` guard on the count, so a regex that matches nothing
cannot pass every assertion at once.

## Redundant guards make a single mutation lie
Mutation-testing one guard at a time reports "the test is vacuous" whenever two
guards each cover the case alone. Break the ref-gate: green. Break the disabled
state: green. Break both — the shape that actually shipped — and it goes red at
the real defect. **Mutate back to the shipped state, not one line of it.**

## Wait on the EVENT, not on a number derived from it
`waitFor(() => total === before - 64)` passed against code that recorded
nothing. A value that never moves cannot satisfy an equality wait — it can only
time out — so the assertion carried no information about whether the work
happened, only about how long it took to give up. Polling instead for *"the
counter increased"* fails immediately and names the event that never fired.
**Wait for the thing that should occur; assert the arithmetic separately.**

## A test fails intermittently on a race it created itself
Waiting for condition A and then asserting on condition B in the same tick. A
trigger that deletes an auth user may still have a document write in flight; the
auth record is gone, the assertion runs, and the doc exists for a few more
milliseconds.

The assertion is about what **survives**, not about a moment — so poll for it:

```ts
await waitUntilGone('no user doc to remain', async () =>
  (await adminDb().doc(`users/${uid}`).get()).exists);
```

Re-run a suspected flake several times before and after the change. One green run
does not distinguish a fix from luck.

## `assertFails` passes for the wrong reason
A rules test that only asserts a write is denied proves nothing about *why*. Add a
field the validator rejects, or a typo in a doc id, and it still passes — green
forever, testing nothing. Auditing a mature suite, several "the lock blocks this"
tests turned out to be failing on malformed fixtures instead.

Pair every `assertFails` with a **positive control**: the same write, succeeding
once the condition under test is removed.

```js
await assertFails(update(asOwner, entryRef, change));   // blocked by the lock…
await removeTheLock();
await assertSucceeds(update(asOwner, entryRef, change)); // …and only by the lock
```

The same applies to fixtures. A constant like `T0 = 1752570000000` paired with a
hand-written `'2026-07-15'` day key is unverifiable by eye — and was a year off.
Derive fixtures (`Date.UTC(2026, 6, 15, 9)`) so they cannot drift from the labels
they carry.

## Every platform seam reads as dead code
A dead-code tool (knip, ts-prune, depcheck) resolves imports. It does not know
that the **bundler** picks `foo.web.ts` over `foo.ts` by filename, so every
`.web.ts(x)` in the project is reported as an unused file, and anything only
those files import is reported as an unused export or dependency.

Three failure modes, all of which look like real findings:

1. **Seam files are unused.** Add every `*.web.ts(x)` as an entry point, plus
   anything else the bundler or a runtime loads by convention rather than by
   import: `babel.config.js`, `metro.config.js`, a service worker under
   `public/`, CLI scripts.
2. **An export used only from a seam looks unused.** Grep across `.ts` *and*
   `.tsx` and typecheck before deleting. Deleting on the strength of a
   report-plus-hasty-grep is how a live export gets removed.
3. **"Unused dependency" is not "removable".** Packages consumed by something
   other than an import will always look unused: a babel plugin, a peer
   dependency of a library you do use, the browser driver behind an e2e script,
   the web build of an SDK used only in a seam file. Check *why* it is there
   before removing it.

Two more shapes worth knowing:

- **A workspace package deliberately absent from `functions/package.json`**
  (because the bundler inlines it — see the Cloud Build entry) is reported as an
  *unlisted* dependency forever. Suppress it explicitly, or someone will
  helpfully re-add the declaration and break the deploy.
- **Exported types used only inside their own file** are usually not cruft: they
  name the parameter or return of an exported function, i.e. they document a
  public surface. Un-exporting them is churn, not cleanup.

Finally, a judgement no tool makes: **some unused code marks a missing feature
rather than dead weight.** If deleting it would erase the only trace of a
user-facing gap, fix the gap instead.

## Grep can silently skip a source file
A single control byte — a raw NUL used as a separator inside a template literal,
say — makes `file` call the source "data" and git diff it as binary. **grep then
skips the whole file and reports no matches**, which during an audit reads as
"nothing uses this".

A verification tool that returns "no matches" for a file it cannot read is worse
than no tool at all. Write control characters as escapes (`\u0000`): identical
runtime value, readable source. Worth a CI guard, since nothing else complains.
