# Web push

## Web push: `register()` resolving is not a worker running
`navigator.serviceWorker.register()` resolves when the script has been
**fetched**, not when a worker is active. Hand that registration to `getToken`
and it throws:

```
AbortError: Subscription failed - no active Service Worker
```

Only on a first-ever visit — every later load already has one activated, so it
reproduces for new users and never for you.

```ts
await navigator.serviceWorker.register('/firebase-messaging-sw.js');
const registration = await navigator.serviceWorker.ready;   // ← the one to pass
```

And bound it. **`ready` never rejects**: a worker that fails to activate leaves
it pending forever, so a naive await gives you a settings screen stuck on
"checking" with no error and no notice — worse than either success or failure,
because it looks like it is still working.

```ts
const registration = await Promise.race([
  navigator.serviceWorker.ready,
  new Promise<null>((r) => setTimeout(() => r(null), 10_000)),
]);
if (!registration) return null;
```

## You cannot mint a web push token in Playwright — do not read that as a bad key
Two independent walls, and both look exactly like a rejected VAPID key:

- **Headless** leaves `Notification.permission` reading `"denied"` however
  `requestPermission()` resolves, and the SDK reads the property:
  `messaging/permission-blocked`. Headed under `xvfb-run` reports `granted`.
  This is Playwright's default `headless_shell` build, which disables
  notifications outright — no CDP `Browser.setPermission` call moves it.
  `chromium.launch({ channel: 'chromium' })` (the full browser, new headless)
  reports `"default"` instead, which is the state that renders a "turn these
  on" control — so that is the launch you need to screenshot the offer, even
  though it still cannot mint a token.
- **Playwright's Chromium is the open-source build**, which ships without the
  Google API keys needed to reach FCM's push service:
  `AbortError: Registration failed - permission denied` from
  `PushManager.subscribe`. `channel: 'chrome'` does not rescue it either.

So web delivery has no automated check — but the **permission-dependent UI** is
a different question, and that one you can automate. The state machine under test
is yours, not Chromium's, so replace the getter and drive it:

```js
await ctx.addInitScript(() => {
  Object.defineProperty(window.Notification, 'permission', {
    configurable: true, get: () => 'default',   // or 'granted'
  });
});
```

That is what makes an offer card render in a layout sweep at all — headless
reports `"denied"`, so a card shown only while the device can still be asked is
absent from every screenshot at every width, and the sweep that exists to catch
its layout cannot see it. It also lets you assert the foreground re-read: change
the getter, dispatch `visibilitychange`, and require the panel to move to a
different message. Mutation-check that one — drop the subscription and watch it
go red — because a check that waits for a message already on screen passes
without anything having happened.

What you CANNOT fake this way is delivery. What you CAN automate, with no browser
at all:

```js
// A VAPID public key is an uncompressed P-256 point: 65 bytes, leading 0x04.
const raw = Buffer.from(key.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
ok(raw.length === 65 && raw[0] === 0x04);

// And a send to a bogus token proves FCM authenticated you AS THIS PROJECT —
// Cloud Messaging disabled or wrong credentials fail differently and earlier.
const res = await admin.messaging().sendEachForMulticast({ tokens: [bogus], … });
ok(res.responses[0].error?.code === 'messaging/registration-token-not-registered');
```

That second assertion doubles as a check on your prune list: it pins the dead-token
code to one FCM really returns, rather than one copied from documentation.

Android is different — an emulator with Google APIs mints a real token and
receives a real notification, so the whole chain **is** verifiable there. Do that
before concluding anything about your server code from a browser failing.

## A new `EXPO_PUBLIC_*` value never reaches the bundle
`EXPO_PUBLIC_*` is **inlined at build time and cached**. A module compiled before
the variable existed keeps the stale inlined value — normally `undefined` —
across repeated clean exports, because `dist/` is the output and not the cache.
The feature then behaves exactly as it does with no value configured, while the
code reading it is correct.

`expo export --clear`, and delete `.expo`.

Verify by grepping the export for the literal value, not by trusting the build:

```bash
grep -rc "<the value>" dist/_expo/static/js/web/*.js   # 0 means it never arrived
```

If a *different* `EXPO_PUBLIC_` var is present in the same bundle, env loading
works and the cache is the culprit. This is the stale-bundle trap wearing
different clothes — see "A UI change appears to have no effect".

## Web push needs two extra things and is inert without either
A **VAPID key** (Firebase console → Cloud Messaging → Web Push certificates) and
a service worker at `/firebase-messaging-sw.js`. A browser cannot be woken
without one.

