# Push notifications on phones

## Nothing is delivered; the functions log success and no error appears anywhere
The classic shape here: the **send path is complete and the registration path
was never written**. The server reads each recipient's device tokens, finds an
empty list, and returns early — which is a success, not an error. The in-app
inbox, per-event preferences and mute controls all work, so the feature looks
finished from the outside, including to whoever builds the next thing on top.

**Verify the token exists before debugging delivery.** Read a real user document
in the console. If there are no tokens, nothing downstream matters.

## Registered a token, still nothing: Expo token vs device token
`getExpoPushTokenAsync()` returns an `ExponentPushToken[…]` that only Expo's push
service can deliver to. The **Firebase Admin SDK** (`getMessaging().send*`) needs
the native FCM token from `getDevicePushTokenAsync()`. Both "work", both store a
plausible string, and the mismatch surfaces only as silence.

Pick one delivery path and make the client and server agree on it.

## On iOS, the "device token" is Apple's, and FCM cannot send to it
On Android, `getDevicePushTokenAsync()` returns an FCM registration token. On
iOS it returns the raw **APNs** device token (hex), because nothing on the
phone registered with FCM: the Firebase **JS** SDK has no messaging on a
native app, and expo-notifications talks to Apple directly. Store it as an FCM
token and `getMessaging().send*` refuses it; the app's settings screen still
says the device is registered, and iPhones simply never hear anything. Code
that hard-codes the platform as `'android'` makes it invisible in the data too.

Two ways out. FCM can be asked to exchange APNs tokens for its own, through
an Instance ID batch-import endpoint from a retired generation of Google's
APIs. Or the server sends to Apple itself, which is small: HTTP/2 to
`api.push.apple.com` (or `api.sandbox.push.apple.com`), one `POST
/3/device/<token>` per device, headers `apns-topic: <bundle id>`,
`apns-push-type: alert`, and `authorization: bearer <JWT>`. The JWT is ES256
(`{alg, kid: <key id>}`, `{iss: <team id>, iat}`) signed with the team's `.p8`
key; node's built-in `http2` and `crypto` are enough. Traps on that path:

