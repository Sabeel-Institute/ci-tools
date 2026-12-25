# The Firebase emulators

## The emulators "start", then die with a Java error

```
Emulator UI → http://127.0.0.1:4000
...
Error: Process `java -version` has exited with code 1.
Please make sure Java is installed and on your system PATH.
```

The banner is printed by your own script *before* firebase gets as far as the
Java check, so this reads like the emulators came up and then crashed. They never
started at all — Firestore and Auth are Java processes.

**On macOS, `command -v java` cannot tell you whether Java is installed.**
`/usr/bin/java` always exists, as a stub that exits 1 with "Unable to locate a
Java Runtime". So every `if command -v java` guard passes on a machine with no
JDK whatsoever. The only honest check runs it:

```bash
java -version >/dev/null 2>&1 || echo "no working JDK"
```

Two corollaries, both learned the expensive way:

- **Resolve the JDK in ONE file that every script sources.** Three scripts each
  carrying the same two-branch lookup (`$MY_JDK_HOME`, then `~/opt/jdk-21`) means
  a machine that has neither fails in three places with one cause and three
  different-looking symptoms. A `/usr/libexec/java_home -v 21` fallback, plus the
  Homebrew and Android-Studio-bundled JDKs, covers most developer Macs.
- **Fail with the list of places you looked.** "No working JDK 21 found; checked
  A, B, C" is repairable in seconds. Firebase's version of the message arrives
  later, from a different program, and names none of your configuration.

## Wiping the emulators does NOT sign the app out

You reset the emulators, re-seed, relaunch the app — and it sits on a "wrong
account" or "not provisioned" screen with nothing but a Sign out button. It reads
as the domain check or the approval gate being broken.

It is neither. **Auth persistence lives on the CLIENT and outlives the backend.**
On React Native the JS SDK persists the session to AsyncStorage — configured
deliberately, because without it every app restart signs the user out — so after
a wipe the app still holds a token for a uid the fresh Auth emulator has never
heard of. The account exists to the client and not to the server, and every
"auth account with no user doc" branch correctly reads that as a rejected
sign-in.

**The first run always works, which is what makes it confusing**: a seed that
mints new uids guarantees the mismatch from the SECOND run onward.

Clear the app's storage whenever you wipe the backend, so client and server are
the same age:

```bash
# iOS simulator — the DATA container, not the bundle
xcrun simctl terminate <sim> <bundle-id>
D=$(xcrun simctl get_app_container <sim> <bundle-id> data)
rm -rf "${D:?}/Documents" "${D:?}/Library"     # :? so an empty D cannot rm -rf /Documents

# Android emulator
adb shell pm clear <package>
```

Any script that resets emulators should do this in the same breath, rather than
leaving it to be rediscovered at the next confusing screen.

## A rebuilt fixture loses documents to the LAST fixture's delete triggers

A script empties Firestore through the emulator's
`DELETE /emulator/v1/projects/<project>/databases/(default)/documents` and
writes a fresh fixture with the same document ids. Most runs are fine. Now and
then one document is missing, or present with its subcollections gone (a list
one item short, a record with no comments), and nothing logs an error.

The bulk delete fires `onDocumentDeleted`, and the delete half of
`onDocumentWritten`, once for every document it removes. The Functions
emulator delivers those events after the HTTP `DELETE` has returned, while your
script is already writing. A cleanup trigger shaped like "if the document is
gone, `recursiveDelete` it and everything under it" passes its existence check
before your new document lands, then deletes the new one. A counter the
triggers keep with `FieldValue.increment` on a parent document is decremented
the same way, after you have written it fresh. The Functions log shows one run
per old document, all landing after the wipe.

Waiting a fixed time after the wipe narrows the window but does not close it.
Two fixes do:

- **Give every rebuild fresh ids** (a timestamp suffix), and have whatever uses
  the fixture (tests, screenshots, recordings) read the ids from the rebuild
  rather than hard-coding them. A late trigger can then only reach ids that are
  already gone.
- **Restart the emulators** instead of wiping them, when rebuilds are rare
  enough to afford the start-up. No delete events fire.

## A deleted document grows a subcollection again, minutes after the cleanup

A cleanup trigger on delete (`onDocumentDeleted` plus `recursiveDelete`, since
Firestore does not cascade) empties a deleted document's subcollections, and a
test shows them empty. Weeks later a scan of production finds documents under
that same deleted path: a history line or two, written after the delete,
which no query reaches (the parent is gone, so nothing lists it) and nothing
will remove.

