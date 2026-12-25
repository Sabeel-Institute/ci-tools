# Sign-in and accounts

## Worked example: "sign-in is broken on phones"

A tester reports the deployed web app fails to sign in from a link someone sent
in WhatsApp. It works on their laptop.

1. **Reproduce in the right context.** A desktop browser will not show it. The
   distinguishing factor is an in-app webview with partitioned storage.
2. **Read the actual error.** `auth/missing-initial-state` — state lost between
   origins, not a credentials problem. If instead sign-in does nothing at all,
   suspect a blocked popup.
3. **Fix the origin split.** Register `https://<project>.web.app` and
   `https://<project>.web.app/__/auth/handler` on the Web OAuth client, *then*
   set `authDomain` to the hosting domain and redeploy.
4. **Fix the popup path too.** Add the redirect fallback and `getRedirectResult`
   — they are separate failures with the same report ("sign-in doesn't work").
5. **Verify in a webview**, not a desktop browser, and confirm a failed redirect
   now produces an error you can see.

Two independent causes hide behind one user-visible symptom. Fixing only the one
you reproduced leaves a bug that resurfaces as "it still doesn't work sometimes".

---

## Works in a browser, fails from a WhatsApp/Slack link
`auth/missing-initial-state`, or a silent bounce back to sign-in.

Chat apps open an in-app webview with **partitioned storage**. The default
`authDomain` (`<project>.firebaseapp.com`) puts the auth helper on a *different
origin*, and the cross-origin handoff loses its state.

Two halves, **both** required:

1. GCP Console → APIs & Services → Credentials → the Firebase-created **Web
   client**:
   - Authorized JavaScript origins: `https://<project>.web.app`
   - Authorized redirect URIs: `https://<project>.web.app/__/auth/handler`
2. Code: `authDomain: '<project>.web.app'` — the *hosting* domain. Hosting serves
   `/__/auth/*` itself, keeping the redirect same-origin.

Register the redirect URI **before** flipping `authDomain`, or sign-in breaks for
everyone in between.

## Popups blocked in webviews
Fall back to redirect, and surface the failure:

```ts
getRedirectResult(auth).catch((e) => report(e, { source: 'redirectSignIn' }));

try {
  await signInWithPopup(auth, provider);
} catch (e) {
  const code = (e as { code?: string }).code;
  if (code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment') {
    await signInWithRedirect(auth, provider);
    return;
  }
  throw e;
}
```

`getRedirectResult` is not optional: a failed redirect surfaces **only** there.
Without it the user lands back on sign-in with no error recorded anywhere.

## Android: `DEVELOPER_ERROR`
Works on web, opaque failure on Android — looks like a code bug, is not.

`google-services.json` has no `client_type: 1` (Android OAuth client). Adding the
SHA-1 in the console does **not** update a file you already downloaded.

Add the SHA-1, **re-download** the file, then verify before building:

```sh
python3 -c "import json;d=json.load(open('app/google-services.json'));print([o['client_type'] for o in d['client'][0]['oauth_client']])"
```

`1` must be present. Pass the **web** client id (`client_type: 3`) as
`webClientId` — passing the Android id is its own `DEVELOPER_ERROR`.

