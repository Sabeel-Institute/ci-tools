# Errors and Sentry

## Test runs pollute the production error project
Gate reporting on the same flag that points the app at emulators. Beyond wasting
quota, the browser SDK wraps `fetch` for breadcrumbs and beacons to an ingest
host a sandbox cannot reach — enough to stall a sign-in flow and fail a suite.

## Do not run `@sentry/wizard` on a repo with committed native directories
It rewrites native files and metro config and writes a `sentry.properties`
containing a real auth token. Wire the SDK by hand.

## Web source maps: inject debug ids, upload, then STRIP before deploy
`expo export` emits no source maps unless you pass `--source-maps`, so production
stack traces are minified by default. The robust upload path uses **debug ids**
(no release/version coordination): `sentry-cli sourcemaps inject <dist>` stamps a
matching id into both the JS and the maps, then `sentry-cli sourcemaps upload`.
Do it as the hosting predeploy so every deploy is covered.

Two traps:
- **Delete the `.map` files from the deploy dir after uploading.** Otherwise
  Firebase Hosting serves your source publicly. The shipped JS keeps its debug
  id, so events still symbolicate against the maps in Sentry.
- **A `.map` URL on the live SPA returns `200`, not `404`** — the `** →
  /index.html` rewrite catches the missing file and serves HTML. Verify maps are
  gone by the **content-type** (`text/html` = fine), never the status code. The
  same rewrite hides any missing-asset 404 behind a 200.

An **organization** auth token (`sntrys_…`) reaches every project in the org, so
reuse one across apps and surfaces rather than minting per project; only the
project differs. Scope it to CI/release permissions only — a token that cannot
read the org is the right shape for a build secret, and you can confirm what it
holds by probing: release endpoints answer `200` while org-level ones answer
`403`. Sentry shows a token's value **once**, at creation, so whatever copy you
saved is the only one.

Where that token lives — a gitignored properties file or the environment — is a
real choice with real trade-offs; see below.

## `@sentry/react-native` source maps need a release build AND the Gradle plugin
Native upload only runs on `assembleRelease`, and only if the Sentry Gradle
plugin is applied — which the config plugin does at `prebuild`. In the bare
workflow (committed `android/`, no prebuild) a `sentry.properties` alone uploads
nothing. Runtime error *reporting* still works; only symbolication waits. This is
a first-release concern, not a first-wire one.

**The remedy, since the config plugin can never reach a committed `android/`:**
apply the package's own Gradle script by hand, and gate it on the token so a
machine without one builds exactly what it built before.

```gradle
// android/app/build.gradle, above the react block
if (System.getenv("SENTRY_AUTH_TOKEN")) {
    apply from: new File(["node", "--print",
        "require.resolve('@sentry/react-native/package.json')"]
        .execute(null, rootDir).text.trim(), "../sentry.gradle")
}
```

The gate is not politeness. Without it the release path acquires a dependency on
reaching sentry.io, and a network blip fails a build that has nothing to do with
Sentry. With it, absence is a no-op.

**Prove the gate rather than assuming it**, because both states look like a
successful build:

```sh
./gradlew :app:tasks --all -q | grep -c SentryUpload   # 0 without, ≥1 with
```

Expect `0` with no token and a `…_SentryUpload_…` task with one. The task name
also contains the release it will upload under — check it matches what the SDK
reports at runtime, or the maps attach to a release nothing was reported against.

## An iOS config plugin writes its options into the app package
Register `@sentry/react-native/expo` (or equivalently `@sentry/react-native` —
`app.plugin.js` is one line re-exporting it) **bare, with no options**. Given
`organization`/`project` it writes them verbatim into `ios/sentry.properties`,
and its own source warns that an `authToken` option "will be written to the
application package". Bare, it falls back to `SENTRY_ORG`, `SENTRY_PROJECT` and
`SENTRY_AUTH_TOKEN` from the build environment — which is also how `sentry-cli`
reads them on the Android side, so one set of names covers both platforms.

## Where to keep the token: a file or the environment, and why it is a real choice
Both are defensible and the failure modes differ, so pick one per repo rather
than drifting into both:

- **A gitignored `sentry.properties`** keeps the token out of your shell history
  and out of every child process's environment. `SENTRY_PROPERTIES=<path>` points
  the CLI at it.
