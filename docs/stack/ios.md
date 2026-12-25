# iPhone builds and the simulator

## An iOS debug app loads its JS from whichever Metro holds its compiled-in port
On a machine several React Native projects share, 8081 belongs to whoever
started first. A debug build compiles its packager port in (`RCT_METRO_PORT`,
8081 by default, and React Native's precompiled core may not see a build
setting at all), so your app on the simulator asks 8081 and gets THE OTHER
PROJECT'S bundle: its screens, or a red box naming its modules.

Run your Metro on a free port and pin the app to it with the user default the
debug app reads before its compiled-in value:

```bash
xcrun simctl spawn <udid> defaults write <bundle-id> RCT_jsLocation -string 127.0.0.1:<port>
xcrun simctl terminate <udid> <bundle-id>; xcrun simctl launch <udid> <bundle-id>
```

It persists in the app's container until the app is deleted. Then confirm the
connection the cheap way: the app's console lines appear in YOUR Metro's log.

## `pod install`: a Swift pod "cannot yet be integrated as a static library"

```
[!] The following Swift pods cannot yet be integrated as static libraries:
The Swift pod `AppCheckCore` depends upon `GoogleUtilities` and
`RecaptchaInterop`, which do not define modules.
```

Expo's autolinker already fixes this class of error for you — but only **one
level deep**. `autolinking_manager.rb` calls `use_modular_headers_for_dependencies`
on the direct dependencies of each Expo module's podspec, so a Swift pod two
levels down is never reached:

```
ExpoAdapterGoogleSignIn        <- an Expo module, so Expo processes it
  └─ GoogleSignIn              <- gets modular headers
      └─ AppCheckCore          <- Swift pod, NOT covered
          ├─ GoogleUtilities       <- ships no module map, never gets one
          └─ RecaptchaInterop      <- same
```

Fix it with `expo-build-properties`, naming only the pods that actually lack the
maps. This is the remedy CocoaPods itself prints, and it survives prebuild
because it lives in `app.json` rather than in the generated `Podfile`:

```json
["expo-build-properties", {
  "ios": { "extraPods": [
    { "name": "GoogleUtilities",  "modular_headers": true },
    { "name": "RecaptchaInterop", "modular_headers": true }
  ]}
}]
```

**Do not reach for `ios.useFrameworks: "static"` first**, even though it is the
answer most search results give. It relinks *every* pod in the project, and
Expo's own docs warn that React Native's precompiled xcframeworks can fail under
it — `forceStaticLinking` exists purely to mop that up. There are also plenty of
reports of it not fixing this error at all. Scope the fix to the pods that need
it.

## The archive SUCCEEDS and contains no app

`xcodebuild archive` prints `** ARCHIVE SUCCEEDED **`, then the export fails with
something that names nothing useful:

```
error: exportArchive exportOptionsPlist error for key "method":
       expected one {} but found app-store-connect
```

The empty set `{}` is the tell: **there are no valid export methods, because the
archive holds no app.** You archived a *pod*.

Discovering the scheme from the **workspace** is what does it. Before pods
integrate there is barely a workspace at all; afterwards it carries a scheme for
every pod — well over a hundred — so anything taking `schemes[0]` gets whichever
sorts first alphabetically (`AppAuth`, in any Google-Sign-In app). Archiving a
static library succeeds perfectly and quietly.

Ask the **app project** instead, which knows exactly one scheme:

```bash
PROJECT="$(find ios -maxdepth 1 -name '*.xcodeproj' | head -1)"  # Pods.xcodeproj is deeper
xcodebuild -project "$PROJECT" -list -json                       # .project.schemes, NOT .workspace.schemes
```

Then assert the result, because this failure is silent by construction:

```bash
[ -d "$ARCHIVE/Products/Applications" ] || die "archive contains no app — wrong scheme"
```

## `-allowProvisioningUpdates` fails with "Cloud signing permission error"

```
error: exportArchive Cloud signing permission error
error: exportArchive No signing certificate "iOS Distribution" found
error: exportArchive No profiles for '<bundle id>' were found
```

