# Firestore: queries, rules, offline

## One snapshot, then silence (React Native only)
The WebChannel stream dies silently under RN networking. Use
`experimentalForceLongPolling` on native, `experimentalAutoDetectLongPolling` on
web.

## Rules pass locally, queries fail in production
The emulator enforces **no indexes at all**, so a query that passes every local
test can fail the first time a real user runs it. Probe the real query shapes
against production with the **Admin SDK** — it bypasses rules but *not* index
requirements, so it tests exactly this without needing a signed-in user.

Two traps hide here:

**A bare collection-group `array-contains` needs a single-field index
EXEMPTION, not a composite index.** Array fields are not indexed at
collection-group scope by default. It goes in `fieldOverrides`, not `indexes`:

```json
{ "collectionGroup": "cards", "fieldPath": "assigneeUids",
  "indexes": [{ "arrayConfig": "CONTAINS", "queryScope": "COLLECTION_GROUP" }] }
```

**"Deployed" is not "ready," and neither is `READY`.** `firebase
firestore:indexes` lists definitions but no build state, and an index still
`CREATING` errors on use exactly like a missing one — ~4 minutes even on an empty
database. Worse, `gcloud firestore indexes composite list` can report **`READY`
for every index while queries still fail** with "that index is currently
building" for another minute or two (seen on the one collection that had
documents in it). **Poll the query itself, not the index state** — the query is
the thing you care about, and it is the only signal that cannot be early.

Read the true state:

```sh
curl -s -H "Authorization: Bearer $(gcloud auth application-default print-access-token)" \
  "https://firestore.googleapis.com/v1/projects/<project>/databases/(default)/collectionGroups/<coll>/fields/<field>"
```

## The JS SDK has NO persistent cache on React Native
`persistentLocalCache` (and the older `enableIndexedDbPersistence`) is built on
IndexedDB, which React Native does not have — so on native the Firebase **JS
SDK** falls back to a MEMORY cache. This is the same reason auth must be wired to
AsyncStorage with `getReactNativePersistence`: no web storage primitives exist.
(`@react-native-firebase` has native persistence, but it is a different library —
if you are on the JS SDK for web support, you do not have it.)

What that means for offline writes:
- **Within a running process**, the memory cache still queues writes made offline
  and flushes them on reconnect. "Do it offline, stay open, reconnect" works.
- **Across an app kill**, the memory cache is gone. A write queued offline and
  then force-killed before it synced is **lost** — and the optimistic local state
  is lost too, so the user reopens to find their action silently reverted. Web
  does not have this problem (IndexedDB persists across a page close).

Verify, do not assume, and the test is specific: mark the write offline, **force-
stop the app**, reopen online, and check the server. If the write is gone, you
need a backstop. (Confirmed on a real AVD: 0 rows on the server after the kill.)

The fix is NOT a bespoke sync engine. It is a thin **AsyncStorage outbox over the
same direct write**, native-only (a no-op on web where the cache suffices):
record the intent durably, fire the write, and forget it only when the write's
promise resolves (server ack — offline it never resolves, so the record
survives). On launch, replay whatever is left, scoped to the signed-in uid. Keep
it idempotent with a **deterministic document id**, so a replay overwrites rather
than duplicates — which also means you outbox the current-STATE doc, not an
append-only event log (replaying that would double entries).

That AsyncStorage survives the kill is already proven by auth staying signed in
across restarts — it is the same primitive.

## Writes made while the app is in the background reach the server only when it returns
React Native stops every JS timer when the activity pauses
(`JavaTimerManager.onHostPause`), and the Firebase JS SDK's network layer runs on
timers. So does `fetch`, which resolves through `setTimeout` (whatwg-fetch), so a
REST call is no way round it. Native-module events still arrive: a
foreground-service audio player keeps ticking, your code keeps calling `setDoc`,
and nothing leaves the device until the app comes forward. Swipe it away first and
the writes are gone with the memory cache. The symptom is listening done on the
lock screen reverting to where the screen went off.

Fix it with the outbox above, per document:
- `AsyncStorage.setItem(prefix + docId, json)` on every save. One key per
  document is a single native call, with no read-modify-write left half done.
- Forget the record on the server's ack, but only if it is no newer than what
  was acked. Forget it on `permission-denied` too: the access has gone, and the
  record would be replayed on every launch for the life of the install.
- Replay the records on launch, for the signed-in uid.
- Merge the record into the session when the same item is reopened.

**Coalesce the queue as well**: one write in flight, and at most one waiting per
document, replaced only by a newer save. A chained queue holds a write per
throttle interval for the whole background session, and all of them fire the
moment the app returns (480 reads and 480 writes for two hours at 15 s).