- **Environment variables** cannot be committed by accident. In a **public** repo
  that is the deciding argument: a gitignored secret is one `git add -f` or one
  careless `.gitignore` edit away from permanent publication, and a public repo's
  history cannot be unpublished.

Two mechanisms for the same three values is the outcome to avoid — they drift,
and the one you are not looking at is the one that is stale.

## Renaming a Sentry project breaks `SENTRY_PROJECT`, not the DSN
A DSN carries the **numeric** project id, so renaming a project's slug does not
affect any shipped app: no rebuild, no redeploy, no client config change.
`sentry-cli` addresses projects by **slug**, so `SENTRY_PROJECT` must follow in
every build shell and CI config the moment you rename.

Worth knowing because the natural first name goes stale: a project called
`…-android` starts receiving iOS events the day an iOS target appears, and the
name then actively misleads whoever reads the next crash report.

## Never backfill source maps for an already-shipped build
Rebuilding an old version to "add the maps we forgot" produces a *different*
bundle unless the tree is byte-identical — and a stamped commit hash alone is
enough to change it. The maps upload against that version's release name, so
Sentry then symbolicates the shipped build to lines from a bundle nobody is
running, confidently and with no warning.

That is worse than no maps at all: unsymbolicated frames announce themselves,
wrong ones do not. The first upload belongs to the next release.

## "Slow operation" alerts that are really the file picker or the document viewer
A wrapper that times a user action from tap to settle will charge it for time the
app was not even on screen. Every expo module that shows system UI resolves its
promise from `onActivityResult`:

| API | Held until |
|---|---|
| `DocumentPicker.getDocumentAsync` | a file is chosen, or the user backs out |
| `ImagePicker.launchCameraAsync` | the shot is framed, taken and confirmed |
| `IntentLauncher.startActivityAsync` | the viewer activity **finishes** |
| `Sharing.shareAsync` | the chooser is dismissed |

`IntentLauncherModule.kt` and `SharingModule.kt` both stash the promise before
`startActivityForResult` and resolve it from the result callback — so "open this
PDF" does not settle until the reader closes the PDF. Measured on an emulator: a
file attached after ~33s in the picker reported `took 37992ms`; a document left
open 21s reported `took 20935ms`, exactly **100ms after Back was pressed**; a
camera attach with permission and framing ran 104s. A *cancelled* pick reported
too — a slow write for a write that never happened.

The trap is that the wrapper is usually right. Timing a whole action is correct
for a database write, and the same wrapper typically also drives a `busy` flag —
which *should* cover the picker, so the control stops taking taps. The two spans
look like one and are not.

```ts
// The callback gets a helper for regions whose duration is not yours.
await run(async (untimed) => {
  const picked = await untimed(() => pickAttachment(source));   // a human
  if (!picked) return;
  await setDoc(ref, meta);                                      // charged
  await untimed(() => uploadBytes(ref, picked.blob));           // size, not you
  await finalize({ id });                                       // charged
});
```

Exclude the byte transfer for the same reason as the human: its duration is set
by file size and uplink, and a flat threshold written for a metadata write is the
wrong instrument. What is left charged — writes and callables — is the part that
should be fast regardless, which is the property worth alerting on. Report the
excluded total alongside, so a report is not quietly hiding time.

**The tell that this is your bug and not real latency:** the breadcrumbs show
`MainActivity` going `created → started → resumed` shortly before the report,
with `Running "main"` alongside. That is the activity being re-created on the way
back from the picker, not an app restart.

Do not answer it by raising the threshold. That is the tempting fix, it works
once, and it leaves you tuning a number against a measurement you know is wrong.

## Serverless events never arrive
The instance can freeze the moment the handler resolves. `await Sentry.flush(...)`
before returning. Exclude expected domain errors (`HttpsError`) or real defects
drown in users mistyping things.

## Expected user actions must not be reported as errors
Closing a Google sign-in popup raises `auth/popup-closed-by-user`. If the screen
catches it and the catch reports, "someone changed their mind" arrives in the
issue stream looking like a defect.

Swallow the cancellations on web — they are not failures:

```ts
if (code === 'auth/popup-closed-by-user' ||
    code === 'auth/cancelled-popup-request' ||
    code === 'auth/user-cancelled') return;
```

