# Uploads, downloads and Cloud Storage

Uploading files, streaming long audio/video, and reading media metadata each
hide a trap that only shows on device.

## Resumable-upload progress can exceed 100%
`uploadBytesResumable(...).on('state_changed', s => s.bytesTransferred / s.totalBytes)`
reads past `1.0` on React Native — ~140% seen — because the SDK re-sends a chunk
on a network hiccup and `bytesTransferred` climbs past `totalBytes`. The upload
itself is fine; only the number lies. **Clamp it:
`Math.min(1, bytesTransferred / totalBytes)`.** Web does not show this, so it
passes review on web and surfaces only when someone watches the bar on a phone.

## Going offline does NOT fail an upload — so you cannot test failure that way
`uploadBytesResumable` is *resumable*: drop the network mid-upload and it retries
and resumes when connectivity returns, finishing successfully (its retry budget
is minutes, not seconds). So "kill the network to test the failure path" is a
**false negative generator** — you conclude your error handling never ran when in
truth there was no error. To exercise a real failure, break something that does
not self-heal: block the *finalize/confirm* callable the client calls after the
bytes land (`page.route(... , r => r.abort())` in Playwright). That is also a
failure mode you genuinely have — bytes in Storage, no database record — so the
test is worth having for its own sake, and it fails fast instead of after the
retry budget.

## An upload still succeeds after you remove its `adb reverse`
OkHttp keeps the pooled connection, so a PUT can reuse it. Restart the app and
remove the rule before the transfer. Airplane mode never touches `adb reverse`.

## An upload SPANS the moment its database record starts existing
The usual safe ordering is: a callable creates the record and returns an id, the
client writes the object to Storage under that id, then a second callable
confirms it. That means a live listener on the record flips `null → set` **while
the upload is still running**. Anything rendered in a branch keyed on "does the
record exist" is therefore destroyed exactly when it is needed — most obviously
the progress bar, which unmounts the instant the upload starts, leaving the
"record exists but has no media" branch on screen: an error notice and a delete
button, for the entire duration of a perfectly healthy upload. **Own the upload
state above that branch**, and treat "exists but empty" as a normal, recoverable
state (mid-upload, failed, media removed) rather than an error. Related: give
that state a way *out* — if your API can clear the media for re-upload, the UI
must expose re-upload, or clearing it is a one-way door whose only escape is
deleting the record.

## Uploading a picked file on native: URI → Blob, not a File
A document/image picker on native returns a `file://` (or `content://`) **URI**;
the web `<input type=file>` hands you a `File`, which already IS a Blob. The
Storage SDK wants a Blob, so the two platforms cannot share the picker code —
put it behind a `.web` seam. On native, bridge the URI:
`const blob = await (await fetch(uri)).blob()` — React Native's Blob layer
resolves a local URI. If the picker returns a typeless blob, carry its declared
mime type or the upload records `application/octet-stream`:
`blob.slice(0, blob.size, mimeType)`.

**That bridge holds the WHOLE file in memory**, which is fine for a 30 MB audio
file and fatal for a multi-gigabyte video. For large files, never make a Blob
of the whole thing:

- pick with `copyToCacheDirectory: false` (expo-document-picker), or the picker
  copies the file into the app's cache first — doubling it on the device;
- read one slice at a time with expo-file-system's `File(uri).open()` →
  `FileHandle` (`handle.offset = start; handle.readBytes(length)`), which also
  opens `content://` URIs;
- send each slice with `expo/fetch`, which takes a `Uint8Array` body natively
  (type it `Uint8Array<ArrayBuffer>`; the DOM `BodyInit` rejects
  `ArrayBufferLike`);
- upload as S3 multipart with a pre-signed URL per part, so a dropped
  connection costs one part, and keep two or three parts in flight at most —
  each is a buffer in JS memory.

