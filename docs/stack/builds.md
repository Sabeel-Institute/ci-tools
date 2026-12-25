# Expo, Metro and Android builds

## A UI change appears to have no effect
Screenshots come back byte-identical across a real code change.

A long-running `expo start` went stale and serves a bundle that no longer matches
source. **Restart the dev server before concluding the code is wrong.** Compare
screenshot file sizes — byte-identical output across a real change means a stale
bundle, not an ineffective fix.

## A successful build red-screens quoting another repo's paths
Metro's port 8081 is machine-wide, and an Android emulator reaches it at
`10.0.2.2:8081` — the host directly — so `adb reverse` does not redirect it.
Whoever holds 8081 serves your app. Add a preflight that refuses to start when
8081 belongs to another project.

## Works in dev, gone in the exported build
`expo export` sets `__DEV__` to **false**, so anything gated on it is stripped —
correctly, but surprisingly. E2E flows needing dev-only affordances must drive
`expo start`, not the export; assert the *absence* separately so the safety
property is tested rather than assumed.

## A config plugin you added does nothing (bare workflow)

You add a plugin to `app.json`, rebuild, and the permissions, services or
entitlements it is documented to add are simply absent from the app.

**Config plugins only run during `prebuild`.** In the bare workflow — a
committed `android/` or `ios/` directory — `expo run:android` does NOT re-run
prebuild, so the plugin never touches the native manifest. Nothing warns you;
the build succeeds.

This is nastier than it sounds, because a half-configured native module often
*half* works. Background audio, for example, kept playing on an emulator with no
foreground service and no permissions at all — Android is lenient there — so
every local check passed while the shipped app would have been killed under
memory pressure on a real device.

```bash
npx expo prebuild --platform android --no-install
git diff android/app/src/main/AndroidManifest.xml   # confirm ONLY what you expected
```

Read that diff rather than trusting it. Plugins add things you did not ask for:
one added `RECORD_AUDIO` to a playback-only app because its `recordAudio` option
defaults to true, which is both a scary Play-listing permission and a review
question you do not want to answer.

Verify against the INSTALLED package, not the source manifest — the merged one is
what ships:

```bash
adb shell dumpsys package <applicationId> | grep -oE "android.permission.[A-Z_]+" | sort -u
adb shell dumpsys activity services <applicationId> | grep -E "isForeground|foregroundServiceType"
```

## The app icon you configured is not the icon on the launcher

You set `icon` and `android.adaptiveIcon` in `app.json`, drop the PNGs in
`assets/`, rebuild, and the launcher still shows the old icon — or Expo's default
scaffold one. Nothing warns you; the build succeeds.

Same root cause as the config-plugin entry above: **Gradle compiles
`android/app/src/main/res`, and `app.json` is not consulted at build time.** With
a committed `android/`, `expo run:android` and `assembleRelease` never re-run
prebuild, so the mipmaps are whatever was committed. The config keys are inputs
to a *generator you are no longer running*.

`expo prebuild` would regenerate them — and take the rest of the native project
with it. **Prebuild defaults to CLEAN**: it deletes the native folder and
recreates it from the template, and `--no-clean` is the opt-out, not the other
way round. Hand edits go with it; a hardcoded `minSdkVersion` is the usual
casualty, and you find out when the floor you set for a permission-free API has
quietly dropped back to Expo's default.

It clears only the platforms named by `--platform`, so **scoping is what makes it
safe** — `--platform ios` will not touch a committed `android/`. A bare
`npx expo prebuild` hits every configured platform. There is a backstop (it bails
on a dirty git tree when it would delete an existing native folder), but a clean
tree is exactly when you are most likely to run it.

This asymmetry is worth designing for deliberately: commit the platform that has
hand edits, gitignore the one that does not, and keep everything the derivable
one needs in `app.json` — because **nothing changed in Xcode's UI survives a
regeneration**.

So write the resources yourself, matching exactly what prebuild would emit
(`@expo/prebuild-config/build/plugins/icons/withAndroidIcons.js` is the
authority — read it rather than guessing, it is a few hundred readable lines):

- `mipmap-<density>/ic_launcher_foreground.webp` at **108dp** × {1, 1.5, 2, 3, 4}
- `mipmap-<density>/ic_launcher.webp` and `ic_launcher_round.webp` at **48dp** ×
  the same scales (round is a circle crop)
- `mipmap-anydpi-v26/ic_launcher.xml` **and** `ic_launcher_round.xml`, both
  pointing at `@color/iconBackground` and `@mipmap/ic_launcher_foreground`