Debug SHA-1 (RN's debug keystore is committed, so this is stable per repo):

```sh
keytool -list -v -keystore app/android/app/debug.keystore \
  -alias androiddebugkey -storepass android -keypass android
```

The **release** key differs and must be registered separately before shipping.

## A new Play app already has a Google signing key, and its first APKs keep it

Play Console enrols every new app in Play App Signing with a Google-generated
(quantum-ready) key **the moment the app is created**, before any upload. The
"choose your signing key" step older guides put in the first release is gone
from that page, and an upload, through the console or the API, just uses the
key that is there.

To sign with your own key instead, so the APK you hand out yourself and the
copy from Play update each other: App integrity → App signing → **Change key**
→ "Export and upload a key from Java keystore", allowed until a release reaches
open testing or production. Two traps:

- **The encryption key PEPK wraps with is per app.** Download it on each app's
  page; a zip made with another app's key is refused.
- **APKs Play already generated keep the old key.** The App signing page shows
  your certificate the moment you save, but a bundle uploaded before the change
  still yields APKs signed with Google's, and releasing it ships those. Its
  versionCode is spent, so the fix is the next version.

So check what phones will get, not what the page says: upload as a **draft**
release (testers never see a draft), read
`GET applications/{package}/generatedApks/{versionCode}`, compare each
`certificateSha256Hash` with the bundle's own certificate (`keytool -printcert
-jarfile app.aab`), and only then set the release `completed`. Seen once: the
API completed the first internal release of an app with no earlier release, so
a never-released app does not force a draft.

## Errors from phones nobody owns, minutes after a Play upload

A crash report from a "OnePlus 8 Pro" with x86 ABIs, two cores, a 288×448
screen and a kernel built on Google's build servers, booted minutes before the
app started, is **Play's pre-launch report robot**, which installs each new
upload on test devices and taps around. It cannot complete a Google sign-in, so
it reports `ApiException: INTERNAL_ERROR` from the sign-in screen. No user is
affected; drop events from emulators in production builds, or expect one batch
per upload.

## `DEVELOPER_ERROR` on Play builds only, and the fingerprint matches

Sign-in works on every build you make and fails only for copies installed from
Play. You compare the app signing SHA-1 in Play Console against the one
registered, character by character; it matches. The OAuth client exists in Cloud
Console. Hours pass, so it is not propagation. Everything is correct and it still
fails.

**Play App Signing may be enrolled in "quantum-ready" hybrid signing, which is
not one certificate but three.** The App signing page then lists a **Classical
key** *and* a **Post-quantum cryptography key**, each with their own SHA-1 and
SHA-256, and any row under **Previous app signing keys** is a third certificate
still served to older devices. Google's guidance is that **all of them** must be
registered with API providers. Register one and the checks all pass while devices
handed either of the others fail — and the fingerprint anyone would think to
verify is the one that is already right.

So: read that page and register **every** SHA-1 it shows, not "the app signing
key". Then, before assuming a stale bundle is at fault:

**A rebuild cannot fix this, and it is worth knowing before you spend a version
bump on one.** The google-services plugin bakes only `default_web_client_id`,
`gcm_defaultSenderId`, `google_api_key`, `google_app_id`,
`google_crash_reporting_api_key`, `google_storage_bucket` and `project_id` into
the app — **no certificate hashes**. Confirm on any project:

```sh
cat android/app/build/generated/res/processReleaseGoogleServices/values/values.xml
```

Fingerprint registration is entirely server-side, so an artifact built before the
fingerprint was added starts working the moment it is registered. That matters
because on a store track a re-upload needs a NEW versionCode, so "just rebuild
it" is a version bump, a changelog entry and a re-review — spent on something
that was never the cause.

## "Make internal" greyed out on the OAuth consent screen
Internal requires the Cloud project to belong to a **Google Cloud organization**.
A project created under a personal account has none.

Either move the project into the Workspace org (keeps project id and data), or
accept External — and then **publish it**, because in `Testing` only
explicitly-listed test users can sign in at all.

Either way, enforce any domain restriction **server-side**. The client `hd`
parameter is UX; it is trivially bypassed.

## No admin exists yet, and only an admin can promote anyone
The bootstrap deadlock after a first deploy. The usual answer — an Admin SDK
script — needs gcloud ADC or a service-account key, which a CI box or a fresh
laptop often does not have.

Ship a **temporary one-shot HTTP function: deploy, call once, delete.** Make it
safe by construction rather than by secrecy:

- it can only ever promote **one hardcoded address**, so whoever calls it the
  outcome is identical and there is nothing to gain by racing;
- it **refuses once any admin exists**, so it cannot be replayed after someone
  is demoted;
- it re-checks the domain/verified-email rule.

Those three together mean it needs no auth and no shared secret — and a secret
would be worse, since it would have to be transmitted somewhere.

```ts
const admins = await db.collection('users').where('role', '==', 'admin').get();
if (admins.docs.some((d) => d.data().status === 'active')) {
  res.status(409).json({ ok: false, reason: 'Admin exists; this is spent.' });
  return;
}
// set custom claims FIRST (rules trust the token), then the display mirror
```

Set **claims before the mirror document**: rules trust the token, so a failure
in between leaves a working admin rather than a document claiming access the
token does not grant. Delete the function immediately afterwards — and have it
say so in its own success response, so the cleanup step is hard to forget.

## Reject by deleting, not by marking
An auth-create trigger that rejects an out-of-domain account should `deleteUser`
it. Writing `status: 'rejected'` leaves junk that is indistinguishable from real
pending users.

## "Disable client sign-up" also blocks the FIRST federated sign-in
Auth → Settings → User actions → **Enable create (sign-up)** maps to
`client.permissions.disabledUserSignup`. It is easy to read as "stop strangers
self-registering with email/password". It is not that: it blocks **every**
client-side account creation, and a federated user's first sign-in *is* a
creation. Google sign-in then fails with **`auth/admin-restricted-operation`**
for legitimate users who have never signed in before, while existing users are
unaffected — so it looks like a broken new-user path rather than a setting.

It fails **before** any auth-create trigger runs: no user is created and the
trigger logs nothing. That pair — zero users AND zero trigger invocations —
is how you tell this apart from a trigger that deleted the account.

So **an app where a population self-onboards through an IdP cannot use this
setting.** Enforce it in the auth-create trigger instead, which needs a way to
tell the populations apart. A discriminator that works, if one population is
Admin-SDK provisioned: create those users **without a password**, and they have
**no provider at all** when the trigger fires. Anything already carrying
`password` at creation therefore came from the client SDK. (`onCreate` does not
fire again when a user later sets a password, so real accounts are never
mis-read.)

Blocking functions (`beforeUserCreated`) are the better mechanism — they reject
before the account exists rather than deleting it moments later — but they
require upgrading the project to Identity Platform.

## "This account is not for this app" for a genuine first sign-in

A server trigger that provisions a new account (claims plus a profile
document) usually finishes within a second, so an app waits a few seconds
for the profile and then concludes the server refused the account. A cold
start can take longer, and so can a loaded emulator: the app then tells a
legitimate person they are not allowed in. Wait long enough for a cold start
(tens of seconds) with a "setting up your account" screen, ask Auth directly
(`accounts:lookup`) whether the account still exists, and refuse only when
Auth says it is gone; otherwise say "still setting up" with Try again. Two
traps on the way:

- **`user.reload()` on a deleted account signs the person out**, which removes
  the screen that was about to explain why. Ask `accounts:lookup` instead.
- **The listener can miss the profile for good.** Measured on the emulators:
  when the trigger writes the document while the client's listen for it is
  still being registered, the listener answers "does not exist" and never
  hears the write. The stale answer belongs to the listen TARGET, so
  listening again, a direct read from the server, a token refresh and
  reopening the connection all keep it. Without a persistent cache a page
  reload cures it; WITH the web's persistent (IndexedDB) cache the target and
  its resume token survive the reload, and only an emptied cache gives a new
  target that hears the server. So a web "Try again" terminates Firestore,
  clears its persistence and reloads, but only once `waitForPendingWrites`
  settles (unsent writes wait in that cache) and no other tab holds it;
  otherwise it just reloads. A browser suite should answer the "still setting
  up" state with the app's own Try again rather than a longer wait.

## Admin-SDK `createUser({ password })` is indistinguishable from a client sign-up
An auth-create trigger usually has to tell populations apart, and the only thing
it can read is the new user's `providerData`. That list is emptier than you
expect, and the difference is decided by one argument:

| created as | `providerData` at trigger time |
|---|---|
| `createUser({ email })` — no password | **empty** |
| `createUser({ email, password })` | `['password']` |
| federated sign-in | `['google.com']`, etc. |

An empty list is therefore the Admin-SDK signature, and `['password']` is what a
**client-side sign-up** looks like — which is precisely the thing such a trigger
is usually written to reject, because no legitimate flow performs one. So a
seed or test fixture that helpfully passes a password to `createUser` is
classified as a self-signup and deleted, seconds after it was made.

The failure is nasty to read. It is asynchronous, so accounts appear to exist and
then do not; it looks intermittent, because it depends on trigger timing; and the
trigger is doing exactly what it was designed to do, so nothing errors. Create
without a password, then set one:

```js
const u = await auth.createUser({ email, displayName });   // no password
await auth.updateUser(u.uid, { password, emailVerified: true });
```

`onCreate` does not fire again, so the second call is invisible to the trigger.
This is also why the production path — invite the user, let them set their own
password from an emailed link — is the shape that works: it is password-less at
creation for a product reason, and the trigger's classification quietly depends
on it. Anything reproducing that flow in a script has to reproduce that detail
too.

Note an empty provider list is also what an **anonymous** sign-in has. An email
address is what separates the two.

## One password account in a Google-only app, held shut at the auth layer
A store reviewer cannot pass Google's login challenge for a Workspace account
(the challenge for an unusual location goes to whoever holds the account's
phone, and an admin can lift it for minutes, not days), so a Google-only app
ends up wanting exactly ONE email-and-password account. Enabling the
Email/Password provider for it opens the public Identity Toolkit API to anyone
holding the web API key: `accounts:signUp` with any address and password makes
an account, app or no app. Hiding the form protects nothing.

Hold it at the auth layer, with the project on Identity Platform:

- **`beforeUserCreated` refuses every password sign-up.** The one account is
  made with the Admin SDK, which blocking functions never see, so "no password
  sign-up, ever" costs the admin path nothing. Verified against the Auth
  emulator, not assumed.
- **`beforeUserSignedIn` refuses a password sign-in for any other address**, so
  a second password account made by mistake cannot sign in either.
- **Rules and callables lock on the session's provider**:
  `request.auth.token.firebase.sign_in_provider == 'password'` is never a
  manager or an admin, and a password session for any other address is signed
  out. Read it with `.get()`
  (`request.auth.token.get('firebase', {}).get('sign_in_provider', '')`): an
  absent key is an evaluation error, which is a denial everywhere.

Deploy the blocking functions BEFORE enabling the provider, so it is never open
without the gate. They run on every sign-up and sign-in, Google ones included,
with a 7-second budget that includes a cold start.

Three traps on the way:

- **The console's "Add user" makes an UNVERIFIED account.** An auth-create
  trigger that deletes unverified addresses deletes it at once. Create it with
  `createUser({ email, password, emailVerified: true })`.
- **`@firebase/rules-unit-testing` gives every test token
  `firebase.sign_in_provider: 'custom'`**, and options you pass are spread over
  it, so `authenticatedContext(uid, { email, firebase: { sign_in_provider:
  'password', identities: {} } })` impersonates a password session. Existing
  tests are unaffected by the lock because they are `custom`.
- **The gate exists only when the Functions emulator runs.** A rules-and-Auth
  emulator pass never calls a blocking function, so a "refused" test there
  passes for the wrong reason or fails for none. Give the gate its own pass with
  `--only firestore,auth,functions` (build the functions first: the emulator
  loads the built bundle), drive it through the REST API like an outsider, and
  assert on what is left behind (no account), not only on the error.

Every user-facing failure on that door gets one sentence (wrong password, no
account, refused address alike): telling them apart tells a stranger which
addresses have accounts. The refusal reaches the client inside
`auth/internal-error`'s message, so put a marker in it to tell it from a real
internal error.

## Claims changes do not evict a live session
`setCustomUserClaims` updates the token *next time one is minted*. An ID token
already in hand stays valid for up to an hour, and rules trust that token — so
disabling someone does not necessarily stop them.

Three layers, and you want all three:

1. **A stamp the client watches** (e.g. `claimsUpdatedAt` on the user doc) so a
   connected client force-refreshes within a second.
2. **`revokeRefreshTokens(uid)`** on any loss of access, so a backgrounded or
   offline client cannot mint a fresh token from an old refresh token.
3. **Accept the residual**: an unexpired ID token still works, and Firestore rules
   cannot check revocation time. Write that limitation down rather than implying
   the eviction is instant.
