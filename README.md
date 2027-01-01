# ci-tools

The CI, release and device-test tooling of the Sabeel Institute apps (LMS,
Kanban, Time Tracker): one copy, which each app pins to a commit. What differs
between the apps is said once, in each app's `ci-tools.json`.

```mermaid
flowchart LR
  T[ci-tools main] -- "commit pinned in package-lock.json" --> A[app repository]
  A -- "npm ci (local)" --> L["npx sabeel-ci &lt;command&gt;"]
  A -- "first step of every CI job" --> C["clone at the pin, refuse a commit not on main,<br/>sabeel-ci on PATH"]
  T -- "workflows/*.yml, rendered by sabeel-ci workflows" --> W[app .github/workflows]
```


**The guides:** what the three apps learned about their stack (Expo,
react-native-web, Firebase) and about the App Store and Google Play is in
[`docs/`](docs/README.md), one file per topic, with its scripts in `tools/`.
An app has them in `node_modules/@sabeel-institute/ci-tools/`.

## In an app

```sh
npm install --save-dev github:Sabeel-Institute/ci-tools#<commit>
npx sabeel-ci workflows        # render the shared workflows into .github/workflows/
npx sabeel-ci check-app        # what ci-tools assumes of the app
npx sabeel-ci <command> [args] # any command below
```

`sabeel-ci` runs from anywhere inside the app; each command works at the app's
root, the directory holding `ci-tools.json`.

### Setting up and checking an app

| Command | What it does |
|---|---|
| `check-app` | The app meets what these tools assume: a valid `ci-tools.json`; one short `AGENTS.md` whose pointers lead somewhere and no `CLAUDE.md` beside it (`lib/agents.mjs`); the rendered workflows unchanged; signing secrets read only inside the `release-build` environment and every release checking its owner first, in the app's own workflows too; `.gitignore` covering the files CI writes from secrets, the build stamp and `functions/.secret.local` (never committed); no `github-actions` entry in the app's `.github/dependabot.yml`, and one for `/functions` ignoring every dependency; identifiers the pre-merge fixtures accept; the version written only in `app/app.json` (Gradle derives Android's; the iOS build number and the manual's version line agree) and a deploy-log entry for it; the emulator ports and project in `firebase.json`, `app/src/env.ts` and `packages/shared` in step with `ci-tools.json`, no port stated in `scripts/` or `package.json`, and no other emulator project named there, in `firebase.json`, `.firebaserc` or `functions/.env*`; `functions/package.json` depending on `@google-cloud/functions-framework` and `functions/package-lock.json` in step with it; the Firebase app config committed (`app/google-services.json`, the identical `app/android/app/google-services.json`, `app/GoogleService-Info.plist`), naming the app's package, bundle id and `.firebaserc` project, since no secret writes it; Sentry set up as "Sentry" below says; the web push key committed as `VAPID_PUBLIC_KEY` in `app/src/firebase-config.ts`, a P-256 public key; the Hosting site with its predeploy, `.firebaserc`, the Android manifest's notification channel, the google-services plugin, release signing and the ignored key files, as the app contract under "ci-tools.json" says |
| `workflows [--check]` | Render `workflows/*.yml` into `.github/workflows/`, and `workflows/actionlint.yaml` (runner labels actionlint does not know yet, such as `xcode-27`) into `.github/actionlint.yaml`, or fail on any difference |

### Builds and their checks