Make the absence of the key an explicit early return rather than something that
throws mid sign-in. Half-configured web push should do nothing, visibly by
design, while native keeps working.

## Two banners per background web push, and none at all at a focused tab
Both come from the Firebase SDK's service-worker half, and both are invisible
until somebody watches a real push arrive in a browser — which is the step that
stays open longest.

Read the SDK's `onPush` before writing a handler. When no tab of the app is
visible and the message carries a `notification` payload, the SDK **shows the
notification itself** — `showNotification(wrapInternalPayload(...))` — and
*then* calls your `onBackgroundMessage`. A handler that calls
`showNotification` too, which is what every tutorial shows, draws a **second
banner** for every background push. The SDK's own is untagged and iconless, and
it is a dead end on click: its `notificationclick` handler
`stopImmediatePropagation()`s yours and, with no `fcmOptions.link` in the
message, returns without focusing or opening anything.

When a tab IS visible, the SDK hands the message to the page and shows nothing;
it is drawn only if the page registered `onMessage`. Apps that never did get
**no banner while open** — often documented as deliberate, on the argument that
the in-app badge is already moving — and the two facts together mean the shape
that ships is *two banners closed, zero open*, with every unit test green.

If the product answer is "show it in every state" (it usually is once someone
sees the split), the simplest correct worker has **no Firebase SDK in it**:

```js
// firebase-messaging-sw.js — the whole thing
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('push', (event) => {
  let payload = null;
  try { payload = event.data?.json() ?? null; } catch {}
  if (!payload) return;
  const { title, body } = payload.notification ?? {};
  const data = payload.data ?? {};
  event.waitUntil(self.registration.showNotification(title ?? 'App', {
    body: body ?? '', icon: '/favicon.ico',
    tag: data.cardId ?? data.boardId ?? 'app',   // collapse repeats per record
    data,
  }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then((wins) => {
      const open = wins.find((w) => w.url.startsWith(self.location.origin));
      return open ? open.focus() : clients.openWindow('/');
    }));
});
```

The push body is FCM's web push JSON — `notification` (title, body) and `data`
— the same two fields the SDK's handler hands out. One listener, one presenter,
no visibility split, no duplicate, and no second copy of the Firebase config
to hold in step with the page's. `getToken` on the page needs only a
registration (`getTokenInternal` → `pushManager.subscribe`), not a
Firebase-aware worker, so nothing about minting changes. `skipWaiting` because
a new worker otherwise waits until every tab of the app is closed, and someone
with a standing tab would stay on the old code for weeks; a worker that
intercepts no fetches has nothing to wait for.

Test the worker file directly — it is the one piece of the path nothing else
executes. `node:vm` with a fake `self`/`clients`, dispatch a `push` with
`data.json()` returning the payload, and assert what `showNotification` got.
Hold a **visible, focused window open** in the fake `clients.matchAll` for the
main case, so a visibility check creeping back goes red on the test that says
so, not on some other one by accident.

## Web push needs a THIRD thing: the prompt must follow a click
Permission is not configuration, and it is the part a browser refuses on your
behalf without telling you. `Notification.requestPermission()` **consumes
transient activation** in WebKit, which honours it only as the direct result of a
click. Asked from anywhere else:

- **Safari** refuses outright — no prompt, the promise resolves `"default"`.
- **Chrome** demotes it to the quiet chip, easily missed, and records no decision.

Either way `Notification.permission` stays `"default"`, so **the site appears in
neither the allowed nor the blocked list**. That absence is the diagnostic — a
site genuinely refused is in the blocked list.

The wrong call sites all look reasonable:

- a sign-in callback, or a Firestore `onSnapshot` handler;
- a `useEffect` keyed on the signed-in user;
- a `useEffect` on the settings screen someone just tapped into. **Navigation is
  not activation** — React flushes passive effects in a later task than the tap,
  so the gesture is gone by the time the effect runs.

And inside a click handler, **nothing may be awaited before the request** —
including the support check:

```ts
// WRONG. isSupported() awaits an IndexedDB open() that resolves from an
// `onsuccess` TASK, so the request lands an event-loop turn after the click.
if (!(await isSupported())) return;
if ((await Notification.requestPermission()) !== 'granted') return;
```

Split the check by synchrony. The synchronous half gates the prompt; the
asynchronous half runs after it, where an await costs nothing:

