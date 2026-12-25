# How this stack fools you

Meta-lessons, each paid for by a confident wrong answer. The other files here
are facts; these are the habits that stop you generating new bugs of the same shape.

## Silent no-ops: code that runs, throws nothing, and does nothing
This stack is full of APIs that are *present* but inert in your configuration:

- `Keyboard` events under edge-to-edge — never fire
- `Switch`'s `thumbColor`/`trackColor` on react-native-web — ignored
- an empty value in `.secret.local` — not treated as an override
- a bundled workspace package left in `dependencies` — installed anyway
- `app.json` native config in a bare workflow — never read without prebuild
- a push send to an empty token list — returns success
- a simulator driver's `tap` on a disabled control, and its `type` with
  nothing focused — both report success

None of these error. **When a fix produces no visible change, first ask whether
the mechanism ran at all** — before concluding the fix was insufficient and
piling a second change on top. Prove the input reached your code (log the value,
assert it is non-zero) rather than inferring it from the output.

## A feature can be complete except for its last link, and look finished
Push had a send path, an inbox, preferences, mute controls, and rules — and no
device ever registered a token. Every visible part worked. Nothing errored.

**For any end-to-end feature, name the links and check each one has code that
runs**, from the trigger to the thing a person actually sees. The link most
likely to be missing is the least visible one, and the parts that do work are
what stop anyone from asking.

## Your own interaction can counterfeit the fix
A keyboard fix looked like it worked because the verification swipe scrolled the
button into view. The screenshot was real; the causal story was invented.

**Re-test without touching anything.** If confirming a fix requires you to
scroll, tap, or retry, you cannot attribute the result to the fix. Change one
thing, observe passively, and compare against a before-image captured the same
way.

## "It's slow" may be "my input was thrown away"
A discarded tap and a slow handler are indistinguishable from the outside: both
are a control you touched and a screen that did not change. Users report the
second because it is the one they have words for, and a profiler then confirms
some real-but-irrelevant cost and you optimise the wrong thing.

**Before optimising anything a person called slow, establish that the handler
ran at all.** A screen recording settles it in a minute: find the frame the
touch lands, then check whether the control ever entered its pressed state —
measure the fill colour, do not eyeball it. No press state means no handler, and
no amount of profiling the handler will help.

## A guard you have not falsified is not a guard
A lint rule, a schema check, a CI assertion — each can be present, well
commented, and inert. The failure mode is quiet: `no-restricted-syntax` is one
rule *name*, and ESLint flat config **replaces** a rule rather than merging it,
so a second config block covering the same files silently disables the first.
Both rules read correctly in the file. The run is green. Neither is enforcing.

The same applies to a suite nobody invokes, an assertion inside a branch never
taken, and a check whose subject cannot reach it.

**Introduce one violation of each rule you just wrote, watch it fail, revert.**
A green run is evidence only after you have seen the red one. When two guards
share a mechanism, falsify them *separately* — passing is not proof that both
are live, only that at least one is.

**An absence check in a browser suite passes on a screen that has not
loaded.** `waitFor` the screen's title, then assert a button is NOT visible:
green, and green with the gate removed too. The title text was also the nav
rail's label, drawn while the screen itself was still a spinner, so the
"absent" button had not rendered for anyone yet. The positive twin is a
single `isVisible()` sample of something an async call fills in: it loses
the race on a slow machine and passes on CI. Wait for a positive sign the
screen has SETTLED — text rendered from the same state as the thing you
check, ideally text that differs on each side of the gate — then sample
the absence. Falsify it: break the gate and watch that check go red.

## Web is not evidence about native, and an emulator is not a device
`react-native-web` resolves flexbox trees differently, so a screen that renders
perfectly in a browser can be blank on a phone. An emulator misreports IME
insets, so keyboard behaviour differs from real hardware.

**Reproduce on the surface that is broken.** A green web suite says nothing about
a native layout bug — the divergence *is* the bug.

The gap is not only layout. Anything the OS owns — a permission prompt, where it
lands, what happens when the person leaves for the settings app and comes back —
has no browser equivalent at all, so a suite cannot be wrong about it; it simply
never had an opinion. A feature can be reviewed twice, tested on both surfaces
and shipped, with its central interaction never once having run. Say plainly
which platform a claim rests on, and treat "never run on a device" as an open
item rather than a formality.

Watch for the closed loop when you do run it: a screen that gives correct advice,
sends the person out of the app to act on it, and cannot see that they did. Every
individual piece is right and the feature is unusable, and no assertion about the
screen catches it, because at the moment the assertion runs the screen is telling
the truth.

