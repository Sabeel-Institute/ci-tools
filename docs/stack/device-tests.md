# Testing on an emulator or simulator

Almost every "test it on a phone" step runs on the emulator, at conditions a
person cannot easily produce. Reach for these before asking anyone.


## Only ever the emulator

adb lists every device it can reach, and it finds paired phones and tablets
over Wi-Fi with nothing plugged in. They are somebody's own: never install,
uninstall, tap or read one. The tools here take `emulator-*` serials and
nothing else (`native-e2e`, `check-release`, `run-android`, `emulator shot`,
`tools/avd-ui.py`). By hand:

- Name it: `adb -s emulator-5554 …`, or `export ANDROID_SERIAL=emulator-5554`
  first. Plain `adb` refuses to choose between two, and quietly uses a tablet
  that is the only one there.
- Maestro and Expo ignore `ANDROID_SERIAL` and find devices by themselves:
  `maestro --device emulator-5554 …`, and `sabeel-ci run-android`, never
  `expo run:android`.
- A real device in the list is no reason to disconnect it, or to work around
  it with a second adb server.

## The native screenshot is of a different app entirely
You "verified on native": launched the app, screenshotted, it looked right — but
it was a *sibling app* on the same emulator, fully rendered, counterfeiting
success.

`adb shell monkey -p <package>` (and `am start`) with a wrong or nonexistent
package name **silently launches nothing** and still exits 0. Whatever was already
foregrounded — a sibling app from another project sharing this emulator — stays on
screen, and the screenshot looks like a clean success. The package id is easy to
get wrong (the human-facing name and the applicationId rarely match). Two
compounding traps: a debug build does **not** reliably red-screen when it can't
reach *its* Metro — if a sibling project's Metro holds the shared port it will
serve that project's bundle into your app shell, or a stale cached bundle renders;
and a multi-line launch command whose newlines collapse into spaces can silently
root Metro at the repo root instead of the app dir (its bundle 404s on `./index`).

Prove the mechanism: confirm the **foreground package** is yours
(`adb shell dumpsys activity activities | grep -i mResumedActivity`), and confirm
**your** Metro logged the bundle (`… Bundled … app/index.ts (N modules)`) — not
just that *a* Metro answered `/status`. Only then trust the pixels.

## Grepping a release bundle for a string gives FALSE NEGATIVES (Hermes UTF-16)
Verifying that a fix actually shipped by unzipping the APK and grepping
`assets/index.android.bundle` is a good instinct, and it will lie to you. Hermes
stores a string containing **any** non-ASCII character — an em dash, a curly
quote, a `…`, an accent — as **UTF-16**, so an ASCII `grep` cannot match it. Two
strings added in the same commit give opposite answers purely on punctuation, and
the natural reading is "my fix is missing from the build". Search both encodings
before believing it:

```python
data = open('index.android.bundle','rb').read()
data.count(s.encode('utf-8')), data.count(s.encode('utf-16-le'))
```

Also do not build the pattern with bash `$'…\x00…'` — bash truncates a string at
the first NUL, so the pattern silently collapses to its first character and
"matches" everywhere (implausibly high counts are the tell). And note what this
check can and cannot prove: a string being *present* does not mean its code is
reachable — dev-only UI is compiled into release bundles too, and what actually
gates it is the build-time flag substitution (an absent `EXPO_PUBLIC_*` **name**
means it was inlined and folded, which is the thing worth asserting).

## A Maestro assertion fails, and the hierarchy dumped at failure matches it
`assertVisible` gives up after about 17 s, and the screenshot and hierarchy
Maestro saves are taken after that, so they can show the very element it
could not find. On a CI Mac at a load average near 120, rows whose label
waited on an uncached Firestore read answered at 20.3 s (the app's own
slow-read log). For anything gated on a server read, wait explicitly:

```yaml
- extendedWaitUntil:
    visible: "<row name>[\\s\\S]*: <loaded-only words>[\\s\\S]*"
    timeout: 60000
```

Match words only the loaded state has (a row still loading must not match),
so the wait still fails when the data never comes.

## A Maestro tap after a scroll does nothing on an iPhone

`scrollUntilVisible` returns as soon as the element is found, while the page
may still be gliding from its last swipe, and a tap on a moving iPhone page only
stops it: Maestro reports the tap as done, and the next screen never comes. A
fast machine finds the page at rest, so the flow fails only on a busy CI Mac,
its second try there too. The sign is in `maestro.log`: the bounds it tapped at
differ from where the element rests in the failure's screenshot.

Put `waitForAnimationToEnd` between the scroll and the tap. `tap-until` alone is
the wrong tool where the next screen has a control of the same name, such as
*Back*: a tap that did land may be followed by a second one there.

## A Maestro tap on a toolbar button types a word instead
Symptom: on Android, `tapOn: "Bold"` leaves the toolbar unchanged, the field
gains the word `bold `, and the next "Bold is selected" wait fails. It may pass
locally and fail on CI, or pass one day and fail the next. It reads as a broken
style toggle in the editor library. It is the test.