- `<color name="iconBackground">` in `values/colors.xml`

Keep `app.json` in sync anyway, so a future prebuild is a no-op rather than a
conflict.

**The safe area is 66.67%, not "about two thirds".** The foreground is resized to
fill the whole **108dp** layer, of which only the central **72dp** survives the
launcher's mask. On a 1024px canvas that is a safe **radius of 341** — eyeballing
it at 350 puts 9px of artwork where a circular mask shaves it, which reads as a
flat edge on one side of a disc. Prove it on pixels rather than arithmetic:
composite the foreground over the declared background colour, mask with a circle
inscribed in the inner 72/108, and assert no ink is lost.

Verify on a device, not from the build. The zip listing will not help — resource
shrinking renames everything to `res/-6.webp` — so install it and read the
launcher:

```bash
adb shell input keyevent KEYCODE_HOME && adb shell input swipe 540 2000 540 400 300
adb exec-out screencap -p > drawer.png     # then actually look at it
```

A web favicon has the mirror-image trap: `web.favicon` **does** still apply when
you override Expo's HTML template with your own `public/index.html` — the export
injects the `<link rel="icon">` into whatever template you supply. Confirm by
grepping the exported `index.html`, not by reasoning about it.

## Metro insists a module does not exist, and the file is right there

`The module could not be resolved because none of these files exist`, listing a
path you can `ls` and see.

Metro cached its resolution before the package was installed. Installing a
dependency while Metro is running does not invalidate that cache, and a native
rebuild does not either — the packager is a separate process with its own state.

Restart Metro with `--clear`. Worth suspecting **any** time a module resolution
error names a file that demonstrably exists.

## `import()` splits a web chunk — and every deploy strands the tabs already open

A heavy component used on few screens (an editor, a chart) can leave the first
load: `React.lazy(() => import('./Editor'))` makes `expo export --platform web`
emit a separate `Editor-<hash>.js`, no router needed, and the main bundle sheds
it. Measure from the exported bundle's source map rather than assuming.

The trap is the next deploy. Hosting keeps only the new release's files, so a
tab opened before it asks for a chunk hash that no longer exists — and an SPA
rewrite (`"**" → /index.html`) answers with the app's HTML and a **200**. The
production loader injects a `<script>`; HTML "loads", throws a parse error,
never registers the module, and the `import()` rejects. To the user: the screen
that needed the chunk is broken until they think to refresh.

Reload once, and only once:

```ts
const Editor = lazy(() =>
  import('./Editor').then(
    (m) => ({ default: m.Editor }),
    (e) => {
      if (Platform.OS !== 'web') throw e;
      const last = Number(sessionStorage.getItem('chunk-reloaded-at') ?? 0);
      sessionStorage.setItem('chunk-reloaded-at', String(Date.now()));
      if (Date.now() - last < 60_000) throw e;   // a second failure is a real fault
      window.location.reload();
      return new Promise<never>(() => {});
    },
  ),
);
```

Prove it in the browser suite: `page.route(/Editor/, …)` fulfils the FIRST
chunk request with the app's HTML (status 200, `text/html`) and lets the second
through; assert the component appears and exactly one `load` event fired. The
dev server fetches and evals instead of injecting a script, so the same
interception rejects the same way there.

## `Cannot read property 'reload' of undefined` in a native debug build
A lazily loaded chunk (`React.lazy`, `import()`) after Metro's websocket has
closed (the app sat in the background, Metro restarted): the dev HMR client
answers a chunk load with `window.location.reload()` (`expo/src/async-require/hmr.ts`),
which native lacks. Debug only — `export:embed` bundles with `splitChunks: false`
and `lazy: false`. Splitting buys native nothing, so make the lazy wrapper the
`.web.tsx` sibling and let the base file re-export the component directly.

## The camera stops opening after a display-size or language change
A change not in `android:configChanges` recreates the activity; JS survives,
navigation restarts at the root, and expo-image-picker's `launchCameraAsync`
rejects until the process restarts: `Attempting to launch an unregistered
ActivityResultLauncher`. expo-document-picker is unaffected. Reproduce with
`adb shell wm density <dpi>` while the app is open. Wrap the launch and tell
the person to reopen the app. Adding `fontScale` to `configChanges` is not the
way out (React Native 0.86): mounted text is redrawn at the new size without
being measured again — clipped lines, a garbled tab bar until restart.

## Stale config baked into a bundle
`EXPO_PUBLIC_*` is **inlined at build time**. Build with `--clear` when config
changes. Corollary: `EXPO_PUBLIC_*` can never hold a secret — anyone with the app
has it.