## "This needs a real device" is usually false
A device checklist was handed to a person, who could not produce a slow
connection at home. On the emulator every step ran but one, at a speed no
home network gives, and the run found a bug the person could not have
provoked. **Before asking anyone to test on hardware, write each step down
with how the emulator, a browser or the host reproduces it** — network speed,
lock screen, process death, offline, a second device, the clock ("Device tests
without a device"). Ask a person only for what has no stand-in: a real
network's behaviour, physical sensors, a manufacturer's own Android, how it
feels. And tell them which steps already ran.

## The APK at the output path may be the PREVIOUS build
`assembleRelease` writes to a fixed path, and the file from last night's build is
sitting there before the new one starts. A publish script pointed at that path
will happily upload it — so a release can go out labelled vNEXT carrying vPREV's
bytes, and nothing anywhere disagrees.

Gradle's own progress output does not help: it prints tasks for minutes before it
replaces the artefact.

**Check the mtime against the clock, not the file's existence**, and confirm the
version baked into the binary before publishing — the readable `versionName`
survives in the binary `AndroidManifest.xml` string pool, so a few lines of
Python prove which release the bytes are. Then check the uploaded asset's byte
size equals the local file's. A rolling-tag asset looks identical before and
after a publish; size and timestamp are the only evidence it moved.

## A build tool can succeed loudly on the WRONG target
`** ARCHIVE SUCCEEDED **` is not evidence that your app was archived. The scheme,
target and product are all inputs *you* supplied — ask a build system for a
static library and it will build one, perfectly, and congratulate you. The
resulting archive contained no app at all, and the only complaint arrived one
step later, from a different tool, about a plist key.

The general shape: **a success message is scoped to what the tool was asked to
do, never to what you meant.** Wherever a step names the thing it will act on — a
scheme, target, variant, flavour, project — echo that name in the log and assert
it is the one you expect, in the same breath as asserting the output exists.
`[ -d "$ARCHIVE" ]` passed happily. `[ -d "$ARCHIVE/Products/Applications" ]` is
the check that carried meaning. Existence checks on an output path are the
weakest possible assertion: prefer one that would fail if the *content* were
wrong.

## A test hook on a `.web.tsx` seam covers ONE layout, silently
A platform seam (`Foo.tsx` / `Foo.web.tsx`) is two files. A `testID` — or a raw
`data-testid` on the web file, which is easy to reach for because that file
already emits real DOM — exists on that layout and no other. Every e2e suite
addressing it then runs at whatever viewport makes that layout render, and the
other layouts have **no coverage at all** while the suites report green.

The symptom is not a failure. It is a suite that has been passing for months and
a `locator ... Timeout 30000ms` the first time anything drives the other layout.

**Put the handle on every seam, or on the shared component they all embed.** Then
check what viewport your suites actually run at: if they all straddle one side of
the breakpoint, the phone-first layout is untested no matter how many checks pass.

## Read the reference implementation before designing a fix
A sibling project had already solved the keyboard problem with a native library,
had the dependency pinned, and carried a comment explaining exactly why the
obvious approach fails. Two failed deploys and one bogus fix came from designing
first and checking second. **If a working implementation of the same stack
exists, read its config and comments before writing anything.**

## "Deployed" is not "working"
Firestore indexes report definitions with no build state; a `CREATING` index
errors exactly like a missing one. Functions can be *created* while their Cloud
Run service is not. **Probe the behaviour** — run the query, invoke the callable
— rather than trusting a success message or a resource listing. A probe
taken the instant a functions deploy returns can fail the other way (see "A
callable answers 404 right after a deploy that succeeded").

## For RULES specifically, you can read the deployed source back
Probing the behaviour is the general remedy above, but a rules deploy resists it:
evaluating a rule needs an identity, and on production the only identities are
real people. Impersonating one to test a deploy writes as them.

Rules are the one resource whose deployed *source* is readable. Fetch the current
release, then the ruleset it names, and diff the content against the file you
meant to deploy:

```
GET https://firebaserules.googleapis.com/v1/projects/$P/releases/cloud.firestore
GET https://firebaserules.googleapis.com/v1/$RULESET_NAME
```

`.source.files[0].content` is the text. With user ADC you need an
`x-goog-user-project: $P` header or the call fails 403 asking for a quota
project — an error that reads like a missing permission and is not one.

Byte-identical source plus a green suite against those same bytes is a complete
proof: rules evaluation is deterministic given source, token and document, so
identical source cannot behave differently. It is stronger than one hand-typed
check through the UI, which exercises a single path and writes real data. Use the
diff as the gate and keep the hand check as a sanity pass, not the other way
round.

The same endpoint answers "which ruleset is *actually* live" when a deploy
succeeded from the wrong directory or the wrong project alias — the case where
every message you saw was green.

## Say what you did not verify
Several bugs here were reported fixed on the strength of a plausible mechanism.
The cost is not the wrong fix; it is that the next person trusts it. When the
architecture is right but the symptom is unconfirmed, **write that down** — in
the commit message, in the notes, to the user. An honest known-gap is cheaper
than a false all-clear.
