# The app guides

What was learned building the Sabeel apps that is true in all of them. In an
app this folder is `node_modules/@sabeel-institute/ci-tools/docs/`, at the
version the app has; the latest is
[on GitHub](https://github.com/Sabeel-Institute/ci-tools/tree/main/docs).

**Read the one file for the job, not the folder.** Entries are headed by what
you see going wrong, so search the headings first:

```sh
grep -n '^## ' node_modules/@sabeel-institute/ci-tools/docs/stack/*.md | grep -i <word>
```

An entry that names another in quotes means its heading: search for it.

## The stack: Expo, react-native-web, Firebase

Each entry is symptom, cause, fix. The symptom usually points away from the
cause; that is why each one cost a day.

| Read | When |
|---|---|
| [stack/how-it-fools-you.md](stack/how-it-fools-you.md) | **Before** any debugging session, and before saying something works |
| [stack/sign-in.md](stack/sign-in.md) | Google or password sign-in fails, `DEVELOPER_ERROR`, a new account, roles and claims |
| [stack/functions.md](stack/functions.md) | A callable hangs, says "internal" or 403, a deploy or Cloud Build fails, a trigger misbehaves |
| [stack/data.md](stack/data.md) | Firestore queries, indexes, security rules, live queries, offline writes, a migration |
| [stack/files.md](stack/files.md) | Uploading, downloading, opening, sharing or storing files |
| [stack/audio-and-video.md](stack/audio-and-video.md) | Playing or measuring media, background audio, signed links |
| [stack/layout.md](stack/layout.md) | A screen looks wrong, blank or clipped, on one platform or width |
| [stack/touch-and-keyboard.md](stack/touch-and-keyboard.md) | A tap, drag, popover or the keyboard misbehaves; double taps |
| [stack/rich-text.md](stack/rich-text.md) | The editors: Lexical and react-native-enriched-html |
| [stack/push.md](stack/push.md) | Notifications on phones: tokens, channels, icons, taps, permission |
| [stack/web-push.md](stack/web-push.md) | Notifications in a browser |
| [stack/builds.md](stack/builds.md) | A change does not show, Metro, config plugins, Android and release builds, versions |
| [stack/ios.md](stack/ios.md) | iPhone builds, signing, pods, the simulator |
| [stack/errors-and-sentry.md](stack/errors-and-sentry.md) | Reporting errors, source maps, what people see when something fails |
| [stack/emulators.md](stack/emulators.md) | The Firebase emulators: ports, leftovers, seeds, stale code |
| [stack/tests.md](stack/tests.md) | Before writing a test: how one passes while the code is wrong |
| [stack/browser-tests.md](stack/browser-tests.md) | Playwright: waits, selectors, what it does silently |
| [stack/device-tests.md](stack/device-tests.md) | Trying something on an Android emulator or iPhone simulator |
| [stack/backups.md](stack/backups.md) | Backing up and restoring Firestore |
| [stack/new-machine.md](stack/new-machine.md) | Setting up a computer; signing the CLIs in from a phone |

The scripts these files name as `tools/…` are in this package's
[`tools/`](../tools/).

## The stores

| Read | When |
|---|---|
| [stores/decisions.md](stores/decisions.md) | **Before** changing sign-in, accounts, what people can post, privacy or signing |
| [stores/submitting.md](stores/submitting.md) | Submitting to a store, or answering its questions |

## Adding an entry

In the same batch as the fix, by pull request here, and then the app's pin
moves.

- **Would it be true for a different company on the same stack?** Then it goes
  here. A rule of one app goes in that app's `docs/`.
- **Only what cost real time.** No advice about what might go wrong.
- **Head it with the symptom**, as somebody meets it. Then a line or two of
  cause, and the fix as a command, a setting or a code block. Leave out the
  investigation. Say when steps have an order.
- **This repository is public.** `<project>` in place of a project's id; no
  people, no data, no keys.
- A file past 25 KB is split: an agent reads a file whole.