- **Sign in JOSE's raw `r||s` form**: `crypto.sign(..., { dsaEncoding:
  'ieee-p1363' })`. Node's default is DER, a valid ECDSA signature that Apple
  answers with `InvalidProviderToken`.
- **Reuse the JWT** for up to an hour (Apple refuses older) but do not mint
  more often than every twenty minutes (`TooManyProviderTokenUpdates`). Mint
  a fresh one when Apple answers `ExpiredProviderToken`/`InvalidProviderToken`.
- **The token belongs to one of the two services.** A development build's
  token works only on the sandbox; TestFlight and App Store builds' only on
  production; each service answers the other's with `BadDeviceToken`. Have
  the phone say which when it registers (expo-application's
  `getIosPushNotificationServiceEnvironmentAsync()` reads the embedded
  provisioning profile) and store it beside the token.
- **Prune only on answers about the token**: 410, and 400 `BadDeviceToken` or
  `DeviceTokenNotForTopic`. Other 400s (`BadPayload`, `BadTopic`, …) are about
  the message and come back for every device at once.
- **Prove the key without a device:** send to a token that cannot exist
  (64 hex characters). Apple checks the provider token first, so
  `BadDeviceToken` means the key, key id, team id and topic were all
  accepted. An Apple-silicon simulator also receives real sandbox pushes from
  a debug build.

## Bare workflow: `googleServicesFile` in `app.json` does nothing
`app.json` android config is consumed by **prebuild**. With a committed
`android/` directory nobody runs prebuild, so the setting is decoration. FCM then
has no project to register against and token requests fail or return nothing.

Three things must physically exist in the repo:

```
android/app/google-services.json                         # the file itself
android/build.gradle:      classpath 'com.google.gms:google-services:x.y.z'
android/app/build.gradle:  apply plugin: 'com.google.gms.google-services'
```

Confirm the build actually consumed it — the plugin generates resources, so
their absence is proof:

```bash
ls android/app/build/generated/res/processReleaseGoogleServices/values/values.xml
```

Keep `googleServicesFile` in `app.json` anyway, so a future prebuild agrees with
the committed files instead of silently diverging.

## The MODULE still autolinks — you probably do not need a prebuild
Easy to over-correct from the above and conclude that adding a notifications
library to a bare workflow means regenerating `android/`. It does not. Config
plugins and native modules arrive by different routes:

- **The module** is picked up by expo-modules autolinking at Gradle time, from
  `package.json`. No prebuild involved.
- **The config plugin** is what needs prebuild — and for a notifications library
  it typically contributes only a default notification icon and colour.

So `npx expo install <notifications-lib>` and rebuild. Do not take
`BUILD SUCCESSFUL` as proof it linked; grep the merged manifest, where the
library's own services will have been merged in:

```bash
grep -o "com.google.firebase.messaging[A-Za-z.]*" \
  android/app/build/intermediates/merged_manifest/debug/*/AndroidManifest.xml
```

Absent means autolinking did not see it. Present means the receiver that will
wake your app is registered — which `BUILD SUCCESSFUL` never told you.

## Store tokens as a subcollection, never an array field
`users/{uid}/pushTokens/{token}` — the token is the document id.

An array field makes two devices registering at once a read-modify-write race,
and to let someone manage their own tokens you have to allow writes to a field
on their user document, which sits next to fields rules must protect. A document
per token cannot collide, deduplicates by construction, and is scoped by a rule
that grants nothing else:

```
match /users/{userId}/pushTokens/{token} {
  allow read, write: if isSignedIn() && request.auth.uid == userId;
}
```

`isSignedIn`, not `isActive`: **registration happens at sign-in, before an
approval workflow has approved anyone.** Gate the *send*, not the registration —
holding a token grants nothing on its own.

Nobody else may read the collection either, admins included: which devices a
person carries is not administrative data.

## Unregister on sign-out
A push targets the **device**, not the session. Skip this and a shared or
handed-on phone keeps receiving the previous account's notifications — a
disclosure, not an annoyance. Capture the uid *before* clearing session state;
the unregister needs to know whose token to remove.

## Tokens accumulate forever unless you prune them
Sign-out removes a token. An uninstall, a data wipe, or a factory reset does not
— that token stays until something deletes it, and every later send to that
person carries a growing tail that can only fail.

Delete on the response, and only on the two codes that actually mean *gone*:

```ts
const dead = res.responses.flatMap((r, i) =>
  r.error?.code === 'messaging/registration-token-not-registered' ||
  r.error?.code === 'messaging/invalid-registration-token' ? [refs[i]] : []);
```

Quota, unavailable, and internal errors are transient — pruning on those
unregisters working devices.

## Android lets you prompt from anywhere, so nothing stops you asking at the worst moment
The web half of this is enforced for you: a browser refuses a request that does
not follow a click, so the bug announces itself. Android honours a request from
anywhere — including a sign-in callback — so the same code "works" and ships,
and the port of the click-driven design stops at the platform boundary with a
comment saying native needs no such rule.

It needs the rule for a different reason. **Android 13's notification permission
is spendable**: a second refusal fixes it permanently, and nothing in the app can
raise it again. So where the prompt lands matters as much as whether it appears.
Asking from the sign-in path lands it on whatever screen happens to be up at the
time — for an app with an approval gate, that is a *waiting to be approved*
screen, where the account cannot yet see anything and there is nothing to be
notified about. It is the least persuasive moment available, and it is one of
only two you get.

It also makes the offer card pointless on that platform: by the time the first
screen renders, the OS has already asked, so the card either shows a stale
message or double-asks — spending the second chance on a screen the person did
not press anything to reach.

Same shape as web, and for a stronger reason: sign-in reads the permission and
registers **only if it is already granted**; one button asks. On Android that
costs a tap and buys back both prompts for a moment the person chose.

Watch it on a device rather than reasoning about it — `adb shell dumpsys package
<pkg> | grep POST_NOTIFICATIONS` prints the flags. Nothing asked yet has no
`USER_SET`; one refusal adds `USER_SET`; a spent prompt adds `USER_FIXED`. That
is the whole state machine, readable at any point, and it is how you tell "we
never asked" from "they said no".

**iOS makes the same point more sharply: it asks once per install.** The
first `requestPermissionsAsync` shows the system alert; after "Don't Allow"
every later request returns denied without asking, and only the Settings app
can change it. A request from a sign-in effect spends that one alert on a
screen the person did not tap, so the rule above becomes the only workable
design there: sign-in registers what is already granted, and the button asks.

## Returning from the OS settings screen re-runs nothing
Tell a blocked device to open system settings and you have sent the person out
of the app. They turn notifications on. They come back. The screen still says
**blocked**, beside the same button back to the setting they just fixed — a
closed loop whose only exit is navigating somewhere else and back, which the
screen never suggests. `dumpsys` says `granted=true` throughout, so nothing looks
broken anywhere except on the screen.

Nothing remounts on that return. It is not a navigator event, so checking on
focus does not cover it either — that fixes a *pushed screen* hiding a mounted
one, which is a different problem with the same symptom. What actually changed is
that the app came back to the front:

```ts
useEffect(() => {
  const check = () => { /* re-read permission, set state */ };
  check();
  const sub = AppState.addEventListener('change', (s) => { if (s === 'active') check(); });
  return () => sub?.remove();
}, [uid]);
```

One implementation covers both surfaces: react-native-web maps `AppState` onto
`document.visibilitychange` and emits `currentState` with no diffing, so a
browser tab returning from its site-settings panel re-reads the same way. Make
the check cancellable — it is async and sets state when it lands, so two
foregrounds in quick succession otherwise leave two live checks racing.

This generalises past notifications: any state the app does not own and cannot be
told about — an OS permission, a system setting, a subscription bought
elsewhere — needs re-reading on foreground rather than on mount.

## A tap that only opens the app is a half-built notification
A push that names a specific record ("X was rejected", "Y is waiting for you")
and then drops the user on the home screen has made them go find it themselves.
Send the destination with the message.

The two surfaces consume it completely differently, and only one of them can be
handed a payload:

- **Android**: an FCM `data` map (string→string), read from the tapped response.
- **Browser**: nothing. A web push click can only *open a URL* — set
  `webpush.fcmOptions.link` and put the destination in its query string.

So encode the destination as flat string key/values once, and let the web
transport re-read the identical keys off `location.search`. One encoder, one
strictly-validating decoder, both surfaces — and the browser path is then
testable in a normal e2e run by simply visiting the URL, which is the only way
you will ever exercise this logic without a real device (see below).

## `data.body` is intercepted by expo-notifications and eats the whole payload
`expo-notifications` inspects one FCM data key by name. In
`NotificationSerializer`, if `data["body"]` parses as JSON it is treated as the
*entire* JS payload — every sibling key is dropped — and otherwise the flat map
is copied through as `content.data`. Both paths work; mixing them does not.

Pick one and never name a data key `body`. The failure is silent: your other keys
simply aren't there at runtime, on the device only.

**iOS is the opposite way round**, for a remote notification sent to APNs
directly: the iOS serializer (`serializedNotificationData` in
`NotificationRecords.swift`) sets `content.data` to `userInfo["body"]` when it
is a dictionary, and to nothing otherwise. Top-level custom keys beside `aps`
reach the phone, show, and are invisible to the app's tap handler (they are
only in `trigger.payload`). So the APNs payload carries its data as
`{"aps": {...}, "body": {"path": "..."}}`, and the FCM message as flat
`data` with no `body` key. Prove it on a simulator with `xcrun simctl push`
and both shapes, app in the foreground: both show a banner, and only the
nested one's tap opens anything. (A headless simulator's SpringBoard ignores
synthetic taps on home-screen banners and Notification Center entries, so the
background and cold-start taps need a device; they reach the same listener.)

Also unavoidable on Android: the same tap can be reported **twice** on a cold
start — once by `getLastNotificationResponseAsync()` (the tap that launched the
app, collectable only after the fact) and once by the response listener. Dedup on
`request.identifier`.

## A cold-start tap arrives before anything is navigable
The tap happens before any JS exists. By the time you can read it, auth is still
restoring, the profile has not loaded, and the navigator is not mounted — so
navigating immediately does nothing, or throws.

Queue the destination and release it only when the navigator is ready *and* the
session is known. And check the destination is still reachable: a screen that is
conditionally registered (manager-only, admin-only) does not exist for a demoted
account, and navigating to a name the navigator doesn't have throws.

One more, once routing works: navigating to a screen that is **already mounted**
updates its params rather than remounting it. Any screen that seeds state from a
param (`useState(initialKey)`) will ignore the new one and leave the user on the
previously targeted record. Sync the param into state with an effect.

## A push to a force-stopped app never arrives
`am force-stop` leaves the package in Android's stopped state, which receives no
FCM: the send succeeds and nothing appears. To test a cold-start tap, background
the app, `adb shell am kill <package>`, then send.

## Every push shows as "Miscellaneous", and the channel you configured sits unused

Android 8+ posts every notification to a channel, and the channel carries the
importance, the sound and the per-channel switch the user sees in system
settings. If a message names no channel **and** the manifest declares no default
one, it is not rejected — it is posted to a fallback the transport owns:
`fcm_fallback_notification_channel` when FCM displays it, and
`expo-notifications`' own equivalent when that does. Android labels both
**"Miscellaneous"**.

So the app creates a nicely named channel, the server sends without naming it,
and the two never meet. The importance you chose never applies, and the only
entry the user can configure is a generic one they did not recognise. Nothing
fails: the notification arrives, correctly worded, in the wrong place.

**Both sides have to name it and neither can check the other at runtime**, so
put the id in shared code and import it on both:

```ts
// shared
export const PUSH_CHANNEL_ID = 'your-alerts';
export const PUSH_CHANNEL_NAME = 'What these messages are';