The native Google Sign-In SDK has always had the equivalent
(`SIGN_IN_CANCELLED`, `IN_PROGRESS`), so the two seams drift apart unless you
check both. Same principle as excluding `HttpsError` server-side: an expected
domain outcome is not a defect.

**This matters more once reporting actually works.** An issue stream full of
benign events is one nobody reads, and then the real report arrives and gets
scrolled past — the same failure mode as a flaky test suite teaching everyone to
re-run it.

## Signing out does not unsubscribe first, so the exit raises a denial
Firestore re-issues every live listen the instant the credential drops, and the
server refuses them — while the framework is still unmounting the screens holding
them. The result is a `permission-denied` reported from whatever screen the user
was on when they left, which is usually the one carrying the Sign out button.

It is not a defect: with no usable session every rule denies by design, so a
denial in that state carries no information. Publish a flag from the auth
callback — it runs in the same tick the credential changes, long before a server
refusal can return over the wire — and have the listener error path consult it:

```ts
onAuthStateChanged(auth, (user) => { setSessionCanRead(false); /* …then resolve */ })
// and where claims are published:
setSessionCanRead(!!profile && claims.status === 'active')
```

Cover the gated states too, not just signed-out. Being **disabled mid-session**
is the same shape — the claim flips under a screen that is still subscribed.

Keep it narrow, or it becomes the thing that hides the bug you needed: suppress
only `permission-denied`/`unauthenticated`, only while the account provably
cannot read. A denial to a signed-in, ACTIVE user is the interesting kind. Prove
the scoping by re-running a known real denial with the guard in place and
watching it still report.

## Report YOUR message for a listener error, not the SDK's
Hand `captureException` the raw `FirebaseError` from an `onSnapshot` error
callback and every live subscription in the app collapses into **one** issue,
titled `Missing or insufficient permissions`, over a stack of minified SDK
internals (`__PRIVATE_fromRpcStatus`, `PersistentListenStream#onNext`) that names
no screen, no collection and no query. It is unactionable: you cannot tell which
of two dozen subscriptions produced it without guessing.

If your live-data hook already takes a label — and it should, for the on-screen
error — put the label in the **title**, not only in a tag. Tags are per-event;
grouping is per-message, and grouping is what you read:

```ts
captureError(new Error(`Live data error (${label}): ${e.code}`),
             { source: label, code: e.code ?? 'none', detail: e.message });
```

The SDK frames were never worth reading; the label and the code are the entire
diagnostic. Same reasoning as sending the uid instead of the email — decide what
triage actually needs and send that, rather than forwarding whatever the library
handed you.

## A Java exception on the screen where a sentence should be
A filter that shows any message containing a space lets native failures
through: Expo module rejections (`Call to function '<Module.fn>' has been
rejected. → Caused by: java.lang.…`) and `expo/fetch` network errors
(`fetch failed: java.net.ConnectException: …`; a browser says `Failed to
fetch`). Match the Expo preamble in the filter, and translate transport
failures where they are thrown, passing an abort through unchanged.

## Send the uid, not the email
It correlates with your users collection — all triage needs — without putting
user addresses into a third-party service.

## "It flashes" / "something isn't drawn" when navigating
Users describe this as a rendering glitch. It usually is not: a live-data hook
that resets to `loading` on mount replaces the WHOLE screen with a spinner every
time you navigate — including the parts that did not change — then repopulates.

**Measure it before theorising.** Record the device and sample frames, then sort
by file size: a near-blank frame compresses to a fraction of a populated one.

```sh
adb shell screenrecord --time-limit 8 /sdcard/nav.mp4
adb pull /sdcard/nav.mp4 && ffmpeg -i nav.mp4 -vf fps=20 f_%03d.png
ls -lS f_*.png | tail          # smallest = blank; count them for the duration
```

Twenty consecutive frames at a quarter the normal size is a full second of blank
screen — not a transition problem, and no animation will fix it.

**Fix:** cache the last result per subscription and seed state from it on mount,
so returning to a screen you were just on renders immediately. Key the cache by
the query IDENTITY (label + the deps that define it) so a *different* query still
resets to loading — otherwise you reintroduce the far worse bug of showing one
query's data under another's heading. Evict on error so a failed listen cannot
be resurrected by a later mount.