Maestro matches `tapOn: "<text>"` against both text and accessibility text,
without regard to case, and it also matches the keyboard's views. Gboard offers
words it has learned as suggestion chips. After a flow has typed "bold" once,
or right after typing it, the chip labelled `bold` matches before the button
does, and the tap commits the word. Its log line shows the target:
`Tapping on element: … accessibilityText=bold … resource-id=com.google.android.inputmethod.latin…`.

Tap every control by its test id (`tapOn: { id: "rich-bold" }`, also for
`below:` anchors) whenever the keyboard is up. Then wait on the control's own
state (`visible: { id: …, selected: true }`) before typing on. Before
concluding a library fault from a failed toggle, read the `Tapping on element`
line for that step.

## The emulator's network-speed setting is accepted, and ignored
`adb emu network speed 1600:1600` (or `-netspeed` at boot) is reported back by
`network status`, and a timed download runs at full speed anyway, on Wi-Fi or
mobile data. Throttle on the host instead: a CONNECT proxy sharing one slow
link (`tools/slow-proxy.mjs`), and the emulator's system proxy pointed at it.
Android's HTTP stacks (OkHttp, HttpURLConnection — so ExoPlayer, React
Native's fetch, Firebase) honour it.

```
node tools/slow-proxy.mjs <port> 1600 800                    # kbit/s down, up
adb shell settings put global http_proxy 10.0.2.2:<port>
adb shell settings put global http_proxy :0                  # undo
```

Time a download before trusting any limit. The image has no curl; from the
host, time `adb shell "printf 'GET /f HTTP/1.0\r\n\r\n' | toybox nc -q 90
10.0.2.2 <port> | toybox wc -c"`. Through `adb reverse` it is never throttled.

## `uiautomator dump` returns the previous screen while anything animates
It fails with `could not get idle state` while a spinner turns or media plays,
and leaves the last dump in place, which `cat` prints as if current. Delete the
dump first and check for a fresh one (`tools/avd-ui.py` does, and taps or types
by `testID`, which React Native exposes as `resource-id`). Read an animating
screen from `adb exec-out screencap -p`: crop it, sample pixels.

## Lock screen, background playback and process death, from adb
```
adb shell input keyevent KEYCODE_SLEEP            # screen off; it should play on
adb shell cmd media_session dispatch pause        # the lock-screen buttons
adb shell dumpsys media_session                   # state, position, title
adb shell input keyevent KEYCODE_WAKEUP && adb shell wm dismiss-keyguard
adb shell am force-stop <applicationId>           # killed mid-play
```
Position moving across a screen-off minute is the proof that it played.
**Swiping the app out of recents does not kill it** while a foreground media
service runs — the session carries on — so test "killed" with `force-stop`, and
check what was saved and what the next launch sends.

## Offline, a hurried hand, a second device, a stalled JS thread
- `adb shell cmd connectivity airplane-mode enable` (and `disable`).
- A double tap: `adb shell "input tap X Y & sleep 0.15; input tap X Y; wait"`.
- A second device: a Playwright browser context signed in as the same account,
  beside the emulator.
- A JS-thread stall: tap a control with a pressed style and sample its pixel
  every 300 ms. The pressed tint should clear in about that time; if it lingers,
  JavaScript did not see the release.

## In the browser: a slow file, another time of day, an animation's cost
- Hold a file back: `page.route(re, r => setTimeout(() => r.continue(), 6000))`.
- Another clock: `context.clock.install({ time })` before the page loads, for
  anything that turns over at midnight.
- What an animation costs the main thread: CDP `Performance.getMetrics`,
  `RecalcStyleCount` over a few seconds — about 60 a second when JavaScript
  moves it, near zero when the compositor does.

## On a headless iOS simulator (a Mac reached over ssh)
Over ssh there is no GUI session, so Simulator.app cannot run and every
simulator is headless. Most phone checks still run:

| Check | How |
|---|---|
| The screen | `tools/sim-ui.py ids`, `tap <testID>`, `shot`: idb's accessibility tree, where React Native's `testID` is `AXUniqueId`. Taps are in points (screenshot pixels / 3) |
| A slow load | `kill -STOP` the local media server, `kill -CONT` to release it |
| Background audio | read the player's clock, `idb ui button HOME`, wait a minute, `simctl launch`: the clock moved by the wall time, same pid |
| The lock | `idb ui button LOCK`, wait, unlock; the same clock test |
| The app publishing Now Playing | `xcrun simctl spawn booted log show --last 5m --predicate 'eventMessage CONTAINS "nowPlayingItem"'` names the app |
| Killed mid-play | `xcrun simctl terminate`, relaunch |
| A push, its banner and a tap inside the app | `xcrun simctl push <udid> <bundle> payload.json`; an Apple-silicon simulator also receives REAL sandbox pushes from a debug build |
| Typing, a real double tap | Maestro (`inputText`, `doubleTapOn`); about 35 s a run, most of it the driver |
| The keyboard over a field | `tools/sim-keyboard.m`: a headless simulator acts as if a hardware keyboard is attached, so no keyboard rises until it is switched off |

