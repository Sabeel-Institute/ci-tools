# ci-tools: working rules

Shared CI, release and device-test tooling for `Sabeel-Institute/lms`,
`sabeel-institute-kanban` and `sabeel-institute-time-tracker`, and the guides
the three share: the stack's traps and the stores (`docs/README.md`). Usage is
in `README.md`.

**This repository is PUBLIC**, like the three apps. No secrets, no real names,
no data. Identifiers already public in the apps (bundle ids, project ids) are
fine.

## Invariants

- **Scripts run at the app's root.** `bin/sabeel-ci.mjs` finds the directory
  holding `ci-tools.json` and runs the script there, with `CI_TOOLS` naming this
  package. Read app files by relative path; never `cd "$(dirname "$0")/.."`.
- **What differs between the apps lives in `ci-tools.json`,** declared in
  `lib/config.mjs`'s SCHEMA. Never branch on which app this is (no
  `root.endsWith('/lms')`, no `existsSync('scripts/<app-only>.mjs')`). An app
  that differs only by accident changes instead.
- **Ports come from `lib/ports.mjs` and the app's `emulators.base`.** No
  script here states an app's port. `free-emulator-ports` reaches no further
  than the app's suite ports and stops only processes working inside the
  checkout: the apps share one machine, and a wider sweep killed a sibling's
  emulator.
- **Scripts that run before `npm ci` use Node built-ins only,** and so does
  everything they import: `ci-platform` (with `build-aab`, `build-web` and
  theirs), `ci-play` and `publish-play`, `ci-hosting-smoke`, `ci-functions
  require-ci`, `ci-premerge prepare`, `check-release`, `testflight-check`,
  `docs-only`, the shell scripts. The release jobs never install the app's
  dependencies before verifying provenance; Publish Android and the device
  check never install them at all.
- **A production build never points at the emulators.** `build-web` and
  `build-aab` refuse while `EXPO_PUBLIC_USE_EMULATORS` is set in the shell or
  in an `app/.env*` file (`scripts/lib/emulator-flag.mjs`); `build-web
  --emulators` is the one way to build for them, and sets the flag itself.
- **The push tools run the app's own sender.** `check-push` and
  `send-test-push` load `functions/src/{fcm,apns,testPush}.ts` from source and
  `firebase-admin` from `functions/` (`scripts/lib/push.mjs`), never a copy
  here, and never print a key. Their tests stand fakes in for every service.
- **The version is written once, in `app/app.json`.** Android's versionCode
  and the iOS build number follow from it (`lib/version.mjs`); nothing else
  states one, and `check-app` refuses an app where something does.
- **Production is checked between deploys.** Google updates a running
  function's runtime with no deploy of ours, so the Health workflow calls
  every callable every 6 hours (`ci-functions health`) and checks that the
  live web app is CI's build (`ci-hosting-smoke --live`). A failed run is
  emailed and opens the `health` issue. It reads nothing private and changes
  nothing in production.
- **Releases go through pull requests.** `release` pushes only
  `release/v<version>` and opens its pull request; the owner merges it, and
  `release --ship`, run by the owner, creates the tag with the GitHub release.
- **Secrets are read only inside the `release-build` environment**
  (`scripts/lib/release-access.mjs`, held over the templates by the tests and
  over every app workflow by `check-app`), Deploy Web's Sentry upload
  included. Sentry's org and projects are public and live in `ci-tools.json`;
  its token travels in `BUILD_ENV`, never on a command line.
- **The fetch step (`workflows/partials/ci-tools.yml`) is a security boundary.**
  It takes the commit from the app's lockfile, refuses one that is not on this
  repository's `main`, and installs with `--ignore-scripts`. Release jobs fetch
  before they check out the build being released, so validators always come
  from main's pin.
- **A native build is reused only under the fingerprint of what it
  compiled.** Native's kept debug builds and Pre-merge's record of compiled
  release builds are keyed by `native-fingerprint`; a change to how either is
  built raises `RECIPES` there, and Pre-merge's gate accepts a skipped
  platform only on the fingerprint job's word. The version is left out of
  the fingerprint (`ExpoConfigVersions`): a release must reuse the builds its
  code ran on, and a native build never reads it in a way a flow can see.
- **The iPhone flows gate a release, not a merge.** They run on every main
  push, and `release --ship` refuses a commit whose `ios` job on main did not
  pass (`iphoneFlows`). A pull request owes them only for an iOS key not kept
  or with the `ios` label, and the `native` gate works that out from the same
  facts the `ios` job's condition reads: change one, change both
  (`docsOnly.test.mjs` runs the gate).