The archive is fine. **The App Store Connect API key lacks the role needed to
create a distribution certificate.** Certificates, Identifiers & Profiles is
reachable over the API only by an **Admin** key — App Manager and Developer
cannot touch it, however well they upload builds.

The tell is on the build machine, and it reads like "signing is broken" when it
is really "this key may only sign for debugging":

```bash
security find-identity -v -p codesigning
#   "Apple Development: Created via API (KEYID)"   <- the key works...
#   (no Apple Distribution entry at all)           <- ...but only for development
```

A key that has created *development* certificates and no distribution one is a
role problem, not a broken key or a bad `.p8`. Give it Admin in App Store Connect
→ Users and Access → Integrations; if the role cannot be edited after creation,
generate a new Admin key. Only the key id changes — nothing in the repo does.

Two things that save a rebuild here:

- **Prove the fix in seconds**, not in another twenty-minute archive: re-export
  the archive you already have with `destination: export` in the options plist.
  It exercises exactly the step that failed and uploads nothing.
- **A cloud-managed distribution certificate does not persist in the keychain.**
  After a successful export, `security find-identity` still shows no distribution
  identity. That is expected — it is fetched for the export and discarded — so do
  not read its absence as failure.

## `errSecInternalComponent` twenty minutes in: the Mac is headless

The archive gets past prebuild, `pod install` and every compiled target, then
dies at the **first framework it signs**:

```
Code Signing …/YourApp.app/Frameworks/SomeFramework.framework
  with Identity Apple Development: Created via API (…)
…/SomeFramework.framework: errSecInternalComponent
Command PhaseScriptExecution failed with a nonzero exit code
** ARCHIVE FAILED **
```

Nothing there names a keychain, and the entry above trained you to read a
signing message as a provisioning problem. It is neither. **The login keychain
unlocks at GUI login, and an ssh session never has one**, so `codesign` can read
the certificate — public data — while the private key is out of reach.

Two commands separate this from every other signing failure:

```console
$ launchctl managername
Background                                    # `Aqua` = GUI session; this is not one

$ security show-keychain-info ~/Library/Keychains/login.keychain-db
security: SecKeychainCopySettings …: User interaction is not allowed.
```

`security find-identity -v -p codesigning` lists **valid identities the whole
time**, which is exactly why this reads as a configuration problem. Unlock it,
typed at the prompt rather than passed with `-p`, which would put an account
password into shell history:

```bash
security unlock-keychain ~/Library/Keychains/login.keychain-db
```

**The unlock belongs to the login session that ran it, not to the user.** Over
ssh every login is its own security session: unlocking in one ssh login (one
tty) leaves a build started from a second ssh login (another tty, or an agent's
own shell) failing with the same `errSecInternalComponent`. Unlock in the same
session that runs the build. And it is **runtime state**: it dies with a reboot,
and a build box nobody logs into at the console starts locked every single
time.

**Gate it, because signing anything proves it in about a second** — a throwaway
binary exercises the same mechanism as a framework, and turns a twenty-minute
failure into an instant one:

```bash
SIGN_ID="$(security find-identity -v -p codesigning | awk '/^ *1\)/ {print $2}')"
[ -z "$SIGN_ID" ] || {                        # absent is fine: cloud signing mints one
  cp /bin/echo "$TMP/probe"
  codesign --force --sign "$SIGN_ID" "$TMP/probe" || die "keychain locked or key ACL refuses"
}
```

If the keychain is open and signing still fails, it is the private key's ACL
refusing a session with no window server, which an unlock does not address:
`security set-key-partition-list -S apple-tool:,apple:,codesign: -s <keychain>`.

## The App Store Connect key is not only an upload credential

It is natural to gate the key behind the flag that decides whether to upload,
because that is what its name suggests it is for:

```bash
if [ "$UPLOAD" = true ]; then          # WRONG
  : "${ASC_KEY_PATH:=$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}"
fi
xcodebuild ... -allowProvisioningUpdates -authenticationKeyPath "$ASC_KEY_PATH" ... archive
```

**`-allowProvisioningUpdates` mints and downloads the signing assets THROUGH that
key**, so the *archive* needs it exactly as much as the upload does. Without it
the archive falls back to whatever is already in the keychain — which, on a
machine where the distribution certificate is cloud-managed, is nothing.