// client — BEFORE you hand over a token, or the first message races the channel
await Notifications.setNotificationChannelAsync(PUSH_CHANNEL_ID, {
  name: PUSH_CHANNEL_NAME,
  importance: Notifications.AndroidImportance.HIGH,
});

// server — every send
android: { notification: { channelId: PUSH_CHANNEL_ID } }
```

**Get the importance right the first time.** Android fixes it when the channel is
created; an app may lower it afterwards but may never raise it — only the person
can. That also decides how you FIX this in a shipped app: correcting the existing
channel does nothing on any device that already has it, so mint a **new id** and
delete the old one, or it lingers in settings as a second, permanently silent
entry someone will reasonably try to configure.

```ts
await Notifications.deleteNotificationChannelAsync('old-id').catch(() => {});
```

Verify on a device — the payload alone will not tell you:

```bash
adb shell dumpsys notification --noredact | grep "NotificationRecord.*<applicationId>"
#   ...Notification(channel=your-alerts ...)     <- not fcm_fallback_notification_channel
adb shell dumpsys notification --noredact | tr '}' '}\n' | grep "mId='your-alerts'"
#   ...mName=What these messages are, mImportance=4
```

Pin both halves in tests. They cannot catch a genuine disagreement if both read
the same constant, but they do catch the field being dropped and a literal
creeping back in — and this is a bug no suite can otherwise see, because nothing
in your repo renders a system notification.

## The notification icon is a white blob, or an empty ring

Android draws the **small icon from its alpha channel only**: every opaque pixel
is painted flat in the tint colour, everything else is dropped. Colour, detail
and contrast inside the image are all discarded.

Configure nothing and the default is your launcher icon — which is usually
full-bleed, so its silhouette is the whole square and it renders as a featureless
blob or ring. It looks like a broken image, and it ships that way because nothing
in a test suite draws a status bar.

Supply a dedicated silhouette: transparent ground, one opaque glyph, no
background plate. Pick the single element of your mark that survives at 24dp —
usually not a wordmark.

**In the bare workflow, `expo-notifications`' `icon`/`color` plugin options do
nothing** (see "A config plugin you added does nothing"), so write the meta-data
yourself. **Two components draw a push, and each reads its own keys.** FCM's SDK
displays a `notification` payload itself when your app is backgrounded or
killed, from the `com.google.firebase.messaging.*` pair. When the app is in the
foreground the message reaches `onMessageReceived` instead, and
`expo-notifications` presents it — if your `setNotificationHandler` says to —
from the `expo.modules.notifications.*` pair; the same builder draws local
notifications. Absent its pair, `expo-notifications` falls back to the
launcher icon with no tint. Set both pairs, pointing at the same resources:

```xml
<!-- AndroidManifest.xml, inside <application> -->
<meta-data android:name="com.google.firebase.messaging.default_notification_icon"
           android:resource="@drawable/ic_notification"/>
