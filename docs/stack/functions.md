# Cloud Functions: callables, triggers, deploys

## A callable hangs for minutes on Android, then every tap lands at once

**Symptom:** on a phone, a callable spins for over a minute and fails with
`deadline-exceeded`, or never answers at all. Retapping changes nothing. Then
the server logs show **no** request from the phone for that whole window, then
every tap arriving within a few milliseconds, each answered in a second or
two. The action you were told failed happened anyway. Firestore kept working
throughout. It does not reproduce on demand.

**Cause:** React Native's `OkHttpClientProvider.createClientBuilder()` sets the
connect, read and write timeouts to **0 (infinite)** and configures no HTTP/2
ping. A pooled HTTP/2 connection that dies silently still looks healthy to
OkHttp, so every new call to that host is multiplexed onto it and waits until
Android's TCP stack gives up, which takes minutes. Once five calls to one host
are stuck (`maxRequestsPerHost`), the rest queue behind them in the dispatcher.
When the connection finally breaks, OkHttp retries them all on a fresh one.
The Functions SDK's 70 s deadline is a `Promise.race` that **cancels nothing**,
so a call the UI already reported as failed still reaches the server.
Firestore is unaffected only because it is on a different connection.

**Fix:** install your own client factory in `MainApplication.onCreate`, before
React Native loads, built from RN's own builder so cookies and cache stay:

```kotlin
OkHttpClientProvider.setOkHttpClientFactory {
  OkHttpClientProvider.createClientBuilder(applicationContext)
    .connectTimeout(10, TimeUnit.SECONDS)   // a dead route moves to the next address
    .pingInterval(30, TimeUnit.SECONDS)     // a dead h2 connection is found and replaced
    .build()
}
```

OkHttp fails a connection when a ping's pong has not arrived by the NEXT ping,
so detection takes up to two intervals; 30 s keeps that inside the callable
deadline, and OkHttp retries the stuck calls transparently. Do **not** add a
read or call timeout: Firestore's long-poll requests stay open by design.

**The ping breaks slow uploads, so exempt Cloud Storage.** A ping is queued
behind DATA frames already written, and Google's front ends advertise a 1 MiB
flow-control window (`INITIAL_WINDOW_SIZE` 1048576 on Storage, Functions and
Firestore alike), so up to 1 MiB of upload can sit ahead of it. Once the uplink
cannot move 1 MiB within one interval (about 280 kbit/s at 30 s), a healthy
upload connection is declared dead. Measured with OkHttp 4.9.2: a 2 MiB
upload at 200 kbit/s failed at 60 s with the ping and succeeded in 85 s
without it. Firebase Storage sends resumable chunks with `retry=false` and
does not retry a network error, so the whole upload fails. Route Storage paths
(`/v0/b/`, on the production host and the emulator alike) to a sibling client
with no ping and its own `ConnectionPool`, from an application interceptor.
React Native builds each request's client with `newBuilder()`, which keeps
the interceptor. Derive the sibling from the same base so it shares the
dispatcher: RN cancels by request tag through the dispatcher, and a shared
dispatcher lets that reach the handed-off synchronous call.

**Prove it without a phone.** On the JVM, run the OkHttp version RN ships
against a local h2 server that advertises a 1 MiB window, behind a TCP proxy
that can stop forwarding an established connection while leaving its sockets
open, and can throttle the uplink. Stock settings: still hanging at 200 s.
With the ping: retried and answered at 58 s. On a `google_apis` AVD (`adb
root`), `iptables -I OUTPUT -p tcp -d 10.0.2.2 --dport <functions port> --syn
-j DROP` shows the connect timeout is live in the real app: the call fails at
10 s instead of hanging. The local emulators speak plain HTTP/1.1, where pings
do not exist, so the upload side of this is only testable in the harness.

## An optional callable field arrives as `null`, not missing
A client sends `{ classId: someState ?? undefined }` for "nothing selected". The
server guards with `if (d.classId !== undefined)` and rejects it as a bad value.