Verify with the server, not the UI. Play, press Home, and poll the document over
REST: it must stay frozen, which proves the stall. Reopening flushes it within a
second. Then force-stop instead of reopening, relaunch, and check that the place
survived.

## White page on the web after a schema change, with the server data correct
With `persistentLocalCache`, a listener's first snapshot comes from IndexedDB:
a browser that cached documents before you added a field draws those for the
moment before the server's copy arrives. A render that assumes the field
(`Object.values(doc.media)`) throws, and with no error boundary React unmounts
everything — the server snapshot that follows never draws. Read documents
through a function that defaults fields added later, never the type alone;
wrap each screen in an error boundary (React Navigation 7: the navigator's
`screenLayout`) and report from `componentDidCatch`, since a caught error never
reaches the global handler. Reproduce by planting a document in the old shape
in the emulator.

## Rules protect clients — not your own backend

Security rules apply to client SDKs. The Admin SDK **bypasses them entirely**, so
every invariant expressed only in rules is unenforced for your own scheduled jobs,
triggers, and callables. This is easy to forget precisely because the rule looks
authoritative when you read it.

The dangerous shape is an immutability lock: "once approved, nobody may modify
this period's records." Clients obey. Then a nightly cleanup job edits one of
those records, and the frozen thing changes with no trace and no error.

When a backend job writes to data that rules protect:

- **Re-check the invariant in the job.** The rule is not a shared guarantee.
- **Decide deliberately between skipping and proceeding.** Skipping can be worse —
  leaving a session open forever means retrying every hour, permanently.
- **If you proceed, repair derived state and tell a human.** A sealed record
  changing after the fact is exactly what nobody will notice on their own; a
  Sentry message costs nothing and is the only reason anyone will ever know.

Corollary worth probing: rules often permit a state your *client* prevents. If the
UI blocks submitting while a session is still running, verify the rules do too, or
that state will arrive eventually through a retry, a stale tab, or another client.

## A `get` on an ABSENT document is refused, not answered "no"
`resource` is **null** for a document that does not exist, so any rule arm that
dereferences `resource.data` is an evaluation *error* on that read — and an
evaluation error is a denial. The client cannot tell it apart from "you may not
see this": both arrive as `permission-denied`.

That matters because *asking about an absent document is often the normal case*.
"Is this user a member of this group?" against `memberships/{userId}_{groupId}`
is a yes/no question whose answer is usually no — and every "no" comes back as a
permission denial, one per row, on a screen that is working exactly as intended.

```
// denies for a non-member — resource is null, so resource.data throws
allow get: if request.auth.uid in
  get(/databases/$(db)/documents/groups/$(resource.data.groupId)).data.ownerUids;
```

**Ask it as a constrained list instead.** A list never evaluates against a null
resource — an absent document simply is not in the result set:

```ts
query(collection(db, 'memberships'),
      where('groupId', '==', groupId), where('userId', '==', userId))
```

The `groupId` equality is what keeps the rule affordable (every returned row
resolves the *same* parent `get()`, one document-access call however large the
group), and the second equality keeps the answer to one row. Equality-only
filters need no composite index.

The alternative — allowing the missing-document read with `resource == null` —
is right only when there is nothing there to leak. It suits a self-keyed row the
caller is about to create (`progress/{uid}_{itemId}`: no document, and the id is
one they already know). It is wrong wherever **existence is itself the private
fact**, because then the denial *is* the answer: whoever can read the absent ones
can probe any pair and read "denied" as yes.

Two things make this expensive to find. It fails **loudly but harmlessly** — the
screen renders correctly, because "refused" and "absent" both mean the row draws
nothing — so it shows up only as an error banner and a stream of Sentry events
from a feature nobody has reported. And an outcome-based end-to-end assertion
("the empty state appears") passes either way; the assertion that catches it is
the **absence of the error surface**, not the presence of the right text.

## A local-date key can be bounded even though rules can't do timezone math
Bucketing by a client-computed local date (`dayKey`) is standard, and rules have no
IANA database to verify it against the instant. That does not make it a pure trust
boundary: every real UTC offset lies in **[-12h, +14h]**, so the instant behind
local day D must fall in **[D_utc − 14h, D_utc + 36h)**.

```
function dayKeyPlausible(dayKey, start) {
  let p = dayKey.split('-');
  let dayMs = timestamp.date(int(p[0]), int(p[1]), int(p[2])).toMillis();
  return start >= dayMs - 14 * 3600000 && start < dayMs + 36 * 3600000;
}
```

Loose on purpose — it will not catch a DST hour, but it catches a record filed
days from when it happened, which is what moves data into the wrong reporting
bucket or past a period lock. No honest client can trip it.