- **The flows have one version, for every phone.** On Linux they run through
  stand-ins for the Mac commands Maestro calls (`scripts/lib/x86sim/`, held
  to Maestro's own calls by `x86simStandIns.test.mjs`), never through flows
  or an interpreter of our own. A stand-in answers what Maestro calls and
  refuses the rest by name; when `install-maestro` moves to a new version,
  run `iphone-linux flows` once in an app.
- **A failed flow runs once more on its own, and only once.** `native-e2e`
  reads Maestro's JUnit report (`scripts/lib/maestro-report.mjs`) for the
  flows that failed or never ran; one that passes then is reported flaky,
  never hidden. A broken screen fails twice. Do not add retries inside a
  flow to the same end.
- **One phone at a time on the shared machine.** `emulator`, `iphone-linux
  start` and `films tts|asr` refuse beside what `scripts/lib/heavy.sh`
  finds, unless `--user-override`, which an agent passes only when the user
  asked for that in the conversation. A new command that boots a phone or
  loads a large model goes through the same check. README, "This machine".
- **Nothing heavy runs beside a newly booted iOS simulator.** It keeps a
  3-core CI Mac busy for about eleven minutes (load past 500, measured);
  the iOS job boots it first (`ios-boot`) and `native-e2e` waits for the
  load to fall under 60 before the emulators start. Every other place the
  boot was tried failed a seed, Maestro's driver or a callable.
- **A documentation-only pull request skips only what a document cannot
  affect,** and only on the word of the `changes` job (`docs-only`): a
  gate accepts a job skipped then and for no other reason. A release's own
  pull request (`release-only`: documentation and `app/app.json`'s version
  fields alone) skips Native's flows the same way. Quality always
  runs, because lint and unit tests read Markdown and the manual. Widen
  `DOCUMENTATION` only for files nothing builds, tests or ships.
- **Workflow files are rendered, never edited in an app.** `sabeel-ci workflows
  --check` (inside `check-app`) fails on drift.
- **Actions are named in whole templates only, at one version everywhere.**
  Dependabot reads `.github/workflows/` and `workflows/` but not a partial,
  and the apps leave `github-actions` out of their own Dependabot
  (`check-app`); `ciWorkflows.test.mjs` holds both. Their Dependabot also
  ignores every dependency in `/functions`, whose lock `sync-functions-lock`
  generates (`check-app`).
- **A run is found by its commit's check runs or by its id, never by a
  filtered listing.** `gh run list --commit/--status/--event` and
  `actions/workflows/<file>/runs?head_sha=…&status=…` trailed the runs by
  6 to 18 minutes and refused commits that had passed (#60).
  `scripts/lib/runs.mjs` (`commitRuns`) finds a commit's runs; a dispatch
  takes its run's id from the dispatch's own answer
  (`return_run_details`). Jobs that call it need `checks: read`.
- **`scripts/lib/` is shared code, not commands.** `sabeel-ci` runs only
  `scripts/*.{mjs,sh}`; `load-build-env.sh`, `ios-simulator.sh` and
  `heavy.sh` are sourced (`films` runs `heavy.sh`), `release-access.mjs`,
  `sentry.mjs`, `emulator-flag.mjs`, `ci-sdk.mjs`, `runs.mjs` and
  `maestro-report.mjs` are imported, and `render-manual.py` is run by
  `render-manual.sh`, and `lib/films/tts.py` and `asr_check.py` by
  `films`, all with `uv run --script` (their dependencies are pinned
  inline, PEP 723). Nothing before `npm ci` runs them.

- **The guides are for an app's agent, which reads one file at a time.**
  `docs/README.md` says which and when, and how to add an entry; a file stays
  under 25 KB, and every one is listed there (`agents.test.mjs`). They reach an
  app when its pin moves.
- **Every repository's instructions are one short `AGENTS.md`** and no
  `CLAUDE.md`, this one's too (`lib/agents.mjs` says why, `check-app` holds the
  apps to it).

## Tests

`npm test` (Vitest), `npm run lint:shell` (shellcheck), `npm run
lint:workflows` (actionlint over this repository's workflows and every
template as rendered). CI runs all three. A test about an app's own files
belongs in `check-app`, not here; tests here use fixtures and the templates.

## Commits

Same conventions as the apps: 50-character imperative subject, body wrapped at
70. `main` takes changes by pull request only, merged by the owner.