What it cannot show, so these are the steps a person keeps:

- **A notification tapped from outside the app.** SpringBoard drops synthetic
  taps on a home-screen banner or a Notification Center entry (idb, with or
  without a press duration, and Maestro alike): the banner goes, the app never
  opens. Background and cold-start taps need a phone. (agent-sim, below, does tap
  a banner through to the app.)
- **The lock-screen media buttons.** No Now Playing platter is drawn, Control
  Center is empty, and nothing on the command line sends a remote play, pause
  or skip. The log line above proves the app publishes; the buttons need a
  phone.

Two traps. **`idb ui text` with nothing focused goes to React Native's dev
shortcuts**: `d` opens the Dev Menu and `i` turns on the element inspector,
which persists in the app's preferences (`RCTDevMenu.showInspector`; set it
false with `plutil` in the app's data container while the app is stopped).
And **an app's accessibility tree can come back as a single element** (role
null, no children) while SpringBoard's tree on the home screen is complete,
and Maestro then times out "waiting for AX loaded notification". The cause is
not pinned down: it has persisted at low load and through a simulator
shutdown, boot and companion restart, and cleared once after a second booted
simulator was shut down. Do not wait on it: drive by coordinates from
screenshots (`sim-ui.py shot`, then `tapxy` in points, pixels / 3), and check
each step with the next screenshot.

Two more on a Mac several sessions share. **Address the simulator by UDID**:
the moment another session boots a second one, `booted` means two devices and
every `simctl ... booted` call is ambiguous. And **CoreSimulator stalls while
another simulator boots**: a `simctl io <udid> screenshot` that normally takes a
second timed out at 60, and a `terminate`/`launch` pair returned without
relaunching anything. Bound every call, and when a step's screenshot looks like
the step never happened, check the process id changed before believing it.

## An iPhone simulator on Linux, with no Mac (agent-sim)

How the apps set theirs up and drive it: ci-tools' README, "An iPhone on
Linux".

[agent-sim](https://github.com/Developing-Gamer/agent-sim) runs Apple's iOS
runtime on x86-64 Linux, on the CPU: no Mac, no GPU. A debug build for the
arm64 simulator that loads JavaScript from Metro on `localhost` runs against
Metro and the Firebase emulators on the same machine. Measured on 10 cores and
15 GB: boot 45 s, relaunch to the first list 11 to 18 s, fast refresh 1.5 s,
one phone 6.5 GB at rest and 8 GB at most (no room for an Android emulator
beside it).

What runs, which the headless Mac route above could not: a banner tapped from
the background (0.5 s to the screen) and from a terminated app (14 s)
(`agent-sim push <bundle> payload.json`), the lock screen, deep links, the
share sheet, the out-of-process photo and file pickers, inline video, Safari
and Files, `record`, and `snapshot-phone save|restore` (about a minute and 1 GB).
What does not: a camera, and a push token, since an unsigned debug build has no
`aps-environment`, so registering one fails and the app's own LogBox toast
covers the tab bar (tap its x).

**Firebase emulators, Metro or a dev server die with `EMFILE` only while the
phone runs.** It holds about forty inotify instances and the default
`fs.inotify.max_user_instances` is 128; each victim names its own file, not the
limit. `echo 'fs.inotify.max_user_instances = 1024' | sudo tee
/etc/sysctl.d/60-inotify-instances.conf && sudo sysctl --system`.

**`agent-sim up` on a running phone reboots it** (45 s) and drops the app to
the home screen. Look at `agent-sim status` first.

**`tap` says "tapped" and nothing happened.** It reports success for a disabled
element (a modal or alert over it often is the cause) and `type` reports "typed
N characters" with nothing focused. The first tap after a relaunch, a toast or
a transition is lost about one time in twelve. Check the element's snapshot
line for `disabled`, then tap, then wait for text only the next screen has, and
tap once more if it never comes; eleven of twelve round trips needed no retry.

**A deep link opened right after `launch` does nothing.** It is dropped while
the JavaScript is loading, silently. Wait for a screen's text, then `open`.

**A red screen `Firebase: Error (auth/already-initialized)` right after saving a
file.** Fast refresh re-ran a module that calls `initializeAuth`, and so did
saving one it imports (an env module, say). Development only; relaunch.

**The app aborts on opening the camera.** A simulator has no camera, and a
picker that presents it without checking availability raises `SIGABRT` (as on
Apple's simulator). Test the camera on a phone; guard the call if the app can
run where there is none.

**`agent-sim doctor` and System Monitor both mention a GPU driver.** The phone
draws through `mtlvk` on lavapipe (Mesa's CPU Vulkan): `libvulkan_lvp.so` is the
only Vulkan library its process maps. A broken NVIDIA driver (library and kernel
module versions apart, `nvidia-smi` failing) does not slow it.

**An editor's text and a popover over it are not in `snapshot`.** The
accessibility tree omits them. Assert what was stored, and look at a
`screenshot -o <file>` (the flag, not a positional path); a landscape
screenshot is written sideways.