**The callable client serializes an explicitly-`undefined` property as `null`.**
The key is an own enumerable property, so it is encoded rather than dropped the
way `JSON.stringify` would drop it — and the wire format then cannot distinguish
"absent" from "explicitly nothing".

So on the server, **treat `null` as absent for every optional field**:

```ts
if (d.classId !== undefined && d.classId !== null) { /* validate */ }
```

and on the client, omit the key rather than setting it undefined:

```ts
...(classId ? { classId } : {})
```

This bites hardest on the empty-state path — the first record created, before
anything exists to reference — which is exactly the path a demo or a fresh
install takes and a happy-path test does not.

## Error messages end in "[403]", and "internal [0]" replaces "cannot reach the server"
Since `@firebase/functions` 0.14 (firebase 13), every `FunctionsError` message
ends with the HTTP status: an `HttpsError('permission-denied', 'Only owners can
do that.')` reaches the client as `Only owners can do that. [403]`, and a call
that got no response at all is `internal [0]`, no longer `internal`. An app
that shows callable messages to people, and maps the bare `internal` to "can't
reach the server", now shows both raw, on every surface at once, with no error
anywhere: the codes and the error class are unchanged, only the text.

Strip a trailing `\s*\[\d+\]` from the message of any error whose `code` starts
with `functions/` before deciding what to show. Test the mapping against the
SDK's real output, not hand-made errors: initialise an app, stub `fetch`
(`vi.stubGlobal`), and call a real `httpsCallable` that answers 403 with an
error body, 503, or rejects. A hand-made `new Error('internal')` keeps passing
after the SDK changes its format, which is how this stayed on screen through
several releases.

## A callable returns "internal", and the browser blames CORS
Three symptoms, one cause. The functions emulator **accepts connections on its
port before it has registered any function**. Until registration finishes, every
call 404s with `Function <name> does not exist`. A 404 carries no CORS headers,
so the browser reports *"blocked by CORS policy"*, and a Firebase callable
surfaces the whole thing to the UI as a bare `internal`.

Nothing points at the real cause: the app looks broken, the CORS message
suggests a config problem, and the emulator log says every function initialised
(it did — just later than the first call).

Waiting for the port is not waiting for readiness. Wait for a **known callable
to exist**:

```js
// 404 → not registered yet. Anything else → ready.
const res = await fetch(`http://127.0.0.1:5001/${projectId}/${region}/${knownFn}`,
                        { method: 'OPTIONS' });