## A native DEBUG build ignores an `EXPO_PUBLIC_*` flag you did set
The app on the emulator behaves as if the flag is unset — no dev-only affordance,
pointing at the wrong backend — even though you exported it.

A native **debug** build carries almost no JS: it loads the bundle, and the
inlined `EXPO_PUBLIC_*` values, **from Metro at launch**. So the flag has to be
set in the environment that started *Metro* (`EXPO_PUBLIC_X=1 expo start`), not
when you built the APK — and Metro's transform cache can hand back an older
bundle. **Restart Metro with `--clear` and the vars set**, then relaunch. The APK
itself holds no `EXPO_PUBLIC_*` values to fix.

## You are screenshotting a build that is not your latest code
The running app shows behaviour that does not match the change you just made, and
you start debugging a fix that is actually already correct.

The installed build is stale. `expo run:android` printing **BUILD SUCCESSFUL is
not proof it installed** — if the emulator drops during the run (a shared AVD is
flaky), the install step never happens and yesterday's APK is still on the
device. Confirm what is actually installed before trusting any screenshot:

```bash
adb shell dumpsys package <applicationId> | grep versionName
```

Derive `versionName` from `app.json` so that number means something — a scaffold
default that never bumps makes "which build is this?" unanswerable, on the device
and in your crash reports.

## `run:android --no-bundler` against a dev server you started yourself
Same symptom as the section above — the app renders code you have changed — but
the installed APK is current and the JS is what is stale, so every check that
proves the build is fresh passes and tells you nothing.

`--no-bundler` says "do not start Metro, one is already running." Point it at a
dev server you launched separately and the app installs, connects, signs in and
behaves normally, while never picking up another source edit. What makes it
expensive is how thoroughly it looks like your change is wrong:

- Metro logs the rebuild, including a full re-bundle on every app restart;
- fetching the bundle URL by hand returns a bundle that CONTAINS your edit;
- force-stopping and relaunching does not help, and neither does a reload;
- so the reasonable conclusion — "the edit is live, therefore the fix is wrong" —
  is false, and you go and change working code.

Probe it before believing any negative result: make an unmissable edit (a font
size, a background colour) rather than reasoning about the subtle one. If the
probe does not show either, the loop is broken, not the fix.

The fix is to let the tool own its bundler — run `expo run:android` with the
`EXPO_PUBLIC_*` vars in ITS environment, since those are read from whatever
started Metro. Use a separately started server only for something that needs it
in a different mode (seeding through the web build, say), and stop it before the
native run rather than sharing it.

**On iOS the same trap has a second door.** `expo run:ios --port N` with a Metro
already on N prints "Skipping dev server" and reuses it, with the same
staleness, and `--port` with `--no-bundler` is refused outright. Worse, a Metro
started with **`CI=1`** (the usual way to stop an agent's shell from being
prompted) runs with "reloads are disabled": it serves the first bundle it built
for as long as it lives. A new platform file (`Foo.ios.tsx` beside `Foo.tsx`)
is not resolved by a running Metro at all. Whatever the loop, the check is the
same: fetch the bundle the app fetches and grep it for a string only your edit
contains, never for a word a library also uses; then restart Metro with
`--clear` and relaunch.

## A release build that finished in eleven seconds shipped the previous label
The sign-in label (or whatever you inject through an `EXPO_PUBLIC_*` value at
release time — a commit sha, a build date) reads the PREVIOUS build's value on a
release APK you just built from a new commit. `BUILD SUCCESSFUL` in eleven
seconds is the tell: a full release bundle takes minutes.

Gradle does not know `EXPO_PUBLIC_*` exists. The bundling task
(`createBundleReleaseJsAndAssets`) declares its inputs as the JS sources and
the bundler config, so a commit that changed no JavaScript — a manifest fix, a
Gradle version bump, docs — leaves it `UP-TO-DATE`, and the previous bundle,
with the previous environment inlined, is packaged again under the new
`versionName`. Every check that reads the APK's manifest passes.

Force the bundle to rebuild (`--rerun-tasks`, or delete the task's output
directory under `app/build/generated/assets/`) and check the bundle itself
before installing — not the manifest, not the file date:

```sh
unzip -p app/build/outputs/apk/release/app-<abi>-release.apk assets/index.android.bundle \
  | grep -ao "$(git rev-parse --short HEAD)"
```

(Hermes stores strings as UTF-16, so a grep for a longer token can miss — see
"Grepping a release bundle for a string gives FALSE NEGATIVES"; a short ASCII
sha is found reliably.)