The cleanup itself wrote to OTHER documents (unlinking children that pointed
at the deleted one, say), and those writes fired a second trigger that
mirrors a line back onto the related document: the one just deleted. A write
under a missing parent succeeds; Firestore creates the subcollection document
without the parent. Any trigger that writes under a document it did not fire
on can do this whenever that document is deleted first.

- **Check the parent exists before writing under it** in every trigger that
  writes into another document's subcollection.
- **Test the absence after the positive signal**: wait for the cleanup's own
  last write (the child's unlink line), then list the deleted path's
  subcollections and expect none. Checked right after the `recursiveDelete`,
  the path is empty and the test passes with the bug in place.
- **Scan for it**: `collection.listDocuments()` returns missing parents that
  still have subcollections, which a query never does. Walk every collection
  with it and report each existing document under a missing parent; run the
  walk after any manual delete or migration in production.

## Two trigger runs in one second come out in either order

A Firestore trigger writes a log line per change and takes its time from
`event.time`. The tests pass alone and fail under load: two changes made in the
same second come back in the wrong order, and a retried test sees extra
entries.

The emulator gives `event.time` in whole seconds (`2026-10-29T20:07:22Z`), so
two changes in one second get the same value, and a query ordered by it breaks
the tie on document id, which is random. Take the time from the document
instead: `event.data.after.updateTime.toMillis()` is the commit time, to the
millisecond, on the emulator and in production alike. A retried test that
re-creates its fixture with the same id is an UPDATE to the trigger, not a
create, so give each attempt fresh ids.

## A user deleted mid-session stays signed in on the emulator

Delete an account while someone is signed in with it (an auth-create trigger
rejecting a sign-up a moment after it lands, an admin removing a user) and
production and the emulator part ways at the next token refresh:

| | Refreshing a deleted user's token | The JS SDK reports | SDK signs out? |
|---|---|---|---|
| Production | `400 USER_NOT_FOUND` | `auth/user-token-expired` | yes |
| Auth emulator | `INVALID_REFRESH_TOKEN` | `auth/invalid-refresh-token` | **no** |

The SDK signs a user out on a failed refresh only for `auth/user-disabled` and
`auth/user-token-expired` (`_logoutIfInvalidated`). On the emulator the session
therefore stays signed in with a refresh token that will never work again: a
"setting up your account" screen waits for good where production drops the
person back at sign-in. Anything hung on that sign-out, such as telling the
person why they were turned away, **cannot be tested end to end on the
emulator**. A test written for it there either hangs or passes for the wrong
reason.

Check production with a throwaway account instead. Create it password-less
through the admin API (a trigger that rejects client sign-ups leaves that shape
alone), set a password, and sign in over REST for a refresh token. Delete the
account, then refresh: production answers `400 USER_NOT_FOUND`. Delete the
account in a `finally`.

## Writes succeed, triggers log success, client says the doc does not exist
The listener even reports a *server* snapshot (`fromCache=false`).

The Firestore emulator **partitions data by project id**. A client configured
with a different id talks to a different database inside the same emulator.

Use one exported constant for the emulator project id on both client and server,
and pass the same value to `firebase emulators:exec --project`.

## A seeded account is permanently "not provisioned", and re-seeding cannot fix it
The seed script times out waiting for the first signed-in screen; the app sits on
whatever you show for "signed in but no profile" — a wrong-domain or rejected
message. The emulators are up, the ports answer, nothing errors.

**Firestore is ready seconds before the functions emulator finishes loading.** A
start-up script that waits on the Firestore port and then seeds races the
auth-create trigger. A sign-in landing inside that window creates an **auth
account with no user document** — and an app that infers "account exists, profile
does not ⇒ the server rejected this address" will show that forever.

Re-running the seed does not help: `onCreate` fires **once per account**, and the
account already exists. The state is only clearable by deleting the auth user
(`DELETE /emulator/v1/projects/<id>/accounts`).

Wait for the **trigger to be registered**, not for a port to answer. The emulator
log line is the only honest signal:

```bash
# ✔  functions[us-central1-onUserCreate]: auth function initialized.
until grep -q 'onUserCreate.*auth function initialized' "$LOG"; do sleep 3; done
```

The general shape: **port open ≠ trigger registered**, and a readiness check on
the wrong process fails by stranding data rather than by erroring.

## Emulator hosts: use `127.0.0.1`, never `localhost`
The emulators bind IPv4 only, while `localhost` can resolve to IPv6 `::1` first.
The connection then fails before any response exists — which the browser again
reports as a CORS error, because there are no headers on a request that never
completed. Put the literal `127.0.0.1` in client config; keep `10.0.2.2` for the
Android emulator reaching the host.

## "The Auth emulator holds 0 users" can be an error body read as zero
`GET /emulator/v1/projects/<project>/accounts` answers
`{"message": "Method GET not allowed ..."}`, and a one-liner that counts
`userInfo` in the reply prints 0 for that as readily as for an empty emulator.
That is exactly the number a "this created no account" check wants to see, so
it looks like proof. Count through the Admin SDK instead
(`FIREBASE_AUTH_EMULATOR_HOST` set, `getAuth().listUsers()`), and print the
emails as well as the count, so an error cannot pass for an answer.

## `firebase emulators:exec` can hang AFTER the tests pass
Symptom: the suite prints its passes, the emulators log "Shutting down", and
then nothing. The process never exits, so whatever runs it — a battery script,
CI, an agent — waits forever on a run that actually succeeded. Seen holding a
session for three hours.

Two consequences worth designing around:

- **Wrap it in a timeout.** `timeout 900 npm run test:emulator` turns a hang
  into a reported result instead of a stalled pipeline.
- **Do not read pass/fail from the wrapper's exit code.** A teardown hang killed
  by a timeout exits 124 while every test passed; treating that as failure sends
  you hunting a bug that is not there. Grep the runner's own counts out of the
  log and report the exit code separately.

Leftover emulator processes are the related trap: they hold the emulator ports
and the next run dies with "port taken". Kill by matching the process's **cwd**
to the repo, not by name alone — sibling projects on the same machine run the
same binaries, and `firebase-tools` does not match the launcher process, which is
`bin/firebase`.

**The worse leftovers hold no port at all.** When a run is killed, the functions
emulator's Node **runtime workers** can survive it, reparent to init, and sit
there at ~150 MB each. They are invisible to every port check — `ss` says the
block is clear, the next run starts happily — and they accumulate one batch per
aborted run. Measured after three interrupted runs: twelve orphans, ~1.7 GB, all
`ppid=1`.

That produces a genuinely confusing failure loop, because the cost lands on the
*next* run rather than the one that leaked: a long browser suite dies partway
with `ERR_CONNECTION_REFUSED` against its own dev server, at a *different* screen
each time, and the dev server's log ends with no error at all — the signature of
a process that was killed rather than one that crashed. It reads as flakiness in
whatever you changed most recently. Clearing the orphans makes the same suite
pass unchanged.

So when a suite fails that way, count the orphans before suspecting your diff:

```sh
ps -eo pid,ppid,rss,args --no-headers | grep "[f]irebase-tools" |
  awk '$2==1 {n++; kb+=$3} END {printf "%d orphans, %d MB\n", n, kb/1024}'
```

and identify each one's owner with `readlink /proc/<pid>/cwd` before killing it,
since on a shared machine some of them will belong to another checkout.

## The functions emulator SERIALISES calls to a warm instance — so races vanish
Fire N concurrent requests at a callable through the emulator and they may run
one after another, because a warm instance handles them in turn. A race test
driven over HTTP therefore **passes against genuinely broken code**. The cruel
part is that it can reproduce once, on a cold start, and then never again — so
you "confirm" the bug, fix it, and keep a test that has stopped testing.

Test the race IN-PROCESS instead: extract the effect from the callable (the
callable becomes auth + validate + delegate) and drive the extracted function
with `Promise.all`. Two promises in one process genuinely interleave on Firestore
round-trips. The same split is worth having anyway — it is the only way to test
a scheduled function's body without a pubsub emulator.

## `clearStorage()` is not synchronous, and it corrupts the NEXT test
`testEnv.clearStorage()` in a `beforeEach` returns before the emulator has
finished deleting. The deletion can land in the MIDDLE of the following test and
remove an object that test just uploaded. The signature is vicious: a write-once
assertion sees the second upload succeed, so the test fails pointing straight at
your rule — and passes in isolation, so only the full suite shows it. Give every
storage test its own object path instead of relying on the clear.

## A failed functions build leaves the emulator running the PREVIOUS code
The functions emulator serves the built bundle, and `build` is
`tsc --noEmit && esbuild`. When tsc fails, esbuild never runs and **the old
bundle stays on disk** — so `emulators:exec` starts happily and the tests run
against the last version that compiled.

This is lethal to mutation testing, and it fails in the direction that reassures
you. Deleting a call in order to mutate it orphaned that call's import, tsc
errored, the bundle kept the ORIGINAL code, and the test went **green** — which
was then read as "this test cannot detect the bug" when the truth was "the bug
was never in the binary". The conclusion was the exact opposite of the fact.

- **Check the build's exit code.** `npm run build >/dev/null 2>&1` followed by a
  test run is a lie waiting to happen: a mutation whose build failed is not a
  result, it is a skipped experiment.
- **Prefer type-clean mutations** — change a value (`filesRemoved: 0`), do not
  delete the call. Deletions orphan imports and take the build down with them.
- A green mutation means something only once the mutated code is proven to be
  the code that ran.

The nastiest part is that it poisons only HALF a suite. Tests that
`import { thing } from '../../src/thing'` execute the TypeScript **source** in
the test process and mutate correctly whatever the build did; tests that drive a
**trigger or callable** go through the emulator's bundle and silently go stale.
So the same mutation run reports honest failures for the in-process tests and
false passes for the trigger tests, in one output, and the mixture reads as "my
trigger test is weak".

**A relative import is source; a PACKAGE NAME is a build.** The sentence above
holds only for the workspace's own `src`. `import { x } from '@scope/shared'`
resolves through that package's `main`, which in a monorepo is normally its
compiled `lib/` — so an in-process test importing a sibling workspace runs code
that is as stale as any trigger's. Mutating shared source and re-running proves
nothing until `npm run build -w <shared-package>` has run, and the failure mode
is the reassuring one again: the test passes, and you conclude the test is inert
when the mutation was never in the binary. Establish which of the two an import
is before trusting any mutation that crosses a workspace boundary.

General form: before concluding a test is wrong, confirm the artefact under test
is the artefact you edited — and know which artefact each test actually loads.

## …and the worse sibling: nothing built it at all
The entry above assumes a build ran and failed. Check the likelier case first:
**`firebase emulators:exec` does not build anything.** If the script that starts
the emulators does not build the functions itself, the triggers under test are
whatever was last compiled — possibly days ago, possibly by a different branch.

It presents identically to the failed-build case except there is no error to
find, so you go looking for a tsc failure that never happened. And it never goes
red on its own: the suite passes against yesterday's triggers exactly as
confidently as against today's.

Symptom worth recognising: an in-process test and a trigger test disagree about
the same change, the in-process one being right. That is the same half-poisoned
suite as above, from a different cause.

```bash
# in the script that starts the emulators, before emulators:exec
npm run build -w <shared-package>
npm run build -w functions
```

Cheap check on any repo you did not write: compare the mtime of
`functions/lib/index.js` against `functions/src`. If the bundle is older, every
trigger assertion in that suite has been decorative.

## Two repos on one machine fight over the emulator ports
The Firebase emulator ports are fixed in `firebase.json` **and** compiled into the
client (`connectFirestoreEmulator(host, 8080)`), and the usual "free the ports
first" helper kills by port. So two checkouts on the same machine cannot run
their suites at once: whichever starts second SIGTERMs the other's Firestore
emulator. The victim sees `Firestore Emulator has exited with code: 143` if it is
lucky, and if it is not, an inexplicable mid-run timeout or a silently lost
write — which reads exactly like a bug in the code under test.

**Find the owner before you kill anything.** `ps` is not enough — two checkouts
can share a `--project` value, and a truncated `ps` line is a classic way to kill
the wrong emulator. The port's own process is authoritative:

```sh
pid=$(ss -lptn "sport = :$PORT" | grep -oP 'pid=\K[0-9]+' | head -1)
readlink /proc/$pid/cwd        # the checkout that owns it
```

Use `ss`, not `lsof`: `lsof` is often absent from a non-interactive shell, and a
missing `lsof` turns a port guard into a no-op that always reports "free".

**The fix is a port block per checkout.** Give each repo a base and keep fixed
offsets, so a port number names its owner at a glance:

| offset | service | | offset | service |
|---|---|---|---|---|
| +0 | firestore | | +5 | hub |
| +1 | firestore `websocketPort` | | +6 | logging |
| +2 | auth | | +7 | storage |
| +3 | functions | | +10 | web dev server |
| +4 | ui | | +11 | second web dev server |

Choose bases **above the ephemeral range** (`/proc/sys/net/ipv4/ip_local_port_range`,
commonly 32768–60999) and clear of Firebase's own defaults, which top out at
**9499** (`firebase-tools/lib/emulator/constants.js`). A base of 61000, 61100,
61200… satisfies both, so nothing is ever handed out at random onto your block.

Four details decide whether this actually works:

- **`firestore.websocketPort` is a NESTED key that defaults to 9150 and is not
  derived from `firestore.port`.** Move `firestore.port` alone and every checkout
  still shares 9150. Worse, left unset it *silently increments* on collision
  instead of erroring — `controller.js` sets `portFixed: !!wsPortConfig`.
- **`ui`, `hub`, `logging`, `eventarc` and `tasks` have
  `FIND_AVAILBLE_PORT_BY_DEFAULT: true`** and drift silently; `firestore`, `auth`,
  `functions` and `storage` hard-fail. Pin the drifters too — turning silent
  drift into a hard error is the point.
- **The client's port must be a SOURCE LITERAL, never `EXPO_PUBLIC_*`.** On a
  native debug build those come from the environment that started *Metro*, and
  one Metro can serve several projects — the app's backend address would become a
  property of an unrelated process's environment. Env-with-default is worse
  still: it fails *toward* the collision, since an unset or mistyped var falls
  back to the shared default and connects to the neighbour, which reads and
  writes happily and passes.
- **The kill helper must sweep only its own block.** A sweep that reaches past it
  is precisely what kills a sibling's emulator.

**Land a consistency test before you move anything.** The ports cannot live in
one file — `firebase.json`, the client, the scripts and the shell sweeps each
need their own representation. So assert that they agree, and that every value
is inside the block. Landed first it passes on the old ports; then the move and
the range assertion go in together, and every half-migrated state fails in
seconds instead of surfacing later as a suite that quietly passed against the
neighbour's database.

**Enumerate the consumers by grepping for the OLD numbers, not by listing the
ones you know about**, and add the abandoned ports to the test as a
never-again list. The consumer most likely to be missed is `package.json` — a
dev-server port lives there as `--port 8086` inside a script string, in a file
nobody thinks of as configuration and which a `scripts/`-only scan does not
open. Miss it and the documented dev loop cannot complete at all: the runner
waits on the new port, the server answers on the old one, the seed fetches the
new one, and the sweep list does not free the old one, so a stray server is left
behind on every attempt. Match `--port N` as well as `host:port`; a bare number
cries wolf, because 4000 and 8000 are also millisecond timeouts.

## Your port-cleanup script silently kills nothing on the other platform

A Linux dev box and a macOS build Mac share one repo, so they share the script
that frees the emulator ports. `ss` and `grep -oP` are Linux-only — macOS has no
`ss` at all, and BSD `grep` has no `-P`. A kill loop built on them does not
error on macOS; it matches nothing and reports nothing, so `stop` cheerfully
prints success while every port stays held.

**Worse is when the kill path and the CHECK path use different tools.** One real
script killed with `ss` and verified with `lsof`. On macOS that meant killing
nothing and then correctly reporting "STILL HELD", so cleanup could not clear a
port at all and exited non-zero with nothing able to fix it. On Linux it meant
the opposite: `lsof` is often absent from a non-interactive shell that has not
sourced the toolchain env, so the VERIFICATION was the silent no-op and a
"cleared" port could still be serving the previous session's code. The comment
above the kill loop warned about exactly that `lsof` weakness — and the check
three lines below it used `lsof` anyway.

Have **one** helper answer "who holds this port", used by the status command,
the kill loop and the verification, picking whichever tool the platform has. If
three call sites answer the same question separately, two of them are wrong
somewhere and you will find out on the machine you test on least.

**Check tool availability at the TOP of the script, not inside the helper.**
`exit` inside `$(...)` ends only the substitution, so a helper that "exits when
it cannot look" returns an empty list — and an empty list of holders reads as
"the port is free". The failure and the success have identical output, which is
the property that makes this class expensive.

Prove it with a real listener rather than a clean box: start something on the
port, confirm status sees it, run the cleanup, confirm it is gone. "All ports
clear" on a machine where nothing was running proves only that the script can
print.