Resolve the key for every build; gate only the genuinely upload-specific checks:

```bash
if [ -n "${ASC_KEY_ID:-}" ]; then      # every build
  : "${ASC_KEY_PATH:=$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}"
fi
if [ "$UPLOAD" = true ]; then          # only the upload needs the issuer id
  [ -n "${ASC_ISSUER_ID:-}" ] || die "..."
fi
```

The reason this survives review: the *uploading* path is the one everybody runs,
and it works. A `--no-upload` or `--dry-run` route can be broken from the day it
was written and nothing notices, because the only person who would run it is
someone deliberately trying not to ship.

## An empty bash array under `set -u` is "unbound" on every Mac

macOS ships **bash 3.2** — frozen at the last GPLv2 release, and still what
`#!/usr/bin/env bash` finds unless someone installed another. In 3.2, expanding
an *empty* array counts as unbound:

```bash
set -euo pipefail
AUTH=()
xcodebuild ... "${AUTH[@]}"     # -> AUTH[@]: unbound variable, and the script dies
```

The message names a variable that is right there, declared, four lines up — so it
reads as a typo or a scoping bug rather than what it is. Bash 4.4 and later
expand it to nothing, as intended, which means **it cannot be reproduced in any
shell newer than the one every Mac actually runs**, including whatever your CI
image has.

Use the `+` form, which expands to nothing when the array is empty:

```bash
xcodebuild ... ${AUTH[@]+"${AUTH[@]}"}
```

Two multipliers worth knowing. `shellcheck` does not flag it — the code is valid,
it is the runtime that differs. And it only fires on the branch where the array
is genuinely empty, so the usual shape is a script that has worked for months
failing the first time someone takes the unusual path.

To prove a fix here, run the two forms rather than reasoning about them:

```bash
bash -c 'set -u; A=(); printf "%s" "${A[@]}"'          # bash: A[@]: unbound variable
bash -c 'set -u; A=(); printf "%s" ${A[@]+"${A[@]}"}'  # (nothing, exit 0)
```

## iOS builds on GitHub's macOS runners: sign manually, or burn a certificate a run
GitHub's standard runners, macOS included, are free and unlimited for a public
repo, and Apple's whole setup is reachable from Linux through the App Store
Connect API (an Admin key), so a rented Mac is optional once builds are
routine. The trap is signing. **Automatic signing with
`-allowProvisioningUpdates` on a fresh runner finds no identity and mints a
new certificate every run**, throwing its private key away with the machine,
until Apple's per-team certificate limit stops every build for the team.

Make one Apple Distribution certificate and keep it: a key and signing
request with `openssl`, `POST /v1/certificates` (`certificateType`
`DISTRIBUTION`), `POST /v1/profiles` (`IOS_APP_STORE`) per app on that
certificate, and the two packed with `openssl pkcs12 -export -legacy` (the
legacy encryption is what every macOS keychain imports). On the runner, import
it into a keychain of its own and install the profile. Then:

- **Sign the app target alone manually.** `PROVISIONING_PROFILE_SPECIFIER` on
  the xcodebuild command line reaches every pod target, and each fails with
  "does not support provisioning profiles". Write `CODE_SIGN_STYLE=Manual`,
  the identity and the profile into the regenerated project's app target
  (the xcodeproj gem ships with CocoaPods), and export with a manual
  `ExportOptions.plist` (`signingCertificate`, `provisioningProfiles`).
- **The prebuilt entitlements may say `aps-environment` development.** With an
  App Store profile Xcode signs with the profile's `production`; check the
  exported app rather than the file.
- **Assert on the exported `.ipa`, not the archive**: `codesign -d
  --entitlements - --xml` (production push, `get-task-allow` false), the
  embedded profile's name, and the commit label, which Hermes keeps as a
  plain string in `main.jsbundle`.
- **Build and upload as separate jobs.** A build needs no new build number;
  an upload does, and Apple says so only after the upload. Ask first
  (`GET /v1/builds?filter[app]=…&filter[preReleaseVersion.version]=…`), then
  `xcrun altool --validate-app` and `--upload-package <ipa> --api-key …
  --api-issuer …`. **altool ignores a flag it does not know**, so use the
  spelling its own `--help` prints; a misspelt one never fails.
