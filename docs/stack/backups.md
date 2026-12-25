# Backups and disaster recovery

## A nightly export is a mirror, not a backup
The usual first attempt — a scheduled function that rewrites a Sheet/CSV/bucket
copy of the data every night — protects against nothing. It **clears and
rewrites**, so a deletion is faithfully copied over the only other copy you have,
typically within a day. There is no history to roll back to.

Three questions expose the difference:

- **Does it keep old versions?** Overwriting one destination = one restore point,
  and it is always the *current* (possibly broken) state.
- **Does it cover everything?** Exports built for reporting usually filter —
  approved/published/non-draft rows only — and cover one collection. A restore
  needs users, roles, config and the in-flight records too.
- **Would it survive the thing you fear?** An accidental mass delete, a bad
  deploy, a compromised admin account. If the answer is "the export would copy
  it," it is a convenience feature, not a backup.

Fix: use Firestore's native protection (below) and let any export be what it
actually is — a reporting artifact.

## Two native layers, with very different jobs
Both are Google-managed settings, no code to maintain, and they compose. Note
that **none of this needs a client change** — the whole plan is database settings
plus one backend job, so it never gates on shipping an app release:

| Layer | Window | Job |
|---|---|---|
| **PITR** | rolling **7 days** | rewind to any microsecond — "someone deleted it this morning" |
| **Scheduled backups** | **14 weeks maximum** | "we noticed in September that something broke in July" |

```sh
firebase firestore:databases:update "(default)" --point-in-time-recovery ENABLED
firebase firestore:backups:schedules:create \
  --recurrence WEEKLY --day-of-week MONDAY --retention 98d
# inspect
firebase firestore:databases:get "(default)"
firebase firestore:backups:schedules:list
firebase firestore:backups:list
```

14 weeks (98 d) is the ceiling — Firestore will not retain a backup longer.
Beyond that you must export to Cloud Storage and manage retention yourself. Also
consider `--delete-protection ENABLED`, which blocks deletion of the whole
database.

Weekly-at-max-retention pairs better with PITR than daily does: PITR already
covers the recent window at far finer granularity, so spend the backup schedule
on *reach* rather than duplicating the last seven days.

## PITR and backup data are excluded from the free tier
Firestore's free tier includes stored data; **PITR data and backup data are
explicitly excluded** and require billing enabled. For a small dataset the bill
is a fraction of a cent, but it is not literally zero — expect a new line item,
and do not assume "we're on the free tier" means these are free.

## A restore creates a NEW database — and you cannot reuse the old id
`firebase firestore:databases:restore --database <new-id> --backup <name>`
restores into a *different* database, and the docs are explicit: **"You cannot
use a database ID that is already in use."** There is no restore-in-place. Same
for a PITR recovery.

Two consequences people discover mid-incident:

- **Backups do not contain your security rules, IAM, or TTL policies.** A
  restored database comes up needing all of them reapplied. If rules live in the
  repo and deploy from it (they should), that is one command — otherwise it is a
  scramble at the worst possible time.
- **Do NOT plan to "just repoint the app" — that instinct is wrong for a mobile
  stack.** Repointing the web is a redeploy; repointing an installed Android app
  is a new build that **every user has to install**. Your recovery time becomes
  an app-store round trip.

So for a stack with installed clients, prefer bringing the data back to the id
the clients already use: restore to a scratch database → verify → **managed
export it → import into the original database id**, then delete the scratch one.
Clients never notice. Note that import **merges by document id**: it recreates
what was deleted, but it does not remove junk that was added, so it fixes a
deletion cleanly and a corruption only partially.

Rehearse this once against a throwaway project. A restore path nobody has walked
is a hope, not a plan — and the step that surprises people is not the restore, it
is discovering the destination id can never be the one their app is configured
for.

## Reading old backups is slow, capped, and "SUCCESSFUL" too early

Reconstructing when something changed means reading many backups, and each
one has to be restored into a database of its own first. Four things decide
how that goes:

- **A restore takes about 40 minutes even for a database of a few
  megabytes.** The progress figure sits at 20-30% for most of it.
- **A project runs at most 13 restores at a time.** The fourteenth fails with
  `FAILED_PRECONDITION: There are 13 ongoing restores`. Queue them.
- **The copy inherits the source's delete protection.** Deleting it fails until
  `gcloud firestore databases update --database=<copy>
  --no-delete-protection` succeeds.
- **"SUCCESSFUL" is not finished.** After the operation reports SUCCESSFUL, the
  copy can still refuse that update, or the delete, with `Cannot serve because
  the database ... is in the middle of restore`. Its documents read correctly
  meanwhile: two reads of the same copy, either side of the refusal, were
  identical. Retry the delete until it is accepted, and make the update your
  readiness test before reading.

Read the recent past without restoring anything. Point-in-time recovery serves
reads at any whole minute in its 7-day window, through the REST API's
`readTime` parameter (`documents/<collection>?readTime=2026-10-22T20:00:00Z`).
It costs ordinary reads and answers at once. The window moves forward every
minute, so read the oldest hours first.

To place changes across 14 weeks of backups, restore one backup a week, compare
neighbours, then restore the days in between only for the weeks that changed.
Give the copies a fixed prefix (`bh-<timestamp>`) and have every script that
deletes refuse any other name.

## Retention is worthless if nobody notices in time
The failure that beats a 14-week window is specific: **data breaks just before a
quiet period** — a holiday, a seasonal lull — so every subsequent backup captures
the already-broken state, and by the time someone looks, the last good backup has
aged out. Extending retention is the expensive lever. Noticing sooner is the
cheap one: detect within days and even a modest window is generous.

A small daily canary function covers it:

- **Count documents per collection with `count()` aggregations**, not full reads
  — `db.collection(name).count().get()` bills roughly one read per 1000 docs, so
  watching a whole database costs almost nothing.
- **Store the counts in a server-only doc** (e.g. `meta/health`) and compare
  against the previous run. Deny all client access in rules — it is operator
  state, not app data.
- **Set tolerance per collection, not globally.** Some collections should never
  shrink (config/lookup rows your rules forbid deleting; user records removed
  only by deliberate admin action) — there, *any* drop is a signal. Collections
  where users routinely delete their own rows need a threshold like
  `max(floor, fraction × previous)`: the floor stops a tiny dataset alerting on
  routine tidying, the fraction keeps it meaningful as data grows.
- **Always re-baseline**, including on a run that alerted — otherwise one bad day
  alerts forever against a frozen baseline.
- **Send a Sentry cron check-in** (`captureCheckIn` with a `monitorConfig`, which
  upserts the monitor so there is no console setup). This is the part people
  skip, and it is the most valuable: a job that has silently stopped never
  reports its own failure. Passing the schedule as `monitorConfig.schedule` lets
  Sentry alert on a *missing* check-in.

Keep the comparison logic pure (`(previous, current) => findings`) and unit-test
the policy exhaustively; keep the counting and the doc write in a thin wrapper an
emulator test can drive. Known limitation worth writing down: run-to-run
comparison catches sudden loss, not a slow bleed of a few documents a day — which
is the right trade, because accidents and bad deploys are sudden.

This is an operator signal, not a UI feature. "Entries fell 40%" is not something
a user in the app can act on.