```ts
function canRequestPush(): boolean {
  return (
    !!VAPID_KEY && typeof window !== 'undefined' &&
    'Notification' in window && 'serviceWorker' in navigator &&
    'PushManager' in window
  );
}

export async function enablePush(uid: string) {
  if (!canRequestPush()) return 'unavailable';
  // Inside the try, and still first: ENTERING a try block is synchronous, so
  // this keeps the request in the click AND catches a synchronous throw. Left
  // outside it, a throw escapes a function every caller treats as total, and
  // the button it was pressed from spins for ever.
  try {
    // NOTHING MAY BE AWAITED ABOVE THIS LINE. An async function runs
    // synchronously up to its first await, so the request below is still inside
    // the click — provided every caller in the chain also calls straight through.
    const decision =
      Notification.permission === 'default'
        ? Notification.requestPermission()
        : Promise.resolve(Notification.permission);
    if ((await decision) !== 'granted') return 'denied';
    if (!(await isSupported().catch(() => false))) return 'unavailable';
    // ...service worker + getToken, awaits are free from here
  } catch {
    return 'unavailable';
  }
}
```

And where the caller catches, map the rejection to the FAILURE outcome, not to
`undefined` — `undefined` falls through whatever branch handles success and the
card vanishes silently, which is the thing the three outcomes exist to prevent.

```ts
enablePush(uid).catch(() => 'unavailable' as const).then(/* … */);
```

The shape that works: **sign-in registers silently when permission is already
granted** — `getToken` never prompts in that state, so every already-working
device keeps working with no click — and a **"Turn on notifications" button** on
the settings screen is the only thing that ever asks.

Return three outcomes, not a boolean. Granted-but-no-token (pointed at the
emulators, a worker that failed to activate) is not a refusal, and telling
someone notifications are "turned off" when they just said yes sends them to fix
a setting that is already correct.

**Do not gate the UI state on the emulator flag.** Registration must skip the
emulators — FCM has none — but folding that into the capability check makes the
whole screen read "unsupported" in every local run, so the one control the
feature depends on can never be seen, screenshotted or toured by a layout sweep.
Gate the token, not the screen.

**On native the same gate has a second victim, and it is worse.** Put
`if (USE_EMULATORS) return false` on the first line of the registration function
and you also skip the permission request and the channel creation — so an
emulator-backed build can never once raise the OS dialog or create the channel.
That is the only build most projects can put on a device, which leaves the one
native surface a browser cannot reach unreachable from the only place it could
be looked at, and the channel's importance unverifiable. It also makes the
enable-path lie: registration returns false, the caller re-reads a permission
nobody asked for, finds "default", and reports **denied** for a device that has
simply not been asked — so the offer card hides on a press that did nothing.
Put the gate immediately above the token call, with the channel setup and the
prompt above it. Everything but delivery is then real on a local build, and
`adb shell dumpsys notification` will show you the channel and its importance.

**react-native-web is safe here**: `PressResponder` invokes `onPress`
synchronously inside the DOM `click` handler, so a `Pressable` does carry the
activation. Worth confirming rather than assuming — it runs its own responder
state machine full of `setTimeout`s.

**A keyless build deletes the whole path, silently.** The key reaches the bundle
from `EXPO_PUBLIC_*` in the environment that runs `expo export`. Miss it and
nothing fails — an inert-by-design client means the build succeeds, the site
deploys, and every device reports it cannot receive notifications. It is
invisible in source, because the source is correct either way. It is glaring in
the OUTPUT: with no key the minifier proves the capability check false and folds
the entry point to a bare `return'unavailable'`, deleting the permission path.
Gate the release on reading the exported bundle — assert a real 65-byte P-256
point (87 base64url chars, leading `B`, and NOT the Firebase SDK's own sample
key `BDOU99…`). Keep it out of `web:export` itself: keyless local builds are
normal, and the e2e harness depends on them.

**Put the ask somewhere it will be found.** A control that only exists on a
notification-settings screen is a fix nobody reaches. A dismissible card on the
first screen after sign-in works, and dismissing it costs nothing — that is the
whole point of asking on your own card before the browser's: a "not now" there
is free and repeatable, while a dismissed browser or OS dialog is spent. Under a
STACK navigator, check on focus rather than on mount: the home screen stays
mounted while settings is pushed over it, so someone who enables notifications
there returns to a card still insisting they are not enabled.

**A headless e2e cannot catch a regression in this** ("You cannot mint a
web push token in Playwright"), so assert the shape in a unit test: mock `isSupported()` to a promise
that never resolves, call the handler entry point, and assert
`requestPermission` was still called. That fails on any reintroduced await.