if (res.status !== 404) ready = true;
```

**`OPTIONS` is load-bearing, not tidiness.** It is a CORS preflight, so the
emulator answers from its routing table without running the function body. Swap
it for a `GET` — the obvious simplification, and easy to do from memory — and the
probe now *invokes* whatever function you named, in a loop, before your suite has
started. If the only unauthenticated function you have is a bootstrap or a seed
(they usually are, since everything else demands auth), the readiness check has
just mutated the world it was about to test. A readiness check with a side effect
on the system under test is not a readiness check.

Safer still where it will do: probe services that have no function bodies at all
— the Auth emulator's `/emulator/v1/projects/<id>/config` and a plain `GET` on
the Firestore emulator root both answer 200 when up, and cannot do anything.

The same symptom appears with a **leftover emulator from a killed run**: it holds
the port with nothing registered, so a fresh run talks to a half-dead process. If
a failure reproduces on stashed changes, it is environmental — check the ports
before reading your diff.

Free them **by port**, never `pkill -f firebase`: that pattern also matches the
killing script's own command line and the shell that spawned it.

```sh
ss -lptn "sport = :5001" | grep -oP 'pid=\K[0-9]+'
```

## Every function fails to build in a project that belongs to an organization
`Could not build the function due to a missing permission on the build service
account` (a gen-1 function says `Access to bucket gcf-sources-… denied`).
Organizations created since 2024 enforce
`iam.automaticIamGrantsForDefaultServiceAccounts`, so the Compute Engine default
service account, which both builds and runs gen-2 functions, no longer gets
Editor. A personal project never shows this. Grant what the code uses:
`roles/cloudbuild.builds.builder` and `roles/logging.logWriter` to build, plus
the runtime's own (`roles/datastore.user`, `roles/firebaseauth.admin`,
`roles/firebasecloudmessaging.admin`, …). A gen-1 function runs as
`<project>@appspot.gserviceaccount.com` and needs its own grants. Then delete
the `FAILED` stubs (below) before redeploying.

## Callables: "Failed to set invoker", then an HTML 401 or 403
`Unable to set the invoker for the IAM policy on the following functions`, and
the deploy blames `roles/functions.admin` or a network policy. Neither is it:
`firebase-debug.log` holds the real answer from `run.googleapis.com`, `One or
more users named in the policy do not belong to a permitted customer`. The same
organizations enforce domain-restricted sharing
(`iam.allowedPolicyMemberDomains`), which refuses `allUsers` — and a callable
needs `allUsers` as its Cloud Run invoker, because the function checks the
caller itself. So does a blocking auth function (`beforeSignIn`,
`beforeUserCreated`), which Identity Platform calls the same way, and an
`onRequest` function that does not name its invokers. A project Owner is
refused too, so changing who deploys does not help. Every function that
already has its binding keeps it, which is why this surfaces months in, on the
first NEW one, often from a CI deployer.

A deploy pipeline can name them before it deploys: load the built bundle, read
each export's `__endpoint` (`callableTrigger`, `blockingTrigger`, or
`httpsTrigger` whose `invoker` list is absent or holds `public`), and compare
the names with `gcloud functions list`. Schedules, event triggers and task
queues are called by Google's own service accounts and need no binding.

Lift the policy on the one project, bind, and put it back. `gcloud
org-policies` needs the Org Policy API enabled on the project; the older
`gcloud resource-manager org-policies` does not. Look first: a project with no
policy of its own shows only an `etag`, and deleting the override restores it
exactly. Needs `roles/orgpolicy.policyAdmin` on the organization, which an org
admin can grant themselves. The binding takes about a minute to be accepted,
so retry it:

```sh
gcloud resource-manager org-policies describe iam.allowedPolicyMemberDomains --project=<project>
printf 'constraint: constraints/iam.allowedPolicyMemberDomains\nlistPolicy:\n  allValues: ALLOW\n' > allow.yaml
gcloud resource-manager org-policies set-policy allow.yaml --project=<project>
gcloud run services add-iam-policy-binding <function-name-lowercased> \
  --member=allUsers --role=roles/run.invoker --region=<region>   # retry ~10 s apart