| Command | What it does |
|---|---|
| `build-info` | Stamp `app/src/build-info.ts` with `app.json`'s version and the commit, `+` when the tree is dirty, for the sign-in label |
| `build-web [--source-maps \| --emulators]` | The web export: version check, stamp, `expo export --clear`, tree-shaken, into `app/dist-web`, which must carry the stamp. Refuses while `EXPO_PUBLIC_USE_EMULATORS` is set in the shell or in a dotenv file in `app/` (`app/.env*`); `--emulators` builds for the emulators on purpose and sets it itself. `--source-maps` writes the maps beside the scripts and requires each script to hand its debug id to the Sentry SDK, as the release build does |
| `build-aab [--check]` | The signed Play bundle: version check, a deploy-log entry for the version, Sentry set up (the native DSN, the token, `build.gradle`'s `sentry.gradle`), stamp, `gradlew bundleRelease` with `ci-tools.json`'s Sentry org and native project, then no unsigned or debug-signed bundle; refuses while `EXPO_PUBLIC_USE_EMULATORS` is set, as `build-web` does; `--check` stops before the build |
| `check-version` | `app.json`'s version is store-legal, and Android's versionName and versionCode follow from it |
| `deploy-notes <version> [--title]` | A release's notes, from the deploy log in `docs/PHASE_STATUS.md` |
| `check-text-sources` | No tracked source file holds a control byte that makes tools treat it as binary |
| `icons` | Write `app/src/icons/glyphmap.json` and `icons.ttf` from `names.json`: the Material Icons glyphs the app names, cut from the `@expo/vector-icons` it installs (see "Icons" below) |
| `run-android [options]` | `expo run:android` on the one emulator running, never on a real device: Expo alone takes the first device adb lists, and adb lists a tablet it found over Wi-Fi. `check-app` refuses an app script that calls `expo run:android` itself |
| `preflight-metro` | Refuse to start Metro while another project's Metro holds port 8081 |
| `films <lines\|tts\|asr\|record\|publish>` | The app's narrated help films: the narration rendered and checked, each film recorded on a phone and a computer, and published to a Firebase Hosting site or a Cloudflare R2 bucket (see "Help films" below) |

### Dependency updates

Dependabot updates `package.json` files and the root lock, and nothing else.
`functions/package-lock.json` is generated from the root lock, so an app's
`.github/dependabot.yml` has an npm entry for `/functions` that ignores every
dependency (`check-app` fails without it): Dependabot's security updates read
every lock in the repository, and its pull requests against that lock alone
fail as drift.
A pull request of its that moves a functions dependency or a native package
needs the rest before CI passes, each one a commit on its branch:

| Command | What it does |
|---|---|
| `sync-functions-lock` | Bring `functions/package-lock.json`, which Cloud Build installs from, in step with `functions/package.json` (`check-app` fails until it is): updated in place, so only what the manifest moved changes, with each direct dependency at the root lock's version |
| `pods [--check\|--write]` | On a Mac: regenerate `app/ios` (a prebuild scoped to iOS) and install the pods `app/Podfile.lock` pins; when pod install refuses the lock because a package moved a pod built from `node_modules`, update those pods alone. `--check` fails unless the pods installed are the lock's (`build-ios` and the pre-merge iOS build); `--write` writes them to `app/Podfile.lock` |

An Expo patch can recommend a newer minor of a package Dependabot holds back;
the pre-merge SDK check names it with the `npm install` that takes it.

### Releases

| Command | What it does |
|---|---|
| `release <X.Y.Z> [--notes <entry.md>] [--dry-run]` | Open the release pull request from origin/main: the version, the iOS build number, the manual (its version line and PDF, through `render-manual`) and the deploy-log entry |
| `render-manual` | `docs/USER-MANUAL.md` to `docs/USER-MANUAL.pdf` with Chrome: a cover with the Sabeel logo (`app/assets/logo.png`), `app.json`'s name less "Sabeel Institute" or "Sabeel", its version and this month; refuses a manual whose "*For app version X.Y.Z · <Month YYYY>*" line names another version, or where a list item would print as part of the paragraph before it (the renderer is python-markdown, which, unlike GitHub, needs a blank line before a list item that follows a paragraph line). Screenshot pairs are a `<div class="pair">` of a `figure.ph` (phone, first) and a `figure.wd` (computer), printed side by side with the phone on the left; images relative to `docs/`. Python (`scripts/lib/render-manual.py`, PEP 723), run with `uv run --script`; needs `uv` and `google-chrome` |
| `release --ship` | On main once the owner has merged it, building and signing nothing here: wait for the Native workflow's iPhone flows on the commit and refuse it unless they passed; wait for the Android workflow's build of the commit and refuse one that failed; have Publish Android check CI's bundle and Play's permission, then upload it to Play internal testing; fetch the universal APK Play signs from it (`play-apk`) and cold-start it; last, the GitHub release (the tag) with that APK and the manual |
| `play-apk <out.apk>` | The universal APK Play generated from the published bundle of `app.json`'s version, signed exactly as Play installs it; refuses any signer but `release.appSigningCertificate`, and an APK carrying Play's installer check (automatic protection must be off in Play Console). Lists and downloads only |
| `publish-play --check\|--internal` | The release bundle to Play internal testing: refuses one not signed with a release key, not HEAD's clean commit or not `app.json`'s version; uploads a draft and completes it only once Play signs the APKs phones install with `release.appSigningCertificate`. `--check` runs the gates and proves the Play permission |
| `check-ios-config` | The iOS configuration that otherwise fails at upload, review or runtime: the plist against `app.json` and the Firebase project, plugins, export compliance, version and build number, icon, the native Sentry DSN, privacy manifest |
| `build-ios [--check]` | On a Mac: every gate (the Sentry token among them), then archive and export a signed App Store `.ipa` to `build/ios/export`, its symbols uploaded to `ci-tools.json`'s native project; never uploads the app. `--check` runs the gates and builds nothing |
| `play-promote <X.Y.Z> --notes <file> [--commit]` | The version testers have, a completed internal-testing release, to Play's production track with the notes as "What's new" (en-US, 500 characters at most): the same bundle, never a new upload. Without `--commit` Play validates it and the edit is discarded, so nothing changes. Needs "Release to production" for the publishing account |
| `app-store inspect\|prepare\|attach\|submit <X.Y.Z>` | The TestFlight build of the version to App Store review: `inspect` reads the build's state, the versions and their review details; `prepare --whats-new <file>` makes the version with that build, released on approval, sets What's New and copies the live version's review details when it has none; `attach <file>` adds a file, such as a walkthrough video, to the review details; `submit` sends it. Prints no password, phone or email. The App Store Connect key from the environment or `app/.env.sentry-build-plugin` |
| `next-patch` | For the iOS workflow's Apple check: writes the next patch version and its build number into `app/app.json`, and a deploy-log entry saying the build is never released. The workflow commits it on the runner only |
| `testflight-check <bundle-id> <version> <build> <commit>` | Before a TestFlight upload: the commit is the one tagged `v<version>` on GitHub, and App Store Connect has not taken the build number |

### In CI

| Command | What it does |
|---|---|
| `ci-platform <task>` | Signed release builds, through `build-aab` and `build-web`, and their provenance: `prepare-android`, `prepare-web`, `prepare-ios`, `asc-key`, `android`, `web` (with its source maps beside the site), `resolve-build`, `resolve-android-build`, `sourcemaps` (Deploy Web's upload to Sentry), `deploy-config`, `validate-auth` |
| `ci-play verify\|release` | Check a downloaded Play bundle, then check Play access or publish to internal testing through `publish-play` |
| `ci-hosting-smoke [--preflight]` | Read-only checks of a Hosting release, before and after publishing |
| `ci-hosting-smoke --live` | The live web app, between deploys: it must serve, byte for byte, the Web workflow's build of the commit its scripts are stamped with (the Health workflow) |
| `health-issue <check>=<outcome>…` | The Health workflow's one `health` issue: opened or commented on when a check did not pass, closed on a run that passes |
| `ci-functions require-ci\|plan\|verify` | Guards around a Cloud Functions deploy; `plan` names a new public function, whose invoker is bound by hand |
| `ci-functions health` | Every callable in production answers for itself; the Health workflow runs it every 6 hours |
| `ci-functions warm` | Every callable on the local emulators, once, so each function's worker is up; `native-e2e` runs it after the seed, but not beside x86Sim's phone, whose memory the workers would take |
| `ci-premerge <task>` | Pull-request builds with no secrets: `sdk`, `backend`, `prepare`, `bundles` (the production JavaScript of both phones, through Hermes), `android`, `ios` |
| `docs-only` | Whether a pull request changes documentation alone, and whether it is a release's own ("Documentation-only pull requests" below) |
| `native-fingerprint debug\|release` | Each platform's cache key: the Expo fingerprint of the native inputs its debug build (`debug`) or release build (`release`) compiles ("Native builds in CI" below) |
| `ci-android-sdk` | The Android SDK packages Gradle needs, with retries |
| `ci-avd` | Boot an emulator on a GitHub runner |
| `screens-report <shots>` | An HTML report of a screenshot run, diffed against main's last one |

### Emulators and devices

| Command | What it does |
|---|---|
| `emulators` | The app's Firebase emulators, left running: ports freed, functions built, inside `emulators.functionsWrapper`. A Functions worker has 120 s to load (`FUNCTIONS_DISCOVERY_TIMEOUT`, unless set), here and in `test-emulator` |
| `emulator-secrets` | Write `functions/.secret.local` from `ci.emulatorSecrets`, for an emulator stack the app starts itself (its browser suites; CI's browser job runs it) |
| `test-emulator` | The functions workspace's emulator suites: `test:emulator:rules` without the Functions emulator, then `test:emulator:functions` with it |
| `free-emulator-ports [--stop-running]` | Stop this checkout's leftovers on the app's emulator ports, and the functions runtimes they orphaned. A suite this checkout is running on purpose (`npm run emulators` in another terminal) is named and left running, and the command fails; `--stop-running` stops it too |
| `ports [<name>\|--suite\|--project]` | The app's ports and Metro's (`metro`, 8081, shared by every app), one of them, those an emulator run binds, or the emulators' project (`demo-sabeel-<name>`) |
| `machine [--json]` | What runs on this machine, in every user's session, how much memory each holds, and whether an Android emulator, the iPhone or the narration may start now ("This machine" below) |
| `listeners [<name>\|<port>…]` | What listens on the app's ports and Metro's: the process, its directory and its command. Named ports are listed free or held. Stops nothing |
| `jdk21` | The home of a JDK 21 or later, for the emulators (`SABEEL_JDK21_HOME`, `~/opt/jdk-21`, `JAVA_HOME`, `java`) |
| `emulator headless\|window [--user-override] [--read-only]\|list\|shot <name>\|kill [serial]` | This machine's AVD (`tb_emu`, or `SABEEL_AVD`): boot it, without KVM in software. Refuses beside any Android emulator, an iPhone simulator or the films' narration, and names what runs and where it was started ("This machine" below); `list` names them all |
| `check-release <aab>` | Five cold starts of a release bundle on an emulator |
| `native-e2e [--ios] [--build <dir>] [--seed <script>] [--clean-status-bar] [flow]` | The Maestro flows in `maestro/` against the debug build in `<dir>` (from `native-build`), or one it builds, and the app's emulators, seeded by `scripts/seed-emulators.mjs` or `<script>` run with `SEED_STRICT=1` (a seed that skips a step it could not do must fail when that is set), on the one booted Android device or an iPhone simulator (`IOS_SIMULATOR` names the model, by default `iPhone 18 Pro`; `iPhone 18 Pro Max` for store screenshots; on Linux, x86Sim's running phone); `--clean-status-bar` shows 9:41 with full signal and battery, for store screenshots, and puts the status bar back after; screenshots, Maestro's report and the logs in `shots/native/`, `resources.log` among them: memory, swap, disk, load and the largest processes every 20 s, also printed to the job's log in CI, where a runner shut down for running out of memory cannot lose it. A flow that fails runs once more on its own, with the flows a run that ended early never reached; one that passes then is named flaky (`shots/native/flaky.txt`, and a warning on the GitHub job), and the run passes. The second try's report and screens are in `report-retry.xml` and `retry/`. A `--build` inside `shots/native/`, which each run clears, is refused. Copies the flows' shared steps from ci-tools' `maestro/` into `maestro/ci-tools/` (ignored by Git) for each run |
| `install-maestro` | Maestro at a checksum-pinned version; prints its bin directory |
| `ios-boot` | Start booting the iPhone simulator `native-build` and `native-e2e` use, and return at once: the Native workflow's first iOS step, so the eleven minutes a new simulator keeps a CI Mac busy pass under the setup |
| `iphone-linux doctor\|start\|stop\|app\|build\|flows\|as-new\|sound\|tap\|dismiss-toasts\|open` | The debug app on an iPhone simulator on Linux (x86Sim) ("An iPhone on Linux" below); never beside an Android emulator or another iPhone ("This machine" below) |
| `native-build android\|ios <dir> [--fresh]` | The debug app the flows install: `<dir>/app-debug.apk` for the Android emulator, or `<dir>/<App>.app` for an iOS simulator (Xcode on macOS, x86Sim on Linux). Off CI it keeps the last three builds per app and platform under their native fingerprint (`~/.cache/sabeel-ci/native-builds`) and reuses one instead of building, unless `--fresh`; only on CI does it stop the Gradle daemon, which locally would stop every checkout's |

### Push

| Command | What it does |
|---|---|
| `check-push [fcm\|apple]` | Against the real project: FCM and both Apple services accept a message from it, and refuse a token that cannot exist with an answer the functions prune on |
| `check-web-push` | The exported web bundle carries a VAPID public key (the app's `VAPID_PUBLIC_KEY`) and the permission path; `ci-platform web` runs it on every web release build |
| `send-test-push [--apple <development\|production>] <token> [key=value …]` | One real push to one device, opening what the pairs name |

## ci-tools.json

Every key is checked; an unknown or misspelt one fails every command.

| Key | Meaning |
|---|---|
| `name` | The app's short name: lowercase words joined by hyphens, at most 18 characters. The emulators run under the demo project `demo-sabeel-<name>` |
| `ci.browserSuites` | The npm scripts the CI browser job runs, one runner each; `test:screens` is the sweep, and its `shots/screens/` feeds the screens report |
| `ci.emulatorSecrets` | Each secret the functions bind in the emulators, with its placeholder (`{"SENTRY_DSN": "disabled"}`): `functions/.secret.local`, which `emulators`, `test-emulator` and `emulator-secrets` write, so the app keeps no copy |
| `ci.knip` | Run `npm run knip` in CI |
| `ci.ffmpeg` | ffmpeg on the test runners |
| `ci.mediaStore` | SeaweedFS on the integration and browser runners (`WEED_BIN`) |
| `sentry.org`, `sentry.projects.native`, `.web`, `.functions` | The app's Sentry organization and projects, by slug: Android and iOS upload their source maps and symbols to `native`, Deploy Web the web build's to `web`; the functions report to `functions` ("Sentry" below) |
| `ios.backgroundPlayback` | The app plays with the phone locked: `check-ios-config` requires expo-video's `supportsBackgroundPlayback` |
| `emulators.base`, `.extras`, `.functionsWrapper` | The app's port block, its own extra ports and the command its Functions runs go through ("Emulator ports" below) |
| `native.seedWeb` | The seed (`scripts/seed-emulators.mjs`) drives the web app: a web dev server runs on the app's `web` port for it, its address in `E2E_BASE` |
| `native.reversePorts` | Ports the app reaches on this machine's `127.0.0.1`, which the Android emulator is given (`adb reverse`) |
| `films.module`, `films.publish`, `films.instruct` | The app's films module (relative to its root); where `films publish` sends them, `{ "firebase": "<site>" }` or `{ "r2": "<bucket>", "prefix": "help/" }`; how the narration speaks, when not `lib/films/tts.py`'s own way ("Help films" below) |
| `release.appSigningCertificate` | The SHA-256 of the certificate Play signs installed APKs with (Play Console, App integrity), as Play Console prints it |

Every app provides the npm scripts the CI workflow runs: `lint`, `typecheck`,
`test`, `test:emulator`, each of `ci.browserSuites`, and `knip` when
`ci.knip` is set. Browser and device suites write screenshots under `shots/`.
Its Maestro flows name their app `appId: ${APP_ID}`, which `native-e2e` sets
to the build it installed, and `scripts/seed-emulators.mjs` seeds the
emulators for them, run with node from the app's root. A step that moves the
app on goes through `ci-tools/tap-until.yaml` (tap `TARGET` until `EXPECT`
shows) or `ci-tools/back-until.yaml` (Back from the screen showing `FROM` until it is gone):
a saturated CI simulator drops taps that land before a screen takes input,
and these take a step again only while its screen is still showing, so a real
failure still fails. A typed field is read back before it is submitted. The
app's `.gitignore` covers `maestro/ci-tools/`, where `native-e2e` copies these
steps for each run. Its
`.github/dependabot.yml` leaves out `github-actions`: this repository's
Dependabot updates the actions in the templates, and the app takes them with
its next pin.

Its Android build, held by `check-app`:

- `app/android/app/build.gradle` signs releases with the properties file
  `SABEEL_KEYSTORE_PROPERTIES` names, which `ci-platform` sets in CI, and
  stops a release it cannot sign: without a key AGP creates no
  `validateSigningRelease` task and packages the release unsigned. The stop
  goes after the `android { }` block; a null signing config, the pre-merge
  build's, passes:

  ```groovy
  gradle.taskGraph.whenReady { graph ->
      def releaseSigning = android.buildTypes.release.signingConfig
      def packagesRelease = graph.allTasks.any { it.project == project && it.name ==~ /^(package|sign)Release(Bundle)?$/ }
      if (packagesRelease && releaseSigning != null && releaseSigning.storeFile == null) {
          throw new GradleException("No release key: …")
      }
  }
  ```
- `app/android/build.gradle` takes the google-services plugin at 4.4.4.
- Release builds are shrunk: `app/android/gradle.properties` sets
  `android.enableMinifyInReleaseBuilds=true` and
  `android.enableShrinkResourcesInReleaseBuilds=true`.
- `app/android/build.gradle` takes Sentry's Android Gradle plugin at the
  version `@sentry/react-native` pairs with its Android SDK
  (`sentryAndroidGradlePluginVersion` in its Expo plugin), and
  `app/android/app/build.gradle` applies it (`apply plugin:
  "io.sentry.android.gradle"`). It stamps each shrunk build with the UUID the
  SDK reports and uploads that build's R8 mapping file, under `sentry.gradle`'s
  gate, the token reaching sentry-cli as `SENTRY_DOTENV_PATH` and never on a
  command line; without the file, or with `SENTRY_DISABLE_AUTO_UPLOAD=true`,
  it uploads nothing:

  ```groovy
  def sentryBuildEnv = file("$projectRoot/.env.sentry-build-plugin")
  sentry {
      includeProguardMapping = true
      autoUploadProguardMapping = sentryBuildEnv.exists() && System.getenv('SENTRY_DISABLE_AUTO_UPLOAD') != 'true'
      telemetry = false
      autoInstallation {
          enabled = false
      }
  }
  tasks.withType(io.sentry.android.gradle.tasks.SentryCliExecTask).configureEach {
      if (sentryBuildEnv.exists()) environment('SENTRY_DOTENV_PATH', sentryBuildEnv.absolutePath)
  }
  ```
- `AndroidManifest.xml`'s `<application>` sets `android:allowBackup="false"`:
  Android backs up none of the app's data, the stored sign-in included.
- Every request goes through `NetworkClient.kt` beside `MainApplication.kt`,
  which is `lib/android/NetworkClient.kt` with the app's package written in,
  and `MainApplication.onCreate` installs it before React Native starts
  (`OkHttpClientProvider.setOkHttpClientFactory { networkClient(applicationContext) }`):
  a 10 s connect timeout, an HTTP/2 ping that finds a dead connection within a
  minute, and no ping on uploads (Cloud Storage requests and PUTs).
- `AndroidManifest.xml` makes the functions' channel, `PUSH_CHANNEL_ID` in
  `packages/shared/src`, the default: `<meta-data
  android:name="com.google.firebase.messaging.default_notification_channel_id"
  android:value="…"/>`.
- `.gitignore` covers `*.jks`, `*.keystore`, `*service-account*.json`,
  `*firebase-adminsdk*.json` and `sentry.properties` (keep
  `!app/android/app/debug.keystore`).

Its Hosting site, LMS's shape, held by `check-app`: one site in
`firebase.json`; `X-Frame-Options: DENY`, `Content-Security-Policy:
frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and
`Referrer-Policy: strict-origin-when-cross-origin` on `!/__/**` and on no other
source (Firebase's `/__/` pages are framed by sign-in); `/_expo/static/**`
and `/assets/**` cached `public, max-age=31536000, immutable`; the
single-page rewrite to `/index.html` from `!/_expo/**` alone, so a missing
chunk is a 404; `predeploy` `npm run web:export -w @sabeel/app` alone, so a
local hosting deploy exports again through `build-web` rather than uploading
whatever an e2e run left in `app/dist-web`; and a `default` alias in
`.firebaserc`.

## Sentry

Every app reports crashes the same way, and every release build refuses to
run without what makes a crash readable. Pull-request builds need none of it.

| What | Where |
|---|---|
| The DSNs | `app/.env.local` (`APP_ENV_LOCAL` in CI): `EXPO_PUBLIC_SENTRY_DSN_NATIVE` for Android and iOS, `EXPO_PUBLIC_SENTRY_DSN_WEB` for the web, read by the app's code under those names only |
| The org and projects | `ci-tools.json`'s `sentry`: public slugs, never in the secrets |
| The auth token | `SENTRY_AUTH_TOKEN` in `app/.env.sentry-build-plugin`, the build machine's gitignored file (`BUILD_ENV` in CI, with the App Store Connect key ids and the Apple team) |

- **Android**: `build.gradle` applies `sentry.gradle` exactly when
  `app/.env.sentry-build-plugin` exists, below Expo's `def projectRoot`,
  which the gate reads:

  ```groovy
  if (file("$projectRoot/.env.sentry-build-plugin").exists()) {
      apply from: new File(["node", "--print", "require.resolve('@sentry/react-native/package.json')"].execute(null, rootDir).text.trim(), "../sentry.gradle")
  }
  ```

  `build-aab` runs Gradle with `SENTRY_ORG` and
  `SENTRY_PROJECT` from `ci-tools.json`; `sentry.gradle` uploads the bundle's
  source map with the file's token. `ci-platform prepare-android` writes the
  file from `BUILD_ENV`.
- **iOS**: `build-ios` exports the same org and native project, and the
  token from the file (`ci-platform prepare-ios` in CI); Xcode's Sentry phase
  uploads the dSYMs and the source map.
- **Web**: `ci-platform web` exports with `build-web --source-maps`, which
  requires every script Metro wrote to carry its debug id into the Sentry SDK
  (run locally, it shows the same), and puts the maps beside the site in the
  artifact, never in it. Deploy Web's `sourcemaps`
  job, in `release-build` after the owner check, verifies them against the
  build record and uploads them to `sentry.projects.web` with `sentry-cli`
  2.58.6 (checksum-pinned, no npm install); the site is published only once
  they are in.
- `app/metro.config.js` builds on `getSentryExpoConfig` from
  `@sentry/react-native/metro`, so every bundle carries the debug id its map
  is matched by. `check-app` holds the app to this, the gate and the DSN
  names.

## Push from the app's own code

`check-push` and `send-test-push` build and send through the app's own
functions code, run from source, so a probe or a test push is what a
notification sends. An app provides:

- `functions/src/fcm.ts`: `fcmMessage(message)`, the FCM message less its
  token, and `DEAD_TOKEN_CODES`, the FCM error codes the functions prune on;
- `functions/src/apns.ts`: `sendToApns(sends, credentials)`, each send a
  `{ token, apnsEnvironment, message }`, answering
  `{ delivered, dead, failed }`;
- `functions/src/testPush.ts`: `testMessage(title, body, fields)`, the app's
  message opening what the `key=value` fields name (`{}`: the app), or `null`
  for a destination the app does not open;
- `firebase-admin` installed for `functions/`, one project in `.firebaserc`,
  and `APNS_KEY_ID` and `APPLE_TEAM_ID` in `functions/.env.<project>`.

The three modules import nothing relative except types, so Node runs them as
they are. Apple's key is Secret Manager's `APNS_KEY` for `check-push` and
`~/.apns/AuthKey_<APNS_KEY_ID>.p8` for `send-test-push`, or for either the file
`APNS_KEY_FILE` names; it is never printed. FCM authenticates as Application
Default Credentials, or as `CHECK_ACCESS_TOKEN` when set.

## Native builds in CI

A debug build loads its JavaScript from Metro, so its binary depends only on
the app's native inputs: `app.json`, `app/android/`, config plugins,
autolinking, the native code of every linked package and, for iOS,
`app/Podfile.lock`. `native-fingerprint` hashes them per platform with
`@expo/fingerprint`, from the app's own install.

- **Native** keeps each platform's debug build in the Actions cache under
  its key. A commit whose key is kept, on main or earlier in the same pull
  request, runs the flows on that build; a new key builds (`native-build`)
  and keeps the build before the flows run. The version is no native input
  (`ExpoConfigVersions`), so a release reuses the builds its code ran on.
- **Pre-merge Builds** records the key of each release build that compiled,
  on main and in the pull request. A platform whose key is recorded skips its
  native compile, and the gate accepts that skip only on the fingerprint
  job's word; the `javascript` job compiles both phones' JavaScript through
  Hermes on every run, the half of a release build every commit can change.

**The Mac jobs** (Native's iPhone job, Pre-merge Builds' iOS compile and the
iOS workflow) run on GitHub's `xcode-27` image (macOS 27, Xcode 27.1 by
default), so every iPhone build links against the iOS 27 SDK, which App Store
Connect requires of uploads from April 2027. The flows run on its iPhone 18
Pro unless a run names another model; its newest iPhone is the iPhone Duo,
whose wide screen the flows were not written for. Its 6.9-inch phone, for
store screenshots, is the iPhone 18 Pro Max.

**Checking the path to TestFlight without a release.** `gh workflow run
ios.yml -f check=true` builds and signs the App Store build of main as the
next patch version (`sabeel-ci next-patch`, committed on the runner only),
and App Store Connect validates it with the flags the upload uses. Nothing is
uploaded, no symbols go to Sentry, and Apple keeps nothing, so the version
and build number stay free for the release. Run it after a change to Xcode,
signing or the upload step, before the next release depends on them.

**Where the phones run.** Android's flows gate every pull request. The
iPhone's gate a release: they run on every main push, and `release --ship`
refuses a commit whose iPhone flows did not pass there. A pull request runs
them as well when its iOS key is not kept (a native dependency moved), or
when it carries the `ios` label, which starts them when added; the `native`
check then requires them. A release tag runs nothing, since its commit ran
on main, and the iOS workflow builds only by hand. Every setup step and each
platform's flows have a time limit of their own, so a hung step fails in
minutes, not at the job's limit.

**Trying a fix to a flow.** A failed flow runs once more by itself before
the run fails (`native-e2e`), so a tap that lost a race costs one flow's
time, not a whole run. To try a change to a flow on one platform:

```sh
gh workflow run native.yml --ref <branch> -f platform=ios -f flows=maestro/<flow>.yaml
```

The iOS job starts the simulator's boot first (`ios-boot`), and
`native-e2e` waits for the Mac's one-minute load average to fall under 60
before it starts the emulators: a simulator that has just booted keeps a
3-core CI Mac busy for about eleven minutes, and the seed, Maestro's driver
and the emulated functions all missed their timeouts inside it.

A change to how `native-build` or `ci-premerge`'s compile builds raises
`RECIPES` in `scripts/native-fingerprint.mjs`, which retires every kept key.

**Store screenshots.** Native, started by hand, runs the flows its inputs
name on the build kept for the branch, with a seed of the app's choosing, on
the iPhone model named and under a clean status bar:

```sh
gh workflow run native.yml --ref <branch> -f flows=maestro/store \
  -f seed=scripts/seed-guide.mjs -f ios-simulator="iPhone 18 Pro Max" \
  -f clean-status-bar=true
```

The screenshots are in the run's `native-ios-<sha>` and `native-<sha>`
artifacts. Maestro runs only the flows directly in the directory it is
given, so a `maestro/store/` of an app's own never runs with its tests.

**The iPhone debug app, to download.** Native's iOS job uploads the debug
build its flows run on, kept or new, as the `native-ios-app-<sha>` artifact
(seven days): `<App>.app` for the arm64 simulator. It loads its JavaScript
from Metro, so it runs wherever a simulator can reach Metro and the
emulators; "An iPhone on Linux" below runs it on this machine.

Every iOS build's pod install fetches React Native's prebuilt binaries, the
debug and release tarballs of React Native core, its dependencies and Hermes
(about 200 MB), from Maven Central, whose downloads to GitHub's runners can
stall for hours. pod install keeps them in React Native's shared download
folder, `~/Library/Caches/ReactNative`, and takes a file from there after
checking it against Maven's SHA-1. Native's and Pre-merge Builds' iOS jobs
keep that folder in the Actions cache under
`react-native-ios-<React Native version>`, and only after a build that
fetched them succeeded, so a kept set is whole. iOS's release build reads it
and never writes it. Android builds still fetch React Native's library from
Maven Central: Gradle keeps it only in its whole dependency cache.

## This machine

The apps' sessions share one Linux workstation, and the person at its desk
shares it with them. Under load its memory and its CPU run out together:
swapping costs CPU, and a busy CPU makes swapping slower.

`npx sabeel-ci machine` (`--json` for a script) shows what runs, in every
user's session, how much memory each holds, and what may start now.

| | |
|---|---|
| Memory | 15 GiB of RAM and about 25 GB of swap. zswap compresses pages in RAM (zstd, up to a quarter of it) before any reach the disk; `vm.swappiness=150`, `vm.page-cluster=0` |
| The desktop | Each logged-in user's session keeps 1 GB from reclaim (`MemoryLow`), so the desktop stays usable while builds and phones swap |
| earlyoom | `-m 3 -s 100`: below 3% available memory (about 470 MB) it stops one process, preferring `qemu-system-x86` (an Android emulator), `java` (Gradle, the Firestore emulator), `node` (Metro, the Firebase CLI), `clang++`, `cc1plus`, `ld`, `gradle` |
| Gradle | `~/.gradle/gradle.properties` stops an idle daemon after 15 minutes (`org.gradle.daemon.idletimeout`); one holds about 3.7 GB after a build. `./gradlew --stop` frees it at once, every checkout's |

What holds the most, measured here:

| Process | Memory |
|---|---|
| The films' narration model (`films tts`) | about 11 GB at its peak |
| An iPhone simulator | 6.5 GB at rest, 8.1 GB at most |
| An Android emulator | about 5 GB |
| The films' speech check (`films asr`) | about 4 GB at its peak |
| A Gradle daemon after a build | about 3.7 GB |

**The rules**, which the commands hold:

- **One phone at a time**: one Android emulator or one iPhone simulator,
  across every app's sessions. `emulator headless` and `window` refuse
  beside any Android emulator, an iPhone simulator or the narration;
  `iphone-linux start` refuses beside an Android emulator, another iPhone
  (any user's) or the narration.
  What runs may be another session's: use it, or ask before stopping it.
- **The narration runs alone.** `films tts` and `films asr` refuse beside a
  phone, Firebase emulators or each other.
- **A build beside a phone only when needed.** A Gradle build took about
  750 CPU-seconds in its first four minutes; beside a phone the CPU sat
  near 90% and every task waited for it half the time. `iphone-linux app`
  installs the Native workflow's build, and `native-build` reuses a build
  of the same native inputs (below), so most work needs none.
- **One app's native work at a time.** A debug build loads its JavaScript
  from Metro on this machine's port 8081, which cannot move ("Emulator
  ports" below), and one Metro serves one checkout. Several phones can load
  from it, all running the same app. Web work across apps runs at once.
- **A killed process is earlyoom's first.** A suite that dies with SIGKILL
  or `Killed`, or turns slow step by step, is short of memory before it is
  broken: `journalctl -u earlyoom --since -1h`, then `free -h` and `ps -eo
  pid,rss,comm --sort=-rss | head`. The process that took the memory may be
  a sibling repository's.

`--user-override` lets each command run beside the others. Pass it only
when the user has asked, in the conversation, for those things to run
together: the machine then swaps and every phone on it slows. It held an
iPhone, two Android emulators, Gradle builds and Chrome together for twelve
minutes without a kill. A second copy of the same AVD boots only when every
copy is `--read-only` (the emulator refuses otherwise), and a read-only copy
forgets what was installed or signed in on it when it stops:

```sh
npx sabeel-ci emulator headless --read-only
npx sabeel-ci emulator headless --user-override --read-only
```

Every refusal reads one rule table, `may_start_beside` in
`scripts/lib/heavy.sh`; `sabeel-ci machine` reads it too. A start takes a
lock (`/tmp/sabeel-ci-start.lock`, every user's) before it looks and keeps
it until its phone or model shows, so two starts in the same second cannot
both find the machine free. Detection matches the program run, never a
pattern over whole command lines, which would match earlyoom's arguments,
and counts a phone from x86Sim's systemd slice, whoever's session it runs
in.

## An iPhone on Linux

The debug app runs on an iPhone simulator on a Linux machine, built by
Native or built here,
against Metro and the app's emulators there, through
[x86Sim](https://github.com/x86sim) (Apple's iOS runtime on x86-64,
translated, on the CPU). It is for seeing and driving a change on an iPhone
while it is written, and for running the app's Maestro flows on one before a
push (`iphone-linux flows`); the flows Native runs on main, on Apple's own
simulator, stay the release gate. `iphone-linux` holds this machine's rules and the steps that
failed quietly; everything else is x86sim's own commands.

| Command | What it does |
|---|---|
| `iphone-linux doctor [--user-override]` | x86sim, the phone, the inotify limit, nothing beside it (a warning instead with `--user-override`), memory, x86sim's host limits and its own `check`; exits 1 on a blocker |
| `iphone-linux start [--user-override]` | Boots the phone unless it runs, and waits for its home screen; never beside an Android emulator, another iPhone or the films' narration without `--user-override` |
| `iphone-linux stop` | Stops the phone |
| `iphone-linux app [--sha <commit>] [--dir <dir>]` | Downloads `native-ios-app-<commit>` (HEAD unless given) and installs it on the running phone |
| `iphone-linux build [--fresh]` | Builds the debug app on this machine (`native-build ios`, below) and installs it on the running phone; a build of the same native inputs is reused unless `--fresh` |
| `iphone-linux flows [options] [flow]` | The app's Maestro flows on the phone, booted if it is off: `native-e2e --ios` with its options ("The flows here" below) |
| `iphone-linux as-new` | The installed app back as first installed: signed out, nothing kept. For after a re-seed, which empties the Auth emulator: an app still signed in as an account that is gone waits on a spinner |
| `iphone-linux sound [<seconds>]` | Whether the phone plays anything a person would hear, and how loud, from x86Sim's tap on its speaker; exits 1 on silence. Nothing comes out of this machine's speakers |
| `iphone-linux tap <text> [--then <text>]` | Taps the first element matching the text; refuses a disabled one, saying what is there; with `--then`, waits for what the tap should show and taps once more if it does not |
| `iphone-linux dismiss-toasts` | Closes React Native's LogBox toasts, which cover the tab bar and the bottom buttons |
| `iphone-linux open <url> --ready <text>` | Opens a URL or deep link once the text is on screen: one sent while the JavaScript loads is dropped without a word |

The phone is `sabeel` (`SABEEL_IPHONE` names another), one for every app, as
`tb_emu` is. `start` has it draw at 2x with Reduce Motion on, the same layout
as an iPhone's 3x; `SABEEL_IPHONE_FIDELITY=high` boots it at 3x with every
animation, for a screenshot to show or an animation to judge.

**The flows here.** `iphone-linux flows` runs `maestro/*.yaml`, unchanged,
with Maestro's own iPhone driver, which is a UI test x86Sim can run. Maestro
reaches a simulator through a few Mac commands (`xcrun simctl`, `xcodebuild
test-without-building`, `applesimutils`, `plutil`); `scripts/lib/x86sim/` has
a stand-in for each it calls, first on PATH for that run alone. LMS's two
flows took 10 to 13 min here, 12 to 16 with the phone's boot, the emulators,
the seed and Metro, against 43 for the Mac job; a scroll takes about twice as long as there,
so a step's timeout needs that room. What the stand-ins do beyond passing a
command on:

- The phone's process numbers are left out of `launchctl list`: they are not
  this machine's, and Maestro ends its driver with `kill <number>`.
- A running app's permissions are left alone: x86Sim ends the app when one
  changes, so `launchApp` with `stopApp: false` restarted it.
- Stopping the driver stops it on the phone too, where it would go on
  answering the next run.

A new Maestro version may call another command: a stand-in refuses one it
does not know, by name, and Maestro's log for the flow says so.

**The machine.** x86-64 Linux, 8 or more cores, 16 GB, about 45 GB of disk
(x86Sim's data 31 GB, Apple's iOS runtime 8 GB, caches), and sudo once for
its setup. Then:

- **`x86sim` on PATH**: link its AppImage as `~/.local/bin/x86sim`
  (`ln -sfn <the AppImage> ~/.local/bin/x86sim`). It runs from any directory.
- **The phone**: `x86sim device create --model "iPhone 17 Pro" sabeel`.
  `doctor` says so when it is missing.
- **Raise `fs.inotify.max_user_instances` to 1024.** The phone's processes
  hold about forty, so at the default 128 the Firebase emulators, a web
  server and Metro die with `EMFILE` while it runs, and each of them reports
  its own file, not the limit. `doctor` checks it and prints the line.
- **x86Sim's own limits** (`x86sim limits`) refuse a boot below 3 GB free
  memory, and `x86sim limits check sabeel` says why. While disk swap is on,
  x86Sim gives the phone no swap at all (`X86SIM_DEVICE_SWAP=auto`): its
  memory stays in RAM, and the rest of the machine swaps for it.
- The graphics driver is irrelevant. The phone draws through `mtlvk` on
  lavapipe, Mesa's CPU Vulkan: `libvulkan_lvp.so` is the only Vulkan library
  its process maps (checked in `/proc/<pid>/maps`), and every measurement here
  was taken with the NVIDIA driver broken by a library and kernel module
  version mismatch (`nvidia-smi` failing). Whether `mtlvk` could use a
  working GPU is untested (`x86sim gpu list`).

**Building the app here.** `iphone-linux build` (or `native-build ios
<dir>`) makes the same debug app as the Native workflow's iOS job, without a
Mac and without waiting for one: `pods` installs the pods
`app/Podfile.lock` pins through x86Sim's CocoaPods, then `x86sim dev build`
compiles the CocoaPods workspace for the simulator. Measured on Kanban from
a checkout with no `app/ios`: 6 minutes 7 seconds, pods included, 1236
compile steps, 0.9 GB at most. Only a native change needs one: a debug app
loads its JavaScript from Metro. It needs `x86sim dev setup cocoapods` once,
and on Linux:

- CocoaPods' build-phase scripts say `#!/bin/sh` and use bash; Ubuntu's
  `/bin/sh` is dash. `pods` points them at bash.
- Sentry's Xcode step calls `sentry-cli react-native xcode`, which Linux's
  sentry-cli lacks; the build turns its upload off
  (`SENTRY_DISABLE_AUTO_UPLOAD`), as a debug build has none to make.
- **The SDK.** x86Sim builds against the SDK of the Xcode.xip it was set up
  from (iOS 27.2 here), as the Mac jobs build against the `xcode-27` image's
  ("Native builds in CI"). An app linked against the iOS 27 SDK that has not
  adopted the scene life cycle (`UIApplicationSceneManifest`) is stopped by
  UIKit as it opens, with no message; on Expo SDK 57 expo-build-properties'
  `ios.enableSceneSupport` adopts it. `native-build` reads the linked SDK and
  refuses such an app, saying so.

**What it holds up.** Measured over 38 minutes of heavy use on 10 cores and
15 GB, with the app's emulators, Metro, a web dev server and a Chrome tab
open running: the phone 6.5 GB at rest and 8.1 GB at most, available memory
5.1 GB at its lowest (6.4 GB on average), load 2.1 on average and 8.1 during
a boot or restore. It never boots beside an Android emulator ("This machine"
above).

**Running the app.**

```sh
npx sabeel-ci iphone-linux doctor
npx sabeel-ci iphone-linux start
npx sabeel-ci iphone-linux app                 # the debug app of HEAD
# the app's emulators and its Metro, as its own docs say, then:
x86sim --phone sabeel launch <bundle id>
x86sim --phone sabeel snapshot                 # the screen as text, with @e refs
npx sabeel-ci iphone-linux tap "Open board" --then "Board notes"
x86sim --phone sabeel screenshot shot.png
```

The simulator reaches this machine as `127.0.0.1` and `localhost`, so Metro on
8081 and the emulators work as they are; the app's emulator host for iOS is
`127.0.0.1`. Metro's port 8081 is shared with the other apps: run
`preflight-metro` first, as the app's own scripts do.

**Timings** (one phone, 10 cores, the app's emulators and Metro running):
boot 45 s; relaunch to the first list 11 to 18 s; a board 2.5 s; a card
1.9 s; fast refresh from saving a file to the text changing 1.2 to 1.7 s; a
deep link to a card about 2 s; a push banner tapped to the card 0.5 s from the
background and 14 s from a terminated app; the first share sheet about 30 s;
the out-of-process photo and file pickers about 10 s. Eleven of twelve
round trips (open a board, come back) took 3.2 to 3.4 s; the first, after a
relaunch, took 12.8 s with its first tap lost.

**x86sim's commands worth knowing** (`x86sim --help`; each takes `--phone
sabeel`; `x86sim mcp` serves the same to an agent as MCP tools):

| Command | Notes |
|---|---|
| `snapshot`, `find`, `tap`, `type --into`, `fill`, `scroll-to`, `swipe`, `long-press` | The accessibility tree as text, and acting on an element by its label, `@e` ref or `id:`. Rich-text editor content and the mention popover are not in the tree: read the stored result, or screenshot |
| `wait-for`, `expect` | Wait for an element, or check it (`--enabled`, `--value`, `--count`); `expect` fails saying what is there instead |
| `tap X Y` | Device pixels, not the snapshot's points: three to a point on an iPhone 17 Pro |
| `screenshot <file>`, `compare <baseline.png>` | A PNG; a visual regression check with masks and a diff image |
| `record start <file.mp4>` / `record stop` | MP4 of the screen in the background |
| `push <bundle id> <payload.json>` | A simulated push banner: tapping it opens the card the payload's data names. It tests the app's routing, not APNs delivery: the debug build is unsigned and has no `aps-environment` entitlement, so no device token exists on it |
| `open <url>` | A deep link opens the app on the screen; an `https://` URL opens Safari, which reaches the real internet |
| `env`, `privacy`, `addmedia`, `documents`, `pbcopy`, `location` | Light or dark, text size, language, time zone, status bar and location in one call; permission grants without a prompt; Photos and Files content; the clipboard |
| `saved save\|restore`, `erase` | The phone's whole state under a name (the phone off), and back; or back to new |
| `logs <bundle id>`, `capture` | The app's log and its last crash report, symbolicated; a folder with the screen, video, snapshot, logs and state for a failed run |
| `serve` | The phone in a browser tab with input back |

**Where it differs from a phone, so a result is not misread.**

- No camera. An app that presents the camera without checking availability
  aborts on the simulator, as it does on Apple's.
- `snapshot` shows no id for a `Text` with a `testID`, though Maestro finds it
  by that id: match it by its words, and do not change a flow for it.
- x86Sim mounts under `/tmp` alone (Ubuntu's AppArmor), so with another
  `TMPDIR` every `x86sim` command ends in `fusermount: mount failed:
  Permission denied`. The commands here set it; one typed by hand needs it
  unset.
- Ubuntu's `/tmp` is memory, and one user may fill 80% of it, which `df` does
  not show. A suite that meets the limit fails with `UNKNOWN: unknown error,
  write`; `doctor` warns below 1 GB.
- Use `type --into <field>`: plain `type` writes wherever the focus is.
- The Metro log has the JavaScript side of a crash; `x86sim logs <bundle
  id>` the native side.
- Right after a restore SpringBoard and Spotlight ran at 70 to 90 percent of
  a core each; take timings once that has passed.
- Editing a module that runs `initializeAuth` (the app's `firebase.ts`, or
  anything it imports, such as its env module) while the app runs re-runs it
  and shows an `auth/already-initialized` red box. It is a development-only
  artifact of fast refresh; relaunch.
- A first tap right after a relaunch, a toast or a transition is sometimes
  lost (one in twelve). `tap ... --then` covers it.
- The share sheet and the photo and file pickers are other processes and take
  seconds to draw: wait for their text, never a fixed sleep.
- Reminders, Messages and other apps that need an Apple Account do not work
  past their first screen. Safari and Files do.

**Network conditions.** The phone shares this machine's network, so `tc`
would slow everything and needs root. `x86sim net mock` answers an app's
URLSession requests with a status, a body, latency or a failure; it is
untested against the apps' Firebase traffic. What works, from the app's
side:

- Pause the emulator the app talks to by pid (`kill -STOP`, and `-CONT` to
  resume; the pid from `listeners`, never a pattern). A
  write shows at once on screen, as offline, and the server has it three
  seconds after the resume. Nothing on screen says the server is away.
- A TCP proxy between the app and an emulator port gives latency, a
  bandwidth cap and a hard cut with connection resets; it needs the app's
  emulator port pointed at the proxy for the run, which is an edit to the
  app. Through one, 400 ms and 500 kbps took a cold start from 11.5 s to
  13.5 s and a board from 2.5 s to 5.5 s; a cut of 74 s with a board open
  kept a new card on screen and stored it 10 s after the cut ended.

## Documentation-only pull requests

A pull request whose files are all Markdown, reStructuredText or under
`docs/` skips the jobs a document cannot affect: CI's integration and
browser jobs, both Native platforms and every Pre-merge build. Each of the
three workflows starts with a `changes` job that runs `docs-only` on the
pull request's merge commit, and the check main's ruleset requires
(`build-test`, `native`, `premerge-builds`) accepts those jobs skipped only
when that job passed and found documentation alone. CI's quality job runs
on every pull request, as its lint reads every Markdown file and unit tests
read the user manual. A path filter on the workflow would not do: a
required check its workflow never ran stays pending, and the pull request
cannot merge.

A release's own pull request (`release X.Y.Z` opens it) changes
documentation and `app/app.json`'s version and iOS build number alone:
`docs-only` reports it as `release-only`, and Native skips both platforms
on it as on documentation, since the flows ran on the code it releases and
`release --ship` waits for the iPhone flows of the merged commit.

Main's pushes run every job.

## Builds

Every app builds the same way, so CI runs these commands rather than looking
for an app's own scripts. Each app's `package.json` runs them too:

| Script | Runs |
|---|---|
| `prepare` | `npm run build -w @sabeel/shared && sabeel-ci build-info`, so `app/src/build-info.ts` exists to compile against |
| `web:export` (in `app/`) | `sabeel-ci build-web`, for pre-merge builds and Hosting's predeploy |
| `build:aab` | `sabeel-ci build-aab` |
| `start` (in `app/`) | `sabeel-ci build-info && sabeel-ci preflight-metro && expo start` |
| `android` (in `app/`) | `sabeel-ci build-info && sabeel-ci preflight-metro && sabeel-ci run-android` |

Every web export is tree-shaken (Expo's `EXPO_UNSTABLE_TREE_SHAKING`, with
its graph optimisation): without it Metro bundles every module an import
reaches, used or not, all of Sentry's replay and feedback code among it. An
app's browser suites must therefore run on `build-web --emulators`, the same
tree-shaken build pointed at the emulators, never only on a dev server, which
does not tree-shake: a module wrongly shaken out would otherwise first fail on
the live site.

`ci-platform android` and `ci-platform web` call `build-aab` and `build-web`,
then refuse a bundle or export that does not carry HEAD's commit or marks it
`+`. The deploy log is `docs/PHASE_STATUS.md`, with one entry per release
headed `### <date> — <summary> — v<version>`, written with the version bump.

## Icons

An app that draws Material Icons ships a font holding only the glyphs it
names, not the stock `@expo/vector-icons` set. That font is 2,234 glyphs
(156 KB over the wire), and the web fetches it only once the first icon
mounts, after the bundle. `@expo/vector-icons` gives it 12 s, and on a slow
connection every icon on screen stayed blank.

The app keeps three files in `app/src/icons/`: `names.json`, written by
hand, and `glyphmap.json` and `icons.ttf`, written from it by `sabeel-ci
icons` and committed. Its `Icon` comes from
`createIconSet(glyphMap, <family>, font)`, and its icon-name type is the
glyph map's keys, so a name missing from the list fails the type check.
Its unit tests call `iconProblems()` from `lib/icons.mjs`, which fails when
the list is unsorted or repeats a name, when either written file differs from
what the list makes today, or when the font does not draw a glyph the map
names (read from the font's own `cmap` and `loca`). Its lint refuses the
stock sets.

## Help films

An app with narrated help films (More → Help) names its films module, and
where they are published, in `ci-tools.json`'s `films`. The narration (`films lines`,
`tts`, `asr`) needs only the module's `films`; recording and publishing need
the rest. The module's default export holds what differs between the apps;
`lib/films/record.mjs` holds what does not:

| Export | What it is |
|---|---|
| `catalogue`, `variants`, `fileName(id, variant, kind)` | The films the Help screen lists (from the app's shared package), the cuts (`phone`, `computer`) and each file's name |
| `variantsFor?(id)` | The cuts one film has, when a film exists in fewer than the module's `variants` (a website-only film's computer cut, say); recording and publishing ask for only those |
| `films` | One script per catalogued film: `{ id, as, start?, open?, permission?, before?, steps: [{ say, do, cut? }] }`. `as` signs in off camera; `start` is a path, or a function of the world; `open(t)` moves from there to where the narration starts, filmed and cut; `permission` is what `Notification.permission` reads; each step's `do(t)` acts while its line is said |
| `stack()` | Brings up the emulators and the web build to film against; returns `{ web, stop }` |
| `world()` | A fresh guide world for one film: made-up people and work, never anyone's real data |
| `signIn(context, as, web)` | Signs in off camera, in the film's browser context |
| `ready(page, film)` | A locator for the screen the film starts on |
| `helpers?(page, variant, world, base)`, `hide?`, `buildStamp?` | The app's own locators and actions for `do(t)`, built on the shared ones (`base`: `btn`, `text`, `id`, `tap`, `type`, `highlight`, `scroll`, `select`, `drag`, `longPress`, `chooseFile`, …), any of which it may replace; selectors hidden in the film (a dev-only sign-in row); a pattern for the build stamp, hidden |
| `permission?` | What `Notification.permission` reads in a film that names none: `denied` unless given, which keeps the push nudge out |
| `extras?` | File names made another way (a hand-made film) that `films publish` sends with the whole set, from the same directory |

`checkFilms` refuses a module whose films and catalogue disagree, whose
`variantsFor` names a cut the module does not have, or whose step has nothing
to say or do, or is kept to a cut its film does not have. The commands run in
order:

1. `sabeel-ci films tts --wav <dir> [--only film,film]`: one WAV per line, with Qwen3-TTS
   (CustomVoice, the built-in `aiden` voice, a warm conversational
   instruction) on this machine's CPU, about six seconds per second of
   speech. A line whose WAV was rendered from the same words is skipped, so
   a run resumes. The model peaks near 11 GB, so it runs alone ("This
   machine" below).
2. `sabeel-ci films asr --wav <dir>`: faster-whisper transcribes each WAV
   and flags a line whose words drift from the script (above 0.15 word error
   rate); delete its WAV and render again. It peaks near 4 GB and runs
   alone too.
3. `sabeel-ci films record --wav <dir> --out <dir>`: each film in a fresh
   world, on a 390×844 phone filmed at twice its pixels and a 1440×900
   computer. A touch is drawn as a ripple and the computer's pointer as a
   dot; the browser's confirmations are drawn into the page; each step lasts
   as long as its line. The narration is laid over the film, loudness
   normalised, as small H.264 + AAC MP4 with WebVTT captions. A step that
   fails leaves `.failed-<film>-<cut>.png` beside the films. The recorder
   refuses a WAV rendered from other words than its step's.
4. `sabeel-ci films publish --from <dir>`: both cuts of each film and
   their captions, to `films.publish`. Every file asked for must be there,
   or nothing is sent.
   - `firebase`: the whole set in one Hosting deploy to that site (a deploy
     replaces the site), served to any origin for the web's caption track,
     then each file fetched back and its size compared.
   - `r2`: one object a file under `prefix`, through wrangler signed in to
     the bucket's Cloudflare account (`npx wrangler login`). The bucket is as
     private as it is set up to be; the app serves its own links.
     `--only film,film` sends just those films. A bucket has no deploy that
     takes the set at once: a failed upload stops the run, and the files
     before it are already replaced.

The Python tools (`lib/films/tts.py`, `asr_check.py`) run with `uv run
--script`, their dependencies pinned inline (PEP 723).

## Cloud Functions in production

Google updates a deployed function's runtime underneath it: automatic
base-image updates move every revision onto each new runtime release, with no
deploy and no revision of ours. A release that does not start leaves every
function unable to start a new instance, and every call answers Google's HTML
"500 Server Error", until Google fixes it. Nothing about a deploy shows that,
so the Health workflow calls every callable with no arguments, as any client
can, with no credentials ("Production every 6 hours" below). Each must answer
for itself, with a result or one of its own JSON errors.

The code that serves each request is the Functions Framework, and each app's
`functions/package.json` names it (`check-app` holds this), so Cloud Build
installs it from `functions/package-lock.json` like any other dependency and
Dependabot sees it and everything under it. A function that does not name it
gets one from Google's buildpack instead, at whatever version the buildpack's
own lock pins, which neither the app's lock nor Dependabot covers. The apps
take the 3.x line the buildpack itself installs for Node 22; a new major is a
deliberate change, which each app's Dependabot ignores.

### A new function answers 403

The institute's Google organization restricts who may be granted access to
its projects (domain-restricted sharing, `iam.allowedPolicyMemberDomains`), and
that includes `allUsers`, the public invoker every callable, blocking function
(`beforeSignIn` and the like) and public HTTP function needs. Every Sabeel
project sits in that organization. A deploy grants it only as it creates a function, so the organization
refuses it there, the deploy reports `Unable to set the invoker` (blaming
`roles/functions.admin`; `firebase-debug.log` has the real reason, "do not
belong to a permitted customer"), and every call bounces at Cloud Run with an
HTML 403 before the code runs. Deploying as Owner, or recreating the function,
meets the same refusal, and a later deploy never retries it.

`ci-functions plan` names each such function before the deploy, prints the
commands below for it, and puts them in the run's summary; `verify` then fails
on its 403 until it is bound. Someone who holds `roles/orgpolicy.policyAdmin`
runs them right after the deploy, before any client that calls the function
ships. The binding is refused for about a minute after the policy is lifted;
retry it. The first command must show only an etag (the project inherits the
policy and has none of its own), or deleting the override at the end would not
restore what was there:

```sh
gcloud resource-manager org-policies describe iam.allowedPolicyMemberDomains --project=<project>
printf 'constraint: constraints/iam.allowedPolicyMemberDomains\nlistPolicy:\n  allValues: ALLOW\n' > allow.yaml
gcloud resource-manager org-policies set-policy allow.yaml --project=<project>
gcloud run services add-iam-policy-binding <function, lowercased> --member=allUsers \
  --role=roles/run.invoker --region=<region> --project=<project>
gcloud resource-manager org-policies delete iam.allowedPolicyMemberDomains --project=<project>
```

`gcloud org-policies` would need the Org Policy API enabled on the project;
`gcloud resource-manager org-policies` does not.

## Production every 6 hours

The Health workflow (`health.yml`) runs at 00:37, 06:37, 12:37 and 18:37 UTC,
and by hand. It makes two checks, each whatever the other finds:

- every callable answers for itself (`ci-functions health`);
- the live web app is, byte for byte, the Web workflow's build of the commit
  its scripts are stamped with, so a site published from anywhere but CI's
  build, or missing a file, is found (`ci-hosting-smoke --live`; the Web
  workflow keeps its builds 90 days for it).

A failure opens one issue labelled `health`, or comments on the open one, and
fails the run; a run that passes closes it. GitHub emails a failed scheduled
run to whoever last changed its schedule: the owner, whose account commits the
rendered workflows. An outage that starts between runs can go unnoticed for up
to 6 hours; each call to a callable is a cold start, so a shorter interval
costs more function time.

It signs in to nothing. The push credentials are not part of it: asking FCM and
Apple needs production's sender identity and Apple's key in a scheduled job,
which no environment grants, so `sabeel-ci check-push` asks them by hand.

## Emulator ports

Each app owns a block of 100 ports from `emulators.base` in its
`ci-tools.json` (Time Tracker 61000, Kanban 61200, LMS 61300; 61100 is the
legacy recording app's), and every service sits at the same offset in every
block. `lib/ports.mjs` computes them: `sabeel-ci ports <name>` in shell,
`ports(config(root))` in Node. `check-app` holds `firebase.json` and
`app/src/env.ts`, which cannot read them, in step.

| Offset | Name | Offset | Name |
|---|---|---|---|
| +0 | `firestore` | +7 | `storage` |
| +1 | `firestoreWebsocket` | +8 | `tasks` (Cloud Tasks) |
| +2 | `auth` | +9 | `eventarc` |
| +3 | `functions` | +10 | `web`: the Expo web dev server |
| +4 | `ui` (the Emulator UI) | +11 | `sweep`: a second one, for the screens sweep |
| +5 | `hub` | +12 | `proxy`: a throttling proxy for a device pass |
| +6 | `logging` | +20 to +99 | `emulators.extras`: the app's own, by name |

```json
"emulators": {
  "base": 61300,
  "extras": { "master": 20, "s3": 27 },
  "functionsWrapper": ["node", "scripts/with-media-store.mjs"]
}
```

The emulators' demo project is `demo-sabeel-<name>` (`emulatorProject(config(root))`
from `lib/ports.mjs`, `sabeel-ci ports --project` in shell); `check-app` holds
`EMULATOR_PROJECT_ID` in `packages/shared/src/constants.ts` and the functions'
`functions/.env.demo-sabeel-<name>` to it. `functionsWrapper` is a command
every run with the Functions emulator goes through, taking the run as its
arguments: LMS starts its media store around it.

## Shell helpers for an app's scripts

`scripts/lib/procs.sh` holds the process helpers ci-tools' scripts and the
apps' share, so "who holds this port" and "what did I start" have one answer
each, on Linux and macOS. An app's script sources it from the installed
package:

```sh
# shellcheck source=/dev/null
. node_modules/@sabeel-institute/ci-tools/scripts/lib/procs.sh
```

| Function | What it does |
|---|---|
| `port_pids <port>`, `cwd_of <pid>` | Who listens on a port; a process's working directory |
| `pid_tree <pid>`, `group_pids <pgid>`, `running <pid>`, `terminate <pid…>` | A process and its descendants; a group's members; alive and not a zombie; TERM, then KILL after 10 s |
| `dev_launch <pids file> <log> <command…>` | A dev script's long-lived job (the emulators, a dev server, Metro) in a process group of its own, recorded in the pids file, outliving the script |
| `dev_stop <pids file> <checkout> [port…]` | Stops exactly the recorded groups and their descendants (never by port or by name: Metro's port is shared), then fails, naming the holder, when one of the ports is still held |
| `dev_wait_url <url> <label> [s]`, `dev_wait_auth_trigger <log>` | Until a server answers; until the Functions emulator has loaded an auth trigger, before a seed signs anyone in |

Nothing in it matches a process by name: a pattern matches other checkouts,
sibling projects and the shell running it.

## Releasing an app

Every app releases the same way. The version is written once, in
`app/app.json`; Android's versionCode and the iOS build number are both
`major * 1000000 + minor * 1000 + patch` (`lib/version.mjs`).

```mermaid
flowchart LR
  A["sabeel-ci release X.Y.Z<br/>--notes entry.md"] -- "release/vX.Y.Z" --> P[pull request]
  P -- "the owner merges" --> M[main]
  M --> C["Android workflow<br/>(signed bundle, five cold starts)"]
  M --> N["Native workflow<br/>(the iPhone flows)"]
  M --> S["sabeel-ci release --ship"]
  N -- "passed" --> S
  C -- "its bundle" --> S
  S -- "Publish Android" --> Y[Play internal testing]
  Y -- "the APK Play signs" --> S
  S --> G["GitHub release vX.Y.Z<br/>(the tag, Play's APK, manual)"]
  S -. "then Deploy Web, and the iOS workflow on the tag" .-> W[web and TestFlight]
```

The entry is the version's deploy-log entry in `docs/PHASE_STATUS.md`, heading
first (`### <YYYY-MM-DD> — <summary> — vX.Y.Z`); it titles and describes the
pull request and the GitHub release. Play gets the bundle CI built from the
merged commit, never one built on a laptop: the Android workflow signs it in
the `release-build` environment and cold-starts it five times on an emulator,
and Publish Android checks its provenance, checksum, signature and version
before uploading it. The APK on the GitHub release is the universal one Play
generated from that bundle, signed exactly as Play installs it, so a sideloaded
install and Play's update each other, and no signing key is needed on the
owner's machine. The GitHub release comes last, made as a draft and then
published, which creates the tag: the APK exists only once Play has the bundle,
so a tagged release always holds its notes, its APK and its manual and names a
version testers have. A failure before that leaves no tag, and shipping again
resumes. `--ship` prints the two workflow runs that put the same commit on the
web and on iPhones.

The web goes out through Deploy Web only: it publishes a build of main whose
source maps it has uploaded to Sentry first. A local `firebase deploy --only
hosting` builds through the predeploy but uploads no source maps, so the
crashes of what it ships reach Sentry unreadable.

## Changing ci-tools

A change here lands through a pull request merged by the owner, like the apps.
An app picks it up by moving its pin
(`npm install --save-dev github:Sabeel-Institute/ci-tools#<new commit>`),
re-rendering (`npx sabeel-ci workflows`) and passing its own CI. CI refuses a
pin that is not on this repository's `main`.

`CHANGELOG.rst` records what each change means for the apps.