<meta-data android:name="com.google.firebase.messaging.default_notification_color"
           android:resource="@color/notification_icon_color"/>
<meta-data android:name="expo.modules.notifications.default_notification_icon"
           android:resource="@drawable/ic_notification"/>
<meta-data android:name="expo.modules.notifications.default_notification_color"
           android:resource="@color/notification_icon_color"/>
```

**The symptom of setting only the FCM pair is two styles of the same push:** the
glyph when the app was closed, the launcher icon when it was open — and it
ships that way because a device pass sends its test push to a closed app, which
is the configured path. An app with no `setNotificationHandler` never shows a
foreground push at all (that is `expo-notifications`' default), so it cannot
show the split until somebody adds one; set the pair anyway, and pin it: a
unit test that reads the manifest and asserts each `expo.modules.notifications`
key resolves to the same resource as its FCM counterpart goes red on exactly the
line that drifts.

A **VectorDrawable** beats five PNG densities here: it stays crisp everywhere and
it is the only form of the asset that is reviewable in a diff.

```bash
adb shell dumpsys notification --noredact | grep "NotificationRecord.*<applicationId>"
#   ...color=0xffRRGGBB...   and an icon id that is a drawable, not your mipmap
```

`dumpsys` confirms the resource was used; it cannot tell you the silhouette reads
as anything. **Look at the shade.**

## What you cannot verify yourself
No emulator delivers a push. FCM has no emulator, and an Android emulator without
Play services will not receive one. Registration, rules and pruning are all
testable; **arrival is not**. Say so explicitly rather than reporting the feature
as done.

The *routing* half is a different matter and is fully testable without delivery:
drive the web build with the route in the query string (e2e), and on a device
schedule a **local** notification carrying the same payload, then tap it. That
covers the listener, the decode, the queue and the navigation — everything except
FCM's own hop, which is exactly the part no test can reach.

The *presenter* half is testable the same way, and it matters because a local
notification is drawn by the same `ExpoNotificationBuilder` as a foreground
push — so it exercises exactly the component a device pass never reaches (see
the icon section). No button in the app is needed: with a debug build attached
to Metro, drive it from the **Hermes inspector**.

```js
// Metro lists the targets; the Origin must equal Metro's server base URL EXACTLY.
// Expo checks it beyond what dev-middleware does: `localhost` opens and is then
// terminated (close 1006, nothing logged) when Metro thinks of itself as 127.0.0.1.
const t = (await (await fetch('http://localhost:8081/json')).json())[0];
const ws = new WebSocket(t.webSocketDebuggerUrl, { origin: 'http://127.0.0.1:8081' });
```

Two things about evaluating there: Hermes' `Runtime.evaluate` **ignores
`awaitPromise`** (you get the Promise's internals back), so kick the async work
off, park its outcome on a global and poll for it; and do NOT require modules by
Metro's verbose name (`__r('../node_modules/...')`) — the lookup failed here
("Requiring unknown module") and the app died with a SIGSEGV on the JS thread
twenty milliseconds later. Go through the JSI
registry expo-modules-core installs instead, which needs no module ids at all:

```js
const M = globalThis.expo.modules;
await M.ExpoNotificationChannelManager.setNotificationChannelAsync('alerts', {
  name: 'Alerts', importance: 6,   // expo's AndroidImportance.HIGH — see below
});
await M.ExpoNotificationScheduler.scheduleNotificationAsync('probe-1',
  { title: 'Title', body: 'Body', data: { type: 'mention' } },
  { type: 'channel', channelId: 'alerts' });   // what the JS wrapper builds from { channelId }
```

Then `adb shell dumpsys notification --noredact`, and look at the shade.
**expo's `AndroidImportance` is its own scale, not Android's**: `LOW = 4`,
`DEFAULT = 5`, `HIGH = 6`. Pass Android's `4` for "high" and you create — or
LOWER — the channel at LOW, and an app may never raise a channel again; on an
emulator `pm clear <pkg>` is the only way back. The JS wrapper hides this
because you write `AndroidImportance.HIGH`; the raw module does not.