The web side is `File.slice(start, end)`, which is a view, not a copy.
Multipart write-once works differently from single-PUT write-once: the client
only ever holds part URLs for one upload id, the server completes it, and a
completed upload id refuses further parts — verify that last property against
the real bucket, not only a local stand-in.

## A client timestamp your cleanup keys on must be bounded server-side
Rules that accept `createdAt is number` are fine while the field is decoration.
The moment a scheduled sweep decides what to delete BY AGE, that field is a
control input: a document claiming to be from the year 3000 is never older than
the cutoff, so it and its bytes live forever. Bound it against `request.time`.
Bound only the UPPER side, and generously — a tight bound refuses a real person
whose device clock is merely wrong, trading a rare cost leak for a broken
feature.

And decide deliberately what the sweep does with a record it CANNOT age (missing
or malformed timestamp). Skipping looks safe and is the wrong answer: the record
is stuck in its half-finished state, so skipping keeps it forever.

## Cache a downloaded file under its ID, never its display name
Two attachments on one record can share a display name — auto-generated names
stamped to the minute collide constantly. Key the on-disk cache by name and the
second download overwrites the first, so opening the first shows the SECOND
file's contents under the first one's name. Key it by id and keep the extension.

## A progress bar can render perfectly and show nothing
Check the CONTRAST of the fill against its track, not just that both are theme
tokens. A soft-accent fill on an inset track measured 1.13:1 — invisible — so
the only feedback during an upload displayed nothing while the upload worked.
Non-text UI wants ≥3:1 (WCAG 1.4.11). If the label sits on the bar, it cannot be
legible on both the filled and unfilled halves at once, so move the label off
the bar and let the fill be a real colour.

## Sanitise client-side too, or the row renames itself
If the server normalises a user-supplied name and the client does not, the value
visibly CHANGES the moment the server writes it back — the file you attached as
`report".pdf` becomes `report_.pdf` under your cursor. Worse, if security rules
bound the field, an ordinary long name fails with a raw `permission-denied`
instead of a sentence. Run the same shared sanitiser on both sides: the server
because it is the boundary, the client so the result is never a surprise.

## Truncating a filename by slicing the front cuts the extension off
`name.slice(0, MAX)` on a long filename drops `.pdf`, and the extension is what
your UI shows as the file's kind and what some viewers sniff to pick a handler.
Shorten the STEM and keep the suffix.

## A MIME type from a client is a response header — match the grammar
A `contentType` you store on an object comes back as `Content-Type` on a
response. Checking "does it contain a slash" lets `application/pdf\r\nX: 1`
through unchanged, which is a header-injection shape. Match RFC 6838's token
grammar (`type/subtype`, restricted characters, bounded length) and discard
anything that does not fit rather than trying to repair it.

## Storage rules cannot read your database, and everything follows from that
Cloud Storage security rules have no `get()` into Firestore. If who-may-see-this
lives in a document — a membership array, an org id, a team — **the rule cannot
ask**. It can only reach the auth token.

The workable shape is: the DATABASE record is the upload's authorization. A
rules-checked write creates it, and the object goes to a path derived from ids
only that write could have produced. The Storage rule then only has to say "an
active account, write-once, under this size". Reads stay denied outright and
every download is a short-lived signed URL from a callable that re-checks
membership. Accept, and write down, the residual: someone who knows an id can
push bytes to a path they should not. They are unreadable, but they are billable.

## `allow write` in Storage rules includes DELETE — so write-once blocks cleanup
`allow write: if resource == null` is the standard write-once rule, and it also
silently means **the client can never delete the object**, because `resource` is
non-null on a delete. Any "on failure, undo what I just uploaded" path in the
client therefore deletes only the database record and leaves the bytes:
unreferenced, unreadable, invisible, and billed forever. Undo has to be a
server-side callable. And a retry must mint a NEW id — a second write to the same
path is refused, which surfaces as an alarming permission error on an ordinary
retry.