## Deleting a doc as a state transition destroys the audit trail
"Withdraw" and "reopen" are tempting to model as deleting the doc: absence is a
clean representation of "back to draft", and it keeps the state machine small. The
cost is invisible until someone asks who approved something and when — the record
was in the doc you deleted.

Keep the delete (the state model really is simpler) and add an **append-only log
written by a document trigger** — `onDocumentWritten` fires on deletes, with the
final state in `before`. Write it server-side: a client that could write the log
could forge or omit the events it exists to preserve, so rules deny all access.

One caveat to design around: **triggers don't report who issued the write.** For
deletes you often must infer the actor from the state it was deleted *from* (only
an admin can delete an approved record), or record `null` honestly rather than
guessing.

## `data ?? []` turns "not loaded yet" into "empty", and validation waves it through
A live-query hook that reports `data: undefined` for BOTH the loading and the
error state makes `?? []` a trap at any call site that validates against the
list: a uniqueness check against an empty array always passes.

```ts
// Wrong — silently permits a duplicate while the list is still in flight
const problem = validateName(name, list.data ?? []);

// Right — the control stays disabled until the check can mean something
const known = list.status === 'ready' ? list.data : null;
```

The ERROR case is the sharp one. Loading is a window measured in milliseconds;
an errored listener is permanent, and the same screen usually renders an empty
picker too — so the user cannot even see what they are duplicating.

## Overlapping notification audiences: precedence decides whose PREFERENCE wins
When one event can reach the same person through two routes (assigned to it,
subscribed to it), you de-duplicate by picking one route and excluding the
other — and that choice silently decides which preference applies. Get it
backwards and an explicit per-item opt-in is swallowed by a global default the
user turned off, so the button they pressed does nothing and nothing explains it.

**The narrower, hand-made choice must win.** A per-item subscription outranks a
blanket "everything assigned to me" setting. Make the message text identical for
both routes so the ordering has no other visible effect, and assert it: reverting
the precedence should turn exactly one test red.

## One screen, two queries: don't let the secondary one take down the primary
Adding a second list to a screen usually means widening the loading and error
gates to cover both. That quietly makes a failure in the *new* list fatal for the
*existing* one. Gate the error on whichever list is actually being viewed.

And when showing a count for the list you did NOT block on, never render 0 for a
query that errored — show "?" or nothing. "Not loaded" is not "empty", and a
zero is indistinguishable from a real answer.

## A new "who cares about this doc" list is a new READ grant
The moment a cross-collection list ("things I follow") appears in the UI, the
query has to be authorized from its own constraint — rules cannot prove anything
about an unconstrained `collection('things')`. So the field gets an arm in the
read rule, and that arm IS an access grant.

Whatever the existing membership-style field does, the new one must do too:

- constrained to people who could already read the doc (else it is a way in),
- **cleared when someone loses access** — the removal path already clears the old
  field for exactly this reason, and forgetting the new one is a silent leak,
- filtered when the doc moves to a different parent,
- and absent from a copy, if the thing being followed is not copied.

Mutate each one and watch a test go red; the "cleared on removal" case is the one
with no visible symptom until someone leaves.

## Adding a filter to an existing query can need a composite index
`where('parentId','==',x).where('followers','array-contains',u)` is an equality
plus an array-contains, which automatic single-field indexes do NOT serve. It
works in the emulator (which does not enforce composites) and fails in
production. If a comparable pair already exists in `firestore.indexes.json`, that
is the tell: add the mirror image and a probe at the same time.

## Read production before designing a migration
Querying the real data first turned a merge into a union: no two boards used the
same label name and every embedded id was already globally unique, so each id
could become the new document id and **no referencing row had to be rewritten**.
The generalisable move is to check whether your existing ids can be reused as the
new keys — if they can, the migration stops touching the referencing collection
entirely, and old and new clients can both keep working while it runs.

Split any such migration in two: create the new records first (invisible, old
clients unaffected), deploy, then delete the old field. And make each half ABORT
on the assumption it depends on — a duplicate id, a record not yet copied —
rather than guessing. Fire both aborts deliberately against the emulator; an
abort path you have never seen run is not a safety net.

## `localeCompare` still sorts emoji-prefixed names by the emoji
Switching a Firestore `orderBy` to a client-side `localeCompare` fixes code-unit
ordering but not this: a name like `📋 Governance` still files under the emoji, so
every emoji-prefixed entry clusters at one end of the list instead of under the
word a reader is looking for. Strip leading non-alphanumerics for the sort key:

```ts
const sortKey = (name: string) => name.replace(/^[^\p{L}\p{N}]+/u, '') || name;
```

Verify it by LOOKING at the rendered list — the ordering was wrong in exactly the
way the code comment claimed it had fixed.