## The version number is a store contract, and Android hides that from you
Adopt this before the first release even if iOS is hypothetical. Fixing it later
costs a re-release, because by the time App Store Connect tells you, the version
is already tagged, built and installed on people's phones.

**The version is exactly three integers, `X.Y.Z`, in ONE file** (`app.json` →
`expo.version`). Everything else derives from it.

No pre-release suffix (`1.2.3-beta.1`), no fourth component, no leading `v`, at
most 18 characters, strictly increasing, never reused. These are Apple's, from
[TN2420](https://developer.apple.com/library/archive/technotes/tn2420/_index.html):
`CFBundleShortVersionString` takes digits and periods only, at most three
components. Android is far laxer about the version *name* — which is the trap. A
scheme that worked for years on Android is rejected the first time it meets App
Store Connect, and nothing warns you in between. Starting at `0.x` is fine:
`0.25.0 < 1.0.0`, so the eventual jump still increases.

**Also ban leading zeros**, which the shape check `^\d+\.\d+\.\d+$` lets through.
`2026.07.01` is legal to Apple, but `07` and `7` are the same number, so a
date-style scheme can produce a version that does not increase. Use
`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$`.

**The Android `versionCode` bites first.** Derive it from the semver, and give
each field *three* digits. The common two-digit scheme collides:

```
0.1.99 -> 199,  0.1.100 -> 200,  0.2.0 -> 200   <-- same number
versionCode = major*1000000 + minor*1000 + patch      // 0.25.0 -> 25000
```

That leaves room for 999 minor and 999 patch, and major up to 2147 before
Android's signed-32-bit ceiling. **Throw from the build** on a version that is
malformed or out of those ranges, rather than silently computing a wrong number —
a collision is invisible until an install refuses.

Android refuses to install an APK whose `versionCode` is not greater than the
installed one, so that release simply never goes out. Widening the multipliers
later is safe; narrowing never is — check the new formula produces a larger
number than the old one did for the current version.

Enforce it in **three** places, because each catches what the others cannot: a
CI/lint script (catches a web-only release that never runs Gradle), the Gradle
config (fails even when nobody ran the script), and the release step (the last
gate before a tag and a public download exist). And **test the validator against
the shapes it exists to stop** — `1.2.3-beta.1`, `1.2.3.4`, `v1.2.3`,
`2026.07.01`, `0.1.1000`. A self-test that runs on every invocation costs
microseconds; writing one is how you discover your regex accepts dates.

When iOS actually arrives, `CFBundleVersion` (the build number) is **separate**
and needs its own scheme — on iOS it must increase within a version train and may
repeat across trains; on macOS it must increase forever and may never repeat. Do
not assume it can mirror `versionCode`. Git tags may keep a `v` prefix; Apple
never sees your tags, only the bundle.

## Your source AndroidManifest is not the permission list
Libraries merge their own `uses-permission` entries in. A comment in your
manifest saying "only INTERNET and VIBRATE" is describing one input to the
merger, not the result — and it invites exactly the wrong conclusion at review
time. Read `android/app/build/intermediates/merged_manifest/…`, or the built
APK's badging, and say in the comment that the file is not the whole story.

## Library manifests merge permissions you did not ask for
`expo-file-system` and `expo-image-picker` both declare READ/WRITE_EXTERNAL_STORAGE
(capped at API 32) in their own manifests, and the merger folds them into your
app silently. Check the MERGED manifest
(`android/app/build/intermediates/merged_manifest/...`), not your source one.
Suppress with `tools:node="remove"` only where you are sure — a permission a
library declares for a path your test devices are too new to exercise is one you
cannot verify removing, and stripping it breaks the feature for whoever has the
oldest phone.

## A Gradle daemon plus emulators looks exactly like a broken diff
`expo run:android` leaves a Gradle daemon resident on roughly 3.7 GB. Start the
Firebase emulators on top of that on a Linux box running **earlyoom** — whose
default `--prefer` list includes `java` and `gradle` — and the OOM killer takes a
JVM. The one it takes is usually the Firestore emulator, mid-suite.

The reason this costs hours is that the symptom does not resemble memory
pressure. You get ECONNREFUSED and a wall of failed-and-skipped tests, which
reads as "my change broke the suite", so you go and audit your own diff. Nothing
in the output mentions memory.

Stop the daemon before starting emulators (`./gradlew --stop` in the test
script), rather than disabling it globally — that keeps the dev build loop fast
and costs only a cold Gradle start on the next build. Release builds should pass
`--no-daemon` anyway; it is the DEBUG path that leaks one.

Two projects hit this independently before either of us worked out what it was.