- **App Store Connect's API has bad hours**: requests that hang, and `500
  UNEXPECTED_ERROR`s that clear a minute later. A check that fails on one
  stalls the release; give each request a timeout and retry timeouts, network
  errors, 5xx and 429 a few times with a growing wait, and treat any other
  answer as final. altool calls the same API and fails the same way
  (`NSURLErrorDomain Code=-1001`, "Did not receive a response", "Cannot
  determine the Apple ID from Bundle ID", and a 25-minute validation that
  leaves the upload no time): retry it when its log shows the request never
  got through, and give the upload job more than half an hour. Apple's status
  page can show every service available throughout.
- **A multi-line secret is masked line by line.** An env file stored as one
  secret masks `NAME=value` lines, never a value printed by itself: emit
  `::add-mask::` for each value. And store `NAME=value` lines only: a comment
  line of `#` becomes a mask, and every `#` in the log turns into `***`.

## Two builds of one commit ship different pods
`expo prebuild` regenerates `ios/`, which is gitignored, so no `Podfile.lock`
is committed and every clean checkout resolves the third-party pods afresh
within their podspec ranges. A Mac that kept an old `ios/` and a runner that
starts clean then build the same commit with different native libraries
(seen: two Google pods a patch apart). The Mac had also gone further: its
local CocoaPods specs index was stale and knew no newer version at all.

Commit the lock outside `ios/`, copy it in after prebuild, install with
`pod install --repo-update` (a stale index cannot find the pinned versions
otherwise), and stop the build if the `PODS:` section changed. Compare
`PODS:` only: the `SPEC CHECKSUMS` of locally generated podspecs
(ExpoModulesCore, hermes-engine) differ per machine with the same versions.

Two builds of one commit still differ in bytes: the signature, Xcode's
per-build UUIDs, and the commit label, which also moves a few bytes of the
Hermes bundle elsewhere (its string table is laid out by content). To prove
the inputs equal, compare the two builds' JavaScript source maps:
`sourcesContent` file by file.

## `expo run:ios` exits 1 on a build that actually worked

The app compiles, signs and installs on the simulator — and the command still
fails, with a stack that names nothing you did:

```
at isSimulatorAppRunningAsync (.../ios/ensureSimulatorAppRunning.js)
at osascriptSpawnAsync (.../@expo/osascript/build/index.js)
```

Its **last** act is raising the Simulator window through AppleScript, which is
not permitted from a non-GUI shell — CI, an agent, an ssh session. Everything
that matters already happened before it.

**Never gate on that exit code.** Verify the install, and launch through
`simctl`, which needs no automation permission:

```bash
npx expo run:ios --device "iPhone 17 Pro" || true
xcrun simctl get_app_container "iPhone 17 Pro" com.example.app >/dev/null 2>&1 || exit 1
xcrun simctl launch "iPhone 17 Pro" com.example.app
```

This is the same shape as the archive that succeeds on the wrong target: the
exit code describes the tool's last step, not your goal. Assert the artefact.

## One failed UI-test flow wedges every later `simctl` for ten minutes

A UI flow fails. From then on **everything** simulator-related hangs — the
screenshot of that very failure, the reset after it, the next whole run — and
each hang looks like its own separate problem. `xcrun simctl list` simply never
returns.

The cause is a single process, worth knowing by name:

```
simctl diagnose -l -b --timeout=600 ... /Logs/Test/….xcresult/…/Diagnostics
```

On failure the XCUITest runner driving the simulator (Maestro's, and it will not
be alone) collects simulator diagnostics, and that dump **holds CoreSimulator for
up to 600 seconds**. Nothing announces it; you observe a machine that has
apparently gone bad, and "the simulator is flaky" becomes the diagnosis instead
of one lock with a name.

Reap it in the failure path, BEFORE gathering any evidence of your own:

```bash
pkill -9 -f "simctl diagnose"; pkill -9 -f maestro-driver-ios
pkill -9 -f com.apple.CoreSimulator.CoreSimulatorService   # only if still stuck
```

