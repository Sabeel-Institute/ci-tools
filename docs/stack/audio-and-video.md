# Audio and video

## Probe uploaded media on the server, from ranged reads
Checking that an uploaded file will actually play (an iPhone's HEVC video in a
QuickTime container is the usual surprise) and reading its real length can
both happen server-side without downloading it: `music-metadata`'s
`parseFromTokenizer` over `@tokenizer/range`, with a two-method range client
around the S3 SDK's ranged `GetObject`. An MP4 whose index sits at the END of
a 200 MB file costs well under a megabyte of reads. Codecs it has no name for
come back as the fourcc in angle brackets (`<avc1>`, `<hvc1>`, `<vp09>`), audio
tracks marked as such.

- **Do not pass the MIME type.** The parser picks its format from the hint
  before looking at the bytes, so a WAV labelled `video/mp4` is read as a
  broken MP4. The declared type is the uploader's claim; the bytes are the
  question.
- **Both packages are ESM-only.** A Cloud Functions codebase compiled to
  CommonJS can still `require` them on Node 22.12+ (`require(esm)`), but
  check it under the deployed runtime's major (`npx -y node@22 -e
  "require('./lib/x.js')"`), because one failed top-level `require` takes down
  every function in the bundle at cold start.
- **A committed functions lockfile must gain them too**, or Cloud Build's
  `npm ci` rejects the pair ([functions.md](functions.md), "Cannot read
  properties of null"). Regenerate it
  from the old lockfile plus the new `package.json`, so the other dependencies
  keep the versions the tests ran against.
- A file format with no length in its headers (raw ADTS `.aac`) needs a scan
  of the whole file to get one; refusing it is simpler than scanning.

The server-read length can then replace the one the client measured, which
removes the per-platform duration seam below from the upload path.

## Reading media duration is itself a platform seam
To show a duration / draw a scrubber you need the media's length. Web decodes it
from an `<audio>`/`<video>` element plus `URL.createObjectURL(blob)`; **native
has neither of those APIs.** Use the audio library instead
(`createAudioPlayer({ uri })` + a `playbackStatusUpdate` listener reading
`status.duration`), which reports nothing until the media loads — so resolve on
the first status carrying a finite, positive duration, with a timeout fallback
that reads `player.duration` once more before giving up. Resolve `null` on
failure, never throw: a weird file must not block an otherwise-fine upload.

**The trap is what a null duration does downstream.** If a player derives its
scrubber range, remaining-time and listened-% from a STORED duration, a `null`
one does not just hide a label — it breaks the transport (0-length scrubber,
`-0:00`, a stuck progress bar) while the audio still plays. So capture duration
at UPLOAD on *every* platform and store it, rather than leaving it null on the
platform whose browser API is missing. Verify by PLAYING a file uploaded from
each platform — not by reading the list label, which looks fine either way.

## Long media: don't proxy through a function, don't hand out non-expiring URLs
Two independent rules that both bite only in production:
- **Streaming bytes through a callable dies on the function timeout.** A
  multi-hour file outlives the max function runtime, so playback stalls partway.
  Stream from Storage directly; never proxy the bytes through a function.
- **`getDownloadURL()` mints a token that NEVER expires.** If a leaked link must
  eventually stop working, that token is the one thing that rules it out. Mint a
  short-TTL **signed URL** from a callable that has already checked authorization,
  and re-mint it before expiry. Note an expired GCS signed URL returns **HTTP 400
  `ExpiredToken`, not 403** — a retry handler keyed on 403 will sail right past it.

## One engine for audio and video: expo-video, and what it does differently
expo-video plays an M4A with no picture, in the background, with lock-screen
controls, so audio and video need not be two engines competing for one
foreground service and one media session. Measured on an API 35 AVD against
signed R2 URLs: a seek two hours fifty minutes into a file in 50 ms, a swap
between a video and its audio at the same second in 165 ms, memory flat over
ten minutes. Moving to it:
- **A spurious `playToEnd` before the first source.** A player created with
  no source reports the end of that nothing on its first load. Count ends only
  once a source has loaded, or "the lecture ended" fires at the start.
- **`replaceAsync` carries on playing if the player was playing.** Pause
  before a swap that should not play; pass the flag through for the one that
  should (a version switch).
- **`audioMixingMode = 'doNotMix'` works on Android**, though documented as
  iOS-only: it requests `AUDIOFOCUS_GAIN`. Without it the default mixes.
- **Lock-screen title and artist travel in the source** (`{ uri, metadata }`),
  so there is no activation call to race.
- **Bare workflow: the manifest by hand.** The plugin's playback service
  (`expo.modules.video.playbackService.ExpoVideoPlaybackService`,
  `foregroundServiceType="mediaPlayback"`) and
  `android:supportsPictureInPicture="true"` on the activity; keep the plugin
  options in `app.json` so a future prebuild agrees.
- **On the web, a `<video>` element resets `playbackRate` to 1 whenever `src`
  changes.** Reapply the rate after every swap. The element plays audio-only
  files too, and keeps playing when moved out of the document, so it can live
  in the playback session and be borrowed into the page by the player screen.

## Background audio plays through a phone call, or the lock screen has no title (expo-audio)
Three setup details, each of which fails quietly:
- **`interruptionMode: 'doNotMix'`** in `setAudioModeAsync`. The default,
  `mixWithOthers`, requests no audio focus: a long recording plays over other
  audio and through a call, and has no claim on the transport controls.
- **Pass the metadata in `setActiveForLockScreen(true, { title, artist })`.**
  `updateLockScreenMetadata` is a no-op until the player is active, and
  activation usually sits behind an awaited `setAudioModeAsync` that races your
  `load`. `dumpsys media_session` then shows `metadata: null`, and the controls
  sit over a blank title.
- **The media controls do not need `POST_NOTIFICATIONS`.** A MediaStyle
  notification bound to a media session is exempt (verified on API 35 with the
  permission denied). Asking for it on Play puts a system dialog in front of
  someone who has just pressed Play.

**An AVD can verify all of this without anyone listening:**
- `adb shell dumpsys media_session`: state, position, speed and metadata for
  your package.
- `adb shell dumpsys audio | grep AudioPlaybackConfiguration`: your uid at
  `state:started usage=USAGE_MEDIA`.
- `adb shell dumpsys activity services <package>`: `isForeground=true`.

The emulator ships with the lock screen disabled. Run
`adb shell locksettings set-disabled false`, then press power twice to reach the
real lock-screen controls; tap them and re-read the media session.

## Background audio: there must be AT MOST ONE player, and stop it before removing
Once you enable background playback (`setAudioModeAsync({ shouldPlayInBackground:
true })` + the foreground-service permissions), the audio player is kept alive by a foreground service — and two
things that are harmless in the foreground become orphaned-audio bugs:
- **`player.remove()` does NOT stop a playing background player.** Removing the
  object releases your handle, but a foreground-service player keeps producing
  sound. Teardown must **`pause()` first** (and drop the lock-screen session,
  e.g. `setActiveForLockScreen(false)`) *before* removing. A screen that unmounts
  without pausing leaves audio playing with no UI to stop it — and swiping the app
  away doesn't kill it either.
- **Nothing stops you creating a second player over the first.** If the player
  lives in a screen and navigation mounts the next screen before the previous
  one's cleanup runs (or a cleanup is skipped), you get two streams at once, and
  neither the lock-screen controls nor force-quitting can stop the orphan. Keep a
  **module-level single-player handle**: creating a player tears its predecessor
  down first, so at most one stream can ever exist. That guard is also the safety
  net for the missed-cleanup case the per-screen `useEffect` return can't cover.

Verify on an AVD with the `dumpsys` checks above. Exactly one media session and
one started player should belong to your uid after every navigation. A signed URL
from a local emulator names `127.0.0.1`, which on the AVD is the AVD itself. The
host is part of the signature, so forward the port instead of rewriting the URL:
`adb reverse tcp:<port> tcp:<port>`.

## Two players in one app play over each other
Audio focus is arbitrated between APPS: expo-video holds one focus request for
the whole app, so a second player (a clip on a detail screen while a lecture
plays on in a docked bar) starts with the first still going, `doNotMix` or not.
A browser plays two media elements together the same way. Keep the rule in the
app: every player reports when it STARTS, and whatever started before it is
paused.

```ts
export interface Sound { pause: () => void }   // one object per player
let sounding: Sound | null = null;
export function startedPlaying(s: Sound) {
  const before = sounding;
  sounding = s;
  if (before && before !== s) before.pause();
}
export function releasedSound(s: Sound) { if (sounding === s) sounding = null; }
```

Report from the engine's event (`playingChange`, a media element's `play`), not
your button: the lock screen, a headset and media keys start players too.
Release on teardown, or the next start pauses a released shared object, which
throws.

## An audio clip's native controls show only play and full screen
`nativeControls` on a short `VideoView` (a row-high clip) puts Media3's control
view in its minimal mode: no time, no seek bar, no speed. Draw your own row (a
button, a slider, the time, a speed toggle) over `useVideoPlayer` with no
`VideoView`; the player plays without a surface.

## A refreshed URL leaves an expo-video row saying "failed"
`useVideoPlayer(source)` builds a NEW player when the source changes, and
`useEvent(player, …)` keeps the old player's last value until the new one emits.
Build the player once and `replaceAsync` later sources (the speed survives).
Also: `status` reads `idle` after `playToEnd` and `loading` while rebuffering,
so gate a slider on "has been `readyToPlay` once"; at the end `play()` does
nothing until the position moves (seek to 0 first); the last `timeUpdate`
lands short of the end.