## Decide inline-vs-download on the OBJECT, not on the signed URL
`getSignedUrl` accepts `responseDisposition`/`responseType`, and they work — in
production only. The emulator serves objects through its own `?alt=media`
endpoint, which honours the object's STORED `contentType`/`contentDisposition`
and ignores query overrides. So the whole question of whether a PDF renders or
downloads, and whether the filename survives, is exercised by no local test.
Write both onto the object when you finalize the upload instead; then the
emulator and production serve identical headers and the behaviour is assertable.

Two things to get right while you are there. Non-ASCII filenames need RFC 6266
`filename*=UTF-8''<pct-encoded>` with an ASCII `filename="…"` fallback; a bare
quoted form cannot carry them. And **never serve attacker-supplied `text/html` or
`image/svg+xml` inline** — it executes script on the storage host's origin.
Normalise those to `application/octet-stream`.

## The emulator mints URLs against ITS OWN host, which is not the device's
A functions emulator building an object URL uses `127.0.0.1`. On an Android
emulator that address is the DEVICE, so the download fails with `Failed to
connect to /127.0.0.1:9199` — which reads as a broken feature and is pure
addressing. Rewrite the host client-side, **gated on emulator mode**: a real
signed URL covers its host in the signature, so rewriting one breaks it.

## Opening a file in the system viewer is three steps on Android, one on web
A browser takes a URL. Android will not: a viewer refuses a remote URL, and it
cannot read a `file://` path out of your sandbox. Download to your own cache,
convert with `FileSystem.getContentUriAsync` (Android-only, and only in
`expo-file-system/legacy`), then `IntentLauncher.startActivityAsync('android.intent.action.VIEW',
{ data: contentUri, flags: 1 })` — `flags: 1` is FLAG_GRANT_READ_URI_PERMISSION
and without it the viewer is handed a path it may not read.

You must also declare `<queries><intent><action android:name="android.intent.action.VIEW"/>
<data android:mimeType="*/*"/></intent></queries>`. On API 30+ package visibility
hides every handler otherwise, and the failure is silent — the tap does nothing
at all. `expo-intent-launcher` ships an empty manifest, so this cannot come from
the library. Fall back to the share sheet when nothing claims the type.

## `shareAsync` has ONE slot, and a duplicate tap is rejected outright
`expo-sharing` stores a single `pendingPromise`: set before the chooser starts,
cleared only when the activity result comes back. A second `shareAsync` while one
is outstanding throws `ERR_SHARING_IN_PROGRESS`, and the raw rejection reads
*"Call to function 'ExpoSharing.shareAsync' has been rejected. → Caused by:
Another share request is being processed now."* — a sentence about function calls,
shown to someone who tapped a PDF twice.

Match the **code**, not the message: expo infers `ERR_SHARING_IN_PROGRESS` from the
exception class name, so it survives a rewording upstream.

The real defect is upstream of the mutex. Opening is slow — mint a signed URL,
then download the whole file — and if the row does not change while that happens,
tapping again is the reasonable thing to do. Show the work on the row that was
tapped and stop accepting taps on it.

## On web, open the tab BEFORE you have the URL
Minting a signed URL is async. `await getUrl(); window.open(url)` is a
popup-blocker false negative: the browser sees a programmatic open with no
gesture behind it, blocks it silently, and nothing happens and nothing throws.
Open a blank tab synchronously in the click handler, then set its location when
the URL arrives. Do not pass `noopener` in the feature string — it makes
`window.open` return null, which is the handle you need; sever `tab.opener`
manually instead.

## A picker's `fileName` can be present and useless
An Android gallery reports a MediaStore id (`1000000089.png`) and the camera a
bare UUID. A "keep the name if there is one" fallback never fires, and a card
with three photos lists three identifiers nobody can tell apart. Treat a
purely-numeric or UUID-shaped basename as absent and generate something readable
with a timestamp.