**The general lesson outlives the tool: a failure handler blocked by the
failure's own cleanup.** The screenshot-on-failure was defeated by the thing that
ran *because* of the failure. Any harness gathering evidence after something goes
wrong deserves that check, on any platform.

And bound every `simctl` call — an unbounded `execFileSync` turns a ten-minute
lock into a suite that never returns, which is strictly worse than one that
fails.

## Driving a simulator's UI: `simctl` has no tap

`xcrun simctl` boots, installs, launches, screenshots and `openurl`s — but it
cannot **tap, swipe or type**. Scripting a UI flow needs a driver. Prefer a
maintained one: **idb's last release is 2022** and its companion degrades mid-run
against modern iOS — a tap returns exit 0 and does nothing, which is the worst
failure mode a harness can have. Two things about idb cost an afternoon before
that became clear:

- **`idb_companion` must be launched by its real path, never a symlink.** It
  resolves its sibling `Frameworks/` through `@rpath`, which a symlink on `PATH`
  breaks. Use a wrapper script that `exec`s the real binary.
- **`IDB_COMPANION` is a socket address, not a path to the binary.** Pointing it
  at the executable fails with `Socket operation on non-socket`. Run
  `idb_companion --udid <UDID>`, read the `grpc_port` it prints, then
  `idb connect localhost <port>`.

Coordinates are in **points, not pixels** — divide screenshot pixels by the
device scale factor (3 on a modern iPhone) or every tap lands off-screen.

Best of all, `idb ui describe-all` returns the accessibility tree with
`AXLabel`s. Assert against those rather than coordinates: it is stable across
device sizes, and it is the only automated way to check that **icon-only
controls actually carry the labels they are supposed to** — something a
screenshot test can never see.

## A date or time field written for Android's dialog closes the iOS wheel after one column
`@react-native-community/datetimepicker` is a DIALOG on Android, with OK and
Cancel, so the natural wrapper shows it on press and hides it on its first
`onChange`. On iOS the same component is an inline control and that wrapper
breaks twice: the default presentation is a compact pill that needs a second
tap to open its popover, and the time wheel reports EVERY column it moves as a
change, so the first hour scrolled closes it. Setting 13:45 took nine taps.

Give iOS its own sibling (`DateTimeField.ios.tsx`): the field opens a bottom
sheet holding the full picker, `display="inline"` (a calendar) for a date and
`display="spinner"` for a time, a draft that `onValueChange` updates, and
Cancel/Done, with Done the only thing that commits. `accentColor` themes the
calendar and `textColor` the spinner (each ignores the other). Share the value
conversion with the Android file rather than copying it. A browser cannot show
any of this; it is a simulator check.

## A top padding that clears Android's status bar sits inside the Dynamic Island
A fixed header pad (48 here) clears an Android status bar (24 to 32 dp on most
phones) and leaves the title under an iPhone's 62 pt top inset; a scroll
view's fixed bottom padding leaves the last button on the home indicator. Pad
by the safe-area insets instead, and keep the old value as a floor so Android
does not move: `paddingTop: Math.max(48, insets.top + 16)`, and add
`insets.bottom` to the scroll content's bottom padding. `useSafeAreaInsets`
needs a `SafeAreaProvider` at the root, which nothing else in the tree had
supplied; on the web the insets are zero and nothing moves.

## Apple's sign-in alert names the app by its bundle name, not its display name
Native Google Sign-In on iOS opens an `ASWebAuthenticationSession`, and the
system alert in front of it reads "*"<CFBundleName>" Wants to Use
"accounts.google.com" to Sign In*". `CFBundleName` is the Xcode target's name,
which Expo derives from `expo.name` with the spaces removed, so a display name
of "My Example App" appears there as "MyExampleApp" while the home
screen and the notification prompt use the display name. Cosmetic, but it is
the first thing a reviewer reads; decide whether to set `CFBundleName` in
`ios.infoPlist` (Apple asks for 15 characters or fewer). Seeing that alert at
all is also the cheapest proof that the Google URL scheme and client id are
wired: without them the SDK throws before it.