gcloud resource-manager org-policies delete iam.allowedPolicyMemberDomains --project=<project>
```

A redeploy does not retry the invoker on an existing function, so bind it
directly rather than redeploying. Confirm with an unauthenticated POST of
`{"data":{}}`: the function's own `UNAUTHENTICATED` JSON means your code ran; a
Cloud Run HTML page means the binding is still missing. For a few minutes after
binding, a call with a valid ID token can get an HTML 401, "The access token
could not be verified", from Cloud Run's front end. That is propagation, not
your token: wait.

## A task-queue function's deploy fails with "Unable to set the invoker"
firebase-tools 15.22.4 reads `existing.bindings.filter` from the queue's IAM
policy, and a new queue's policy has no `bindings` field; the real error,
"Cannot read properties of undefined (reading 'filter')", shows only under
`--debug`, and the message blames IAM roles or network policy. The CLI
replaces only the enqueuer role on the queue, so any other binding keeps the
field present for good:
`gcloud tasks queues add-iam-policy-binding <queue> --location=<region> --member=serviceAccount:<runtime SA> --role=roles/cloudtasks.viewer`.

Check the function's own invoker after its first deploy as well: one came up
with `allUsers`, callable by anyone. Set `invoker: 'private'` in
`onTaskDispatched` and confirm with
`gcloud run services get-iam-policy <service>`; the queue's calls carry the
runtime account's token, which needs `run.invoker`, and enqueuing needs
`roles/cloudtasks.enqueuer` plus `iam.serviceAccountUser` on itself.

## First deploy of a Firestore-trigger function: Eventarc permission denied
`Validation failed ... Permission denied while using the Eventarc Service Agent`
on the *first* trigger deploy in a project. The deploy enables Eventarc, but the
service agent's permissions take minutes to propagate. It is not a config error
and changing the config makes it worse. Wait 2–5 minutes and redeploy only the
failed functions.

## Secret Manager 403 for every bound secret
`secrets: [...]` makes the emulator reach for real Secret Manager. Override in
`functions/.secret.local` (gitignored). An **empty value is not treated as an
override**, so the 403 may persist — document it, or people learn to ignore
emulator errors.

## Cloud Build: `404 <pkg> is not in this registry` for your own workspace package
Functions deploy uploads only the functions directory, so a private workspace
package cannot be resolved up there. Bundle it (esbuild `bundle: true`) **and
remove it from `functions/package.json` entirely.**

`devDependencies` is *not* sufficient — the Cloud Functions Node buildpack
installs those too. The declaration has to be gone.

It still resolves locally: npm workspaces symlinks every workspace package into
the root `node_modules` regardless of who declares it, so the bundler finds it
at build time with no declaration at all.

Verify the bundle is self-contained instead of assuming:

```sh
grep -c 'require("<pkg>")' functions/lib/index.js   # must be 0
```

## Every function fails its start-up probe with `Cannot find module '<dep>'`
`firebase deploy --only functions` reports `Failed to update function …` for
EVERY function, Cloud Run says the container "failed to start and listen on the
port", and the revision's log has the real line: `Cannot find module 'fflate'`
(or any package the functions never import). Nothing is down: Cloud Run keeps
routing to the last ready revision, so production is unchanged and the deploy
simply did not land. Confirm that first —
`gcloud run services describe <svc> --format="value(status.traffic[0].revisionName)"`
still names the old revision.

The module belongs to your **workspace package**, not to the functions. The
shared package that the bundler inlines (previous section) is also where
app-only code lives — a spreadsheet writer, a client-side crypto helper — and
that code has its own npm dependency. When esbuild inlines the package from its
**compiled CommonJS `lib/`**, nothing can be tree-shaken: every module of the
package comes along, its `require("<dep>")` with it, into a functions
`package.json` that never declared it. Cloud Build installs exactly that
manifest, the container starts, the require throws, the probe fails.

**Nothing local can show it.** The emulator, the unit tests and the integration
suite all resolve the hoisted root `node_modules`, where the dependency exists
because the app declared it. The bundle is wrong on your disk too — it just
happens to run.

Three things, together:

- **Inline the workspace package from its TypeScript source, not `lib/`** —
  resolve `@scope/shared` to `packages/shared/src/index.ts` in the esbuild
  plugin. Only ESM input is tree-shakeable.
- **Mark the package `"sideEffects": false`** so esbuild may drop the modules
  the functions never reach.
- **No `require()` in the functions entry.** One lazy
  `require('./emulator-only')` in an otherwise-ESM entry makes esbuild wrap
  every module in a lazy initialiser and switches tree-shaking off for the
  whole graph — the app-only module and its dependency stay in, now inside an
  init function that still runs at start-up. Make it a static import; a
  handler that is imported but not *exported* is not deployed, because the
  deploy discovers functions by walking the entry's exports.

Then pin it, because the failure is silent until Cloud Build: build the real
bundle in a test and hold every bare `require()` in it to a declared dependency.

```ts
execFileSync(process.execPath, ['esbuild.config.mjs'], { cwd: FUNCTIONS });
const bundle = readFileSync('lib/index.js', 'utf8');
const required = [...bundle.matchAll(/\brequire\("([^"]+)"\)/g)].map((m) => m[1]);
const undeclared = required.filter((s) => !builtins.has(s) && !(packageOf(s) in pkg.dependencies));
expect(undeclared).toEqual([]);   // red on the broken config: ['fflate']
```

A missing name there is either a dependency to declare or — as here — a module
that should not be in the bundle at all.

## Cloud Build: `Cannot read properties of null (reading 'edgesOut')`
A functions deploy uploads only the functions directory. If there is no lockfile
in it, the Node buildpack generates one — `npm install --package-lock-only` —
and under some builder npm versions that resolution crashes with this arborist
error. Nothing in the message mentions lockfiles, so it reads like a corrupt
tree in your own code.

**Why it appears out of nowhere, long after the dependencies stopped changing:**
unchanged functions restore a cached build layer and never reach that step. Only
a function with no cache has to resolve from scratch — so a deploy that has
worked for months breaks on the day you add your *first new function*, and
breaks only for that one while every other function reports success. The
dependency set is not what changed; the cache coverage is.

Commit a lockfile in the functions directory so the buildpack runs `npm ci`
instead of generating one. Build it from the functions `package.json` alone in a
scratch directory — the workspace-root lockfile is a different tree and is not
what gets uploaded — and pin it to the versions your suite actually ran against,
not to whatever a fresh resolution returns today:

```sh
mkdir /tmp/fnlock && cp functions/package.json /tmp/fnlock/
cd /tmp/fnlock && npm install --package-lock-only
```

The lockfile's root `packages[""]` block must declare the same version RANGES as
the shipped `package.json` or `npm ci` rejects the pair, so if you pinned exact
versions to generate it, put the ranges back afterwards. Verify with the command
the buildpack actually runs, rather than deploying to find out:

```sh
npm ci --dry-run --omit=dev
```

**npm 10 reproduces the crash locally**: `npx npm@10 install
--package-lock-only` in the scratch copy fails with the same `edgesOut` error on
a `package.json` that npm 11 resolves cleanly. So generate the lock with npm 11,
restore the ranges, and verify the result with npm 10's `npm ci --dry-run
--omit=dev` too: npm 10 (Node 22's) accepts a lockfile npm 11 wrote, which is
the case that matters for the buildpack. A lockfile in a workspace package does
not disturb the root workspace's `npm ci`.

## A failed function create leaves a stub that blocks every retry
When a create fails *after* the function record exists but before its service and
trigger do, the record survives in `FAILED` state with no trigger attached. The
next deploy reads a triggerless record as an HTTP function and refuses to turn it
into an event-triggered one:

> Changing from an HTTPS function to a background triggered function is not
> allowed. Please delete your function and create a new one instead.

That message describes the wreckage of the previous attempt, not your code — the
second error hides the first. Following it literally (delete, redeploy) just
reproduces the original failure and leaves a fresh stub, which looks like the
same error recurring. Delete the stub **and** fix the real cause:

```sh
gcloud functions delete <name> --region=<region> --gen2
```

Read the end of the deploy output, not the summary. The per-function
"Failed to update function X" list is printed for every function in the codebase
when the operation aborts, including ones that already succeeded; the single line
naming the actual cause is below it.

## A callable answers 404 right after a deploy that succeeded
`firebase deploy --only functions` printed `Deploy complete!`; probing every
callable at once, one answered Google's HTML 404 page, and a minute later its
own JSON `401`. It was the last callable to update, and its new revision was
not routable yet at the instant the deploy returned. A 404 that soon is the
rollout, not a missing function: retry it for a minute or two before calling
the deploy broken, and confirm it updated:

```sh
gcloud functions describe <name> --region <region> --format="value(state,updateTime)"
```

## Read-then-write in a callable is a race, and Firestore will not save you
`const snap = await ref.get(); if (snap.exists) { await ref.delete(); log(); }`
is two round-trips with a window between them. Two taps on a slow connection, or
two people on the same card, both see the document and both log. Same for "if
status is pending, set it to done and record it". Put the state transition in
`runTransaction` and let **only the caller whose transaction actually made the
change** write the follow-on effect. Cheap, and the alternative is duplicate
history entries nobody can explain later.

## Attribute an action to the actor in the DATA, not the caller
A confirm/finalize step is often invoked by whoever happens to be there — a
retry, another device, a different person on the same board. If it writes "X did
this" from `request.auth.uid`, the record is wrong exactly when it matters. Take
the actor from the document (`uploadedBy`, `createdBy`) whenever the document
knows better than the caller does.
