# Studio

Self-hosted remote recording. Everyone in a room is recorded locally in full
quality and uploaded while they talk, so you end up with one clean, time-aligned
track per person instead of a compressed call recording.

- **Live call:** LiveKit Cloud, bitrate-capped to 360p — it is a monitor, not the product.
- **Recording:** `MediaRecorder` on the same tracks at 1080p30 / 8 Mbps, chunked to IndexedDB, uploaded via R2 multipart.
- **Delivery:** `scripts/render.ts` aligns the tracks and writes per-person MP4 + WAV plus a grid `final.mp4`.

Chrome on macOS or Windows. Headphones required — see "Why headphones" below.

---

## Status

| Phase | Scope | State |
|---|---|---|
| 1 | Setup, Firebase auth, rooms, LiveKit call, browser gate, green room | **done** |
| 2 | Local recording, synced start/stop, IndexedDB chunks, download-to-disk | **done** |
| 3 | R2 multipart upload, crash recovery, progress, "safe to leave" | **done** |
| 4 | Clock offset, server-time stamps, countdown beep, segments, `/sessions` | **done** |
| 5 | ffmpeg render script: aligned tracks + grid video | **done** |
| 6 | Render polish: audio enhancement, frame background, labels | **done** |
| 7 | Per-person video backgrounds, live call only (LiveKit processors) | not started |

---

## Setup

Node 22 LTS (`nvm use`), then `npm install`.

### 1. LiveKit Cloud

1. Create a project on the free **Build** plan.
2. Settings → Keys → create a key pair.
3. Copy the project's `wss://` URL, key and secret into `NEXT_PUBLIC_LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`.

No dashboard tuning is needed — simulcast layers and bitrate caps are set in code
from `src/lib/capture-config.ts`.

### 2. Firebase

1. Create a project.
2. **Authentication → Sign-in method:** enable **Google** *and* **Anonymous**.
   Anonymous is not optional: guests type only a name, but they still need a real
   uid so the server can authorize their LiveKit tokens and upload URLs.
3. **Authentication → Settings → Authorized domains:** add `localhost` and
   **every domain you will sign in from**, including each Vercel domain
   (`<project>.vercel.app` and any custom domain).

   > Signing in from a domain that is not on this list fails with
   > `auth/unauthorized-domain`, and the Google popup closes without any visible
   > error on the page. Vercel preview deployments get a fresh random hostname
   > per deploy, so either add a stable preview alias and test against that, or
   > expect host sign-in to fail on one-off preview URLs. Guests are unaffected:
   > anonymous sign-in does not check the domain.
4. **Firestore:** create in production mode, region `eur3` (closest to DE/UK).
5. **Project settings → General → Your apps → Web:** copy the config into the
   five `NEXT_PUBLIC_FIREBASE_*` vars.
6. **Project settings → Service accounts → Generate new private key:** take
   `project_id`, `client_email` and `private_key` from the JSON into
   `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`.
   Keep the quotes and the literal `\n` sequences.
7. Deploy the rules **and the indexes**:
   ```bash
   npx firebase-tools deploy --only firestore --project <project-id>
   ```
   That reads [`firebase.json`](firebase.json) and applies both
   [`firestore.rules`](firestore.rules) and
   [`firestore.indexes.json`](firestore.indexes.json). To do it by hand instead,
   paste the rules into Firestore → Rules, and create the composite indexes
   under Firestore → Indexes:

   | Collection | Fields |
   |---|---|
   | `rooms` | `hostUid` ascending, `createdAt` descending |
   | `sessions` | `hostUid` ascending, `createdAtServer` descending |

   The `rooms` index backs "Your rooms" on the home page. The `sessions` one is
   not used until Phase 4; creating it now avoids hitting the same wall later.

### 3. Cloudflare R2 (needed from Phase 3, worth doing now)

1. R2 → **Create bucket** `studio-recordings`, location hint EU.
2. R2 → **Manage API tokens** → Create token, permission **Object Read & Write**,
   scoped to that bucket. Copy the Access Key ID, Secret Access Key and your
   Account ID into `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`.
   The S3 endpoint is derived as `https://<account-id>.r2.cloudflarestorage.com`.
3. Bucket → Settings → **CORS policy:** paste [`r2-cors.json`](r2-cors.json),
   editing the origins to match your domains.
   **`ExposeHeaders: ["ETag"]` is mandatory** — browser multipart uploads are
   impossible without reading the ETag of each part.
4. Bucket → Settings → **Object lifecycle rules:** add the rule in
   [`r2-lifecycle.json`](r2-lifecycle.json), which aborts incomplete multipart
   uploads after 7 days so crashed sessions do not accumulate billable parts.

R2 CORS does not support wildcards inside a hostname, so add each deploy origin
you actually test against. Preview deployments get random URLs; use a stable
alias for testing uploads.

### 4. Vercel

Import the repo and paste every variable from `.env.local.example` into both
Preview and Production. `engines.node` pins the runtime to Node 22.

### 5. Local

```bash
cp .env.local.example .env.local   # then fill it in
npm run dev
```

---

## Access model

A room link is the capability. The id is 22 characters of a 31-character
alphabet (~109 bits), so links are unguessable, and Firestore rules enforce a
minimum length on creation so no client can talk the server into a short or
sequential id.

[`firestore.rules`](firestore.rules) splits `get` from `list` deliberately:
reading one room you already know the id of is open to any signed-in user,
while *querying* rooms, sessions or tracks is constrained to your own
documents. Collection group queries are denied by omission — no rule is written
against a recursive wildcard — which is what blocks a cross-room
`collectionGroup('participants')` or `collectionGroup('tracks')`. Session and
track documents carry a denormalized `hostUid` (and sessions a
`participantUids` array) so those rules need no document lookups.

---

## Capture policy

**Resolution is a ceiling, not a target.** We ask for up to 1920×1080 with
`ideal` constraints and record whatever the camera actually hands over. Testing
found both a Mac and a Windows webcam settling at 1280×720, which is simply what
those cameras do; `exact` constraints would have failed the capture instead of
fixing it. The green room shows "Ceiling" and "Recording at" side by side, the
capture report is stored on every track, and 720p is reported as information
rather than dressed up as a fault. Below 720p is a genuine warning.

**Bitrate follows the real resolution**, because upload bandwidth is the
scarcest resource in this design and 8 Mbps of 720p buys nothing:

| Capture height | Video bitrate |
|---|---|
| 1080p and up | 8 Mbps |
| 720p | 5 Mbps |
| 480p | 2.5 Mbps |
| below | 1.2 Mbps |

**Frame rate is measured, never required.** A webcam in dim light lengthens its
exposure and drops to 15–24 fps; constraining it would fail the capture rather
than fix the light. `getSettings().frameRate` is sampled every second for the
whole recording, logged every ten seconds, and stored on the track as an
average and a minimum. Below 25 fps the person gets a warning with the actual
remedy (more light, and turn off "low light compensation" in camera settings),
the host sees who is affected, and the render step converts whatever arrived to
constant 30 fps.

A frame-rate dip is **not** treated as resolution drift. An earlier version
flagged any change over 2 fps as drift, which would have reported a dim-light
webcam as corrupted footage. Only a change in pixel dimensions counts now.

**Audio ends up mono in the render step, not at capture.** Windows webcams
commonly ignore a mono request and hand over 2 channels; a Mac honours it.
Forcing `channelCount: {exact: 1}` would make `getUserMedia` reject outright on
a device that cannot do mono, which is a worse failure than stereo — it would
lock someone out of a session entirely. So we ask with `ideal`, record whatever
arrives, raise the Opus bitrate to 160 kbps when a device insists on stereo so
per-channel quality does not halve, store the real channel count on the track,
and downmix with `-ac 1` in the render step, which is already re-encoding audio
anyway. Cost: a little extra upload on stereo machines. Benefit: nobody is ever
blocked from recording by their webcam's channel layout.

---

## The part-size rule

R2 is stricter than S3 about multipart uploads, and it matters more than the
difference sounds.

S3 requires every part except the last to be **at least 5 MiB**. R2 requires
every part except the last to be **exactly the same size**:

```
InvalidPart: All non-trailing parts must have the same length.
```

`CompleteMultipartUpload` is the first call that sees all the part sizes
together, so every individual `PUT` succeeds and the upload is only rejected at
the very end. An hour-long session uploads happily and then fails on its last
request. That is the worst possible place to discover a framing bug, and it is
exactly where the first build discovered it.

So a recording is not uploaded as a sequence of chunks. It is treated as **one
byte stream** — the chunks concatenated in index order, which is the byte
sequence `MediaRecorder` would have produced as a single blob — and part N
covers bytes `[(N-1) × 8 MiB, N × 8 MiB)`. Chunk boundaries are irrelevant to
it: a chunk is split across two parts whenever the arithmetic says so, which in
practice is nearly always. Only the final part may be short.

Two consequences worth naming:

- **The resume point is a byte offset, never a chunk index.** A chunk index
  cannot express "half of chunk 41 is already in R2", and a resume that
  re-aligned to a chunk boundary would silently produce a differently-sized
  part — the same bug again, one reload later. Each stored chunk carries its
  own `byteOffset`, assigned inside the same transaction that appends it.

- **An upload with uneven parts cannot be repaired, only restarted.** On load,
  any upload whose recorded parts are not uniformly sized is abandoned
  server-side and re-sent from byte zero. That costs bandwidth, but nothing is
  at risk: the recording lives on the participant's own disk until R2 confirms
  the object, so a restart re-reads from a file that is already complete.

Three layers defend it: `npm run test:slicing` checks the arithmetic with no
network, `npm run check:r2` proves the rule is still real against the live
bucket, and `/api/upload/complete` rejects an uneven part list with a message
naming the offending part instead of passing it to R2 for an opaque refusal.

---

## Segments: a person is not a track

A participant whose browser crashes and rejoins records **twice** in one
session. Both recordings are theirs, both are real, and neither is the whole
of them. The data model calls each one a *segment*, and the unit everything
else works in is the participant.

Each track document therefore carries:

| Field | What it answers |
|---|---|
| `participantUid` + `segmentIndex` | which person, and in what order |
| `startedAtServer`, `firstFrameAtServer` | where the segment begins on the timeline |
| `endedAtServer`, `durationMs` | where it ends, hence where a gap starts |
| `sessionStartedAtServer` | the origin all of the above are measured from |
| `clockOffsetMs`, `clockUncertaintyMs` | how much to trust them |

`segmentIndex` is assigned server-side in the order recording actually began,
and ordering uses it rather than the timestamps — a participant whose clock is
badly wrong would otherwise have their segments shuffled by the very error
these fields exist to measure.

`endedAtServer` is when **recording** stopped, never when the upload finished.
Those can be a day apart for a crashed track resumed later, and the difference
would be reproduced faithfully by the render step as a very long freeze.

`lib/sessions/segments.ts` turns a session and its tracks into one timeline per
participant, with each segment's offset, the gap before it, and any impossible
overlap (which can only be clock error, so its size is reported rather than
hidden). The sessions page and the Phase 5 render script both call it, so they
cannot disagree about where anything goes.

**In Phase 5 this becomes one tile per person, not one per segment** — segments
placed at their own times, black and silence filling the gaps.

---

## Timing, and what the beep is actually for

Alignment rests on `lib/sync/clock.ts`. Eleven sequential round trips to
`/api/time`; for each, the offset is `serverTime + rtt/2 − t1`. The fastest
half are kept and their median taken, because a slow probe can only ever be
biased in one direction, so trimming the slow tail is not cherry-picking. The
bound on the result is half the fastest round trip, and that number is
displayed rather than hidden — Germany to a Vercel edge is 20–40 ms of round
trip, so roughly ±15 ms, against 33 ms for one frame at 30 fps.

The offset is re-measured every five minutes, when the network returns, when
the tab becomes visible, and whenever the wall clock jumps against
`performance.now()` — a laptop waking from sleep corrects its clock in one step,
and nothing else would notice.

**The beep cannot be an audio sync marker, and this is worth being plain
about.** The original plan had it as a backup reference every microphone would
hear. Headphones being a hard requirement makes that impossible: nobody's
microphone hears anyone's beep, including their own. What the beep still earns
its place for is telling everyone at the same instant that recording has
started, and giving each segment a precisely known moment — it is scheduled on
the audio clock, not from a timer, so it lands on time even while a
MediaRecorder is spinning up on the same thread.

So the clock offset is the alignment mechanism, with its stated error bar. For
anything finer, cross-talk is the natural reference: people respond to each
other, and speech overlap lines tracks up by ear far better than ±15 ms.

---

## The render script

```
npm run render -- <sessionId> [options]
```

Downloads every segment of a session from R2, aligns them, and writes:

```
renders/<sessionId>/
  tracks/<name>.mp4    one continuous H.264 + AAC track per PERSON
  tracks/<name>.wav    the same person's audio, mono PCM
  final.mp4            everyone in a grid, 1080p
  report.txt           durations, offsets, nudges and anything broken
```

| Option | What it does |
|---|---|
| `--out <dir>` | Where to write. Default `renders/<sessionId>`. |
| `--nudge "<name>=<ms>"` | Shift one person. Repeatable. See below. |
| `--fps <n>` | Output frame rate. Default 30. |
| `--height <n>` | Height of `final.mp4`. Default 1080; width follows at 16:9. |
| `--preset <name>` | x264 preset. Default `medium`. See "How long it takes". |
| `--crf <n>` | Quality, 0–51. Default 18. The grid uses two steps lighter. |
| `--hw` | Encode with Apple VideoToolbox. Falls back with a message. |
| `--enhance <level>` | `off`, `light` (default) or `strong`. See below. |
| `--lufs <n>` | Loudness target. Default −16. |
| `--rnnoise-model <p>` | A `.rnnn` model for `arnndn`. Without one, `afftdn`. |
| `--sample <dur>` | Render only this much, e.g. `30s`. For A/B-ing settings. |
| `--sample-at <time>` | Where the sample starts. Default a third into the session. |
| `--background <p\|#hex>` | Image or colour behind the grid. |
| `--cell-padding <px>` | Gap around each tile. Default 24. |
| `--corner-radius <px>` | Tile corner radius. Default 24. |
| `--labels` | Draw each person's name on their tile. |
| `--label-font <path>` | A TrueType font for the labels. |
| `--tracks-only` | Skip the grid. |
| `--purge` | Delete this session's objects from R2 afterwards. Asks first. |
| `--yes` | Do not ask before purging. |
| `--keep-downloads` | Keep the downloaded originals. |
| `--dry-run` | Print the plan and stop. Downloads nothing. |
| `--verbose` | Show ffmpeg's own output. |

### Resolution: tracks native, grid 1080p

Per-person tracks keep **each person's own recorded resolution**. Someone who
recorded at 720p gets a 720p track. These are the files you edit, and upscaling
them to 1080p invents detail that is not there while roughly tripling the file
size — on a real 8:41 session, 720p sources upscaled to 1080p came out at
544 MB and 822 MB.

Only `final.mp4` scales, because it has to fit everybody into one frame. So
`--height` and `--fps` shape the grid; they do not touch the separate tracks.

A person with several segments can have several resolutions, from a mid-session
drop or a different camera after rejoining. Their canvas is the largest of each
dimension, so nothing is ever downscaled and a smaller segment is letterboxed
into it. The sizes come from probing the downloaded files, not from the track
documents, which record what capture *asked* for.

### One track per person

The important word is *person*. A session can hold several segments from the
same participant — they crashed, they rejoined — and each is a separate object
in R2. They are **not** separate tiles. Each person gets one continuous track
with their segments at the times they were really recorded and black and
silence filling the time they were away.

Every output track is the same length and starts at the session's zero point,
so the whole set drops onto one editor timeline with nothing to align by hand.

### What decides where a segment sits

In order of preference: the segment's first captured frame, else its recorder
start, both converted to server time with that machine's measured clock offset.
Lengths come from the **file**, measured after download, not from the recorded
timestamps — a segment cut short by a crash never stamped its own end, and the
file is the only honest source for how much of it exists.

Two things can go wrong and both are handled by trimming rather than moving:

- **Overlap.** Two segments from one person that appear to overlap cannot
  really overlap, so the overlap is clock error. The later segment's head is
  trimmed. Moving it would push everything after it out of alignment.
- **A segment swallowed whole** by the previous one is dropped and named in
  the report.

### `--nudge`, for fixing one person by ear

```
npm run render -- <sessionId> --nudge "w1=+40ms"
```

The clock offset is good to roughly ±15 ms, which is under half a frame at 30
fps — but it is an estimate with an error bar, and some takes still read as
slightly off by eye. This shifts one participant's **whole track, segments and
gaps together**, on top of the measured offset, so using it cannot break their
internal structure: a two-segment track with an 80-second hole stays a
two-segment track with an 80-second hole, moved.

Positive moves them later. `ms`, plain milliseconds and `s` are all accepted.
Names are the slugs printed in the report and used in the object keys; a name
that matches nobody is an error rather than a silent no-op, because a typo that
nudged nobody would send you back to re-watch an unchanged render.

A negative nudge on somebody who starts at the session origin trims their head
instead of starting them before zero, and the time reappears as black at the
tail so the track stays exactly the plan length.

### Other choices worth knowing

- **Remux first.** Every file is stream-copied through ffmpeg with regenerated
  timestamps before anything trims or concatenates it. Files assembled from
  MediaRecorder chunks — especially ones cut short by a crash — can carry a
  damaged index and timestamps that do not start at zero, and trimming such a
  file misaligns it silently.
- **Constant 30 fps** via an `fps=30` filter, never `-r` on the input. Cameras
  deliver 15–24 fps in dim light, and `-r` on an input reinterprets timestamps
  instead of retiming frames, which speeds the person up or slows them down.
- **Mono downmix** with `-ac 1`. Windows webcams ignore a mono capture request,
  so channel count is normalised here rather than at capture — forcing
  `channelCount: {exact: 1}` makes `getUserMedia` reject outright and locks
  that person out of the session entirely.
- **Letterbox, never stretch.** A camera that delivered 4:3, or dropped
  resolution mid-session, is padded into the frame.
- **`amix ... normalize=0`** on the grid. The default divides every input by
  the number of inputs, which makes a six-person mix quiet enough to sound
  broken.
- **Grid shapes:** 2 side by side, 3 across, 4 square, 5 and 6 in a 3×2 — five
  people leave one cell black, because `xstack` wants a rectangle.

### How long it takes

Measured on an Apple-silicon Mac, encoding real 1080p30 webcam footage at
crf 18:

| `--preset` | Encode speed | Size per 30 s |
|---|---|---|
| `medium` (default) | ~0.8× real time | 32 MB |
| `fast` | ~0.6× real time | 33 MB |
| `veryfast` | ~0.27× real time | 29 MB |

That is per track, and the grid is another pass. A real two-person session of
8:41 took about 25 minutes end to end including the downloads. Scale that up:
four people talking for an hour is most of an afternoon at `medium`, and a bit
over an hour at `veryfast`.

The default is `medium` because these are editing masters and the encode
happens once. If you are iterating — checking alignment, trying a `--nudge` —
use `--preset veryfast` and switch back for the keeper. At crf 18 from an
8 Mbps webcam source the difference is not something you will see in an edit.

### `--hw`: encode on the media engine

```
npm run render -- <sessionId> --hw
```

Uses `h264_videotoolbox` — Apple's hardware encoder — instead of libx264. It is
dramatically faster and barely touches the CPU, at a quality libx264 would beat
for the same file size. For webcam sources that is usually a trade worth making.

`--crf` still works: the value is mapped onto VideoToolbox's 1–100 quality
scale, which runs the other way. It is a mapping, not an equivalence — the same
number will not produce the same file size under both encoders.

Availability is settled **before** anything is downloaded, by listing the
encoders and then running a fifth of a second of real encoding. Being listed is
not the same as working: ffmpeg ships the encoder on every mac but it can still
fail inside a VM. If it is not usable, the run says why and continues on
libx264 rather than stopping:

```
--hw requested but unavailable: a trial encode failed: ...
Falling back to libx264 at preset medium. The render will still finish, it will
just take longer.
```

On a non-mac it says so plainly and falls back.

`npm run test:render:ffmpeg` renders the same session both ways and checks that
the hardware output is H.264 at the same resolution and length — and that every
gap is still silent at the same place, because an encoder swap must not move
anything.

---

## Phase 6: polish

Everything in this section is **optional output**. The upload in R2 and the raw
`tracks/<name>.wav` are the record of what was said and nothing here writes over
them. That separation is deliberate: noise reduction and compression are
judgement calls that sound different on every voice and every room, and a
judgement call should never be the only copy you have.

### `--enhance off|light|strong`

Default is `light`. Per track, in this order:

1. **High-pass at 80 Hz.** Rumble, desk bumps and handling noise live below it.
   First, so neither of the next two stages wastes effort on them.
2. **Noise reduction.** RNNoise (`arnndn`) when a model is available, else
   spectral subtraction (`afftdn`). Before compression, so the compressor does
   not pull the noise floor up between words.
3. **Gentle compression** (`acompressor`), to even out someone drifting off-mic.
4. **Two-pass loudness normalisation** to −16 LUFS, true peak −1.5 dBTP. Last,
   so it measures what will actually be heard.

| | `light` | `strong` |
|---|---|---|
| Noise reduction | 10 dB, floor −40 | 20 dB, floor −30 |
| Compression | 3:1 above −18 dBFS | 4:1 above −20 dBFS |
| Makeup | ~+2.9 dB | ~+5.1 dB |

`light` is meant to be inaudible as processing. `strong` trades that for a
noisier room and **will** pump and smear sibilance on some voices — which is
what `--sample` is for.

Output goes to `tracks/<name>.enhanced.wav` and is what `final.mp4` uses. The
per-person `tracks/<name>.mp4` keeps its **raw** audio, so the mp4 stays an
honest reference and you choose which audio to pair with the picture in the
edit. A consequence worth knowing: with enhancement on, `final.mp4` does not
have the same audio as the `.mp4` tracks beside it.

**Why two passes.** `loudnorm` can only normalise accurately once it knows what
it is normalising: the first pass measures and writes nothing, the second
applies one known gain. A single pass rides the level as it goes, which on
speech means it pumps. Audio-only, so measuring twice is cheap next to the
video.

**The mix gets its own normalisation.** Each track is taken to −16 LUFS on its
own, so summing N of them lands about 10·log₁₀(N) dB hotter — four voices mix
to roughly −10 and can clip. The grid measures and normalises the finished mix
as its own programme, with a limiter behind it.

Measured on a real session, where the raw tracks were very quiet:

| | Raw | Enhanced |
|---|---|---|
| `w1.wav` | −53.5 LUFS | −16.07 LUFS |
| `gideon-akinlotan.wav` | −48.2 LUFS | −16.00 LUFS |
| `final.mp4` mix | — | −16.01 LUFS |

That is a 32–37 dB lift, which is a lot of gain to put on anything. At that
level the noise reduction is doing real work and you should listen to a sample
before trusting an hour of it.

### Speech gating, and a ceiling on the gain

`loudnorm` will lift anything to the target, including a track with no speech
in it. A track of nothing but room noise measures around **−60 LUFS**, so
normalising it to −16 applies about **+45 dB** — and the participant who said
least arrives in the mix as a wall of amplified hiss, louder than the people
who actually spoke. Their microphone has effectively become a second room mic
for everybody else's audio.

Two independent defences, because each covers a case the other does not.

**Measure on speech only.** The measuring pass runs `silenceremove` before
`loudnorm`, so the gain is set by how loud the person actually talks rather
than by the average of their voice and the forty minutes of silence around it.
`silencedetect` rides along in the same chain — it changes nothing and only
logs — so the speech duration comes back without a second trip through the
audio. The gate is only ever in the *measuring* pass: the track that gets
written keeps every sample, because these are editing masters and a gate that
guessed wrong would have thrown the evidence away.

**Cap the gain anyway**, at `--max-gain` (default 20 dB). If the gate is fooled
— a noisy room, a fan, a television — the cap still stands between that and the
mix.

If no speech is found at all, the track is cleaned but **not normalised**: it
stays at the level it was recorded. There is nothing to normalise towards, and
lifting room noise to a speech target is the exact failure this is here to
prevent. `--speech-gate` moves the threshold (default −40 dBFS) if somebody
genuinely spoke that quietly.

#### The cap cannot go through loudnorm

The obvious implementation is to hand `loudnorm` a `measured_I` of
(target − cap), since its linear gain is (target − measured_I). **That does not
work.** loudnorm analyses the audio itself, notices the declared measurement
disagrees with what it is hearing, and quietly falls back to dynamic
normalisation — which takes the track to the target anyway. Measured on a
−58 LUFS tone that was supposed to be capped at +20 dB, it arrived at
**−16.05**: the cap had done nothing at all.

So a capped track is lifted by an explicit `volume` with an `alimiter` behind
it, and loudnorm is left out of that path. `level=false` on the limiter matters
more than it looks: it auto-levels by default, which would quietly make up the
gain the cap had just taken away.

#### In the report

```
*** NO SPEECH DETECTED above -40 dBFS. The track was cleaned but NOT
    normalised: it stays at the level it was recorded.
*** GAIN CAPPED: speech measured -62.0 LUFS and wanted +46.0 dB; applied +20.0 dB.
*** LITTLE SPEECH: only 0:08.400 of this track is above the gate, so its
    level was set from very little evidence.
```

Both unusual outcomes get a `***` marker, because both mean the track in
`final.mp4` is not where the loudness target says it should be — and finding
that out by ear halfway through an edit is expensive.

### RNNoise

`arnndn` is better than spectral subtraction on fan noise, room tone and a
fridge two rooms away — but ffmpeg ships the filter with **no model**, and a
`.rnnn` file has to come from somewhere else. The script looks for
`models/sh.rnnn` (then `bd`, `cb`, `mp`) or whatever `--rnnoise-model` points
at, validates it by running it, and falls back to `afftdn` with a note if there
is nothing usable. Models come from the `rnnoise-models` collections published
alongside RNNoise; drop one in `models/` and it is picked up.

### `--sample`, for A/B-ing by ear

```
npm run render -- <sessionId> --sample 30s --enhance strong
```

Renders thirty seconds instead of an hour. The window is applied **identically
to every participant**, so everyone stays in sync inside it — slice each person
separately and you would be comparing two different moments.

The default start is a third of the way in, not the beginning: the opening of a
session is the countdown, people settling, and somebody asking whether it is
recording. It is deterministic, so two renders of the same session sample the
same seconds and can actually be compared. `--sample-at 4m30s` to choose.

**One caveat.** Loudness measured over thirty seconds is not loudness measured
over an hour, so a sample tells you what the *chain* sounds like, not what the
final level will be. And `--purge` is refused with `--sample`, since deleting
the originals after rendering a few seconds of them is not something any
combination of flags should quietly do.

### `--background`

```
npm run render -- <sessionId> --background art/backdrop.jpg --labels
```

An image is scaled to cover 1920×1080 and cropped, so it fills the frame
whatever shape it arrived in; `#rrggbb` gives a flat colour instead. Tiles are
inset by `--cell-padding` and get rounded corners.

ffmpeg has no rounded-corner filter. Building the shape with `geq` per frame
would work and would also be the slowest thing in the render, since `geq`
evaluates an expression for every pixel of every frame. Instead the shape is
drawn **once** into a greyscale mask (`cell-mask.png`) and merged into each tile
with `alphamerge`.

With a background the grid is composited with `overlay` rather than `xstack`,
because `xstack` cannot blend alpha. That is real per-frame work that the plain
path does not do, so expect the grid pass to be slower — and with `--hw` the
filter graph, not the encoder, becomes the bottleneck.

### `--layout fill|fit`

Two 16:9 tracks cannot tile a 16:9 frame. Side by side, each cell is 960×1080 —
taller than it is wide — so something has to give.

| | |
|---|---|
| `fill` *(default)* | Crop each tile to its cell, centred. The frame is full of picture; the sides of each shot are lost. |
| `fit` | Keep the whole shot, letterboxed. Nothing is cropped; there are bars. |

The first version only did `fit`, and the bars were black. Two things changed:

- **The bars are the frame colour**, `#101014`, not black. Black reads as a
  broken video rather than a deliberate frame.
- **With `--background`, the backdrop shows around the picture.** That needs
  more than padding: a padded tile is a rectangle of flat colour that hides the
  backdrop behind it. So under `fit` a tile occupies only the rectangle its own
  picture fills, and its rounded-corner mask is cut to that rectangle rather
  than to the cell — otherwise the corners would be rounded around the black
  bars instead of around the shot.

Tiles therefore carry their own `width` and `height`, and those fields are
**required** rather than optional. They were optional once and the render
script simply never passed them: every fitted tile fell back to its whole cell,
so the bars sat *inside* the rounded corners and hid the background instead of
letting it through. The end-to-end test passed the whole time, because the test
built its tiles by hand and supplied what the real caller had forgotten.

This is why masks are built per tile. Under `fill` they are all the same and
one is drawn and reused; under `fit`, two people recording at different
resolutions genuinely need different ones.

The same choice applies to 3–6 person grids, and labels follow the picture, not
the cell, so a name always sits on the shot.

### `--labels`

Names are drawn **in Node**, as small transparent PNGs, and composited by
ffmpeg with `overlay` — a filter every build has.

The first version used ffmpeg's `drawtext`, which needs a freetype-enabled
build. The ffmpeg on this machine is not one, and that turns out not to be an
unusual way for an ffmpeg to arrive: an optional nicety could take the whole
render down on a laptop that had rendered fine the week before. Drawing them
here removes the dependency entirely.

Bundling the font — **Inter SemiBold**, SIL OFL 1.1, in
[`assets/fonts/`](assets/fonts/) — has a second benefit beyond not needing
freetype: a name is laid out identically on every machine, instead of resolving
to whatever the local fontconfig thought `sans` meant that day. Override it
with `--label-font /path/to/Font.ttf` if you want a different one.

Three details that are not obvious:

- **One overlay per label, not one full-frame composite.** `overlay` only
  touches the rectangle it is given, so a dozen 200×50 pills cost a fraction of
  one 1920×1080 alpha composite per frame.
- **Height comes from the font's metrics, not the string's.** Measuring the
  string looks more precise and is wrong: "Alex" has no descender and "Greg"
  does, so every tile would get a label of a different height sitting at a
  different distance from the bottom of the frame.
- **Long names are truncated by measured width**, not character count.
  "Wilhelmina" and "lillian" have the same number of letters and nothing like
  the same width.

Labels sit bottom-left of each tile and are clamped to it, so an over-long name
can never run across a neighbour's face. Sizes are fractions of the frame
height, so they stay readable if you ever render at 4K.

`--labels-engine drawtext` keeps the old path for builds that do have freetype.
It still checks **before anything is downloaded** and stops the run rather than
silently dropping the names.

### What is not here

Per-person video backgrounds — greenscreen replacement, blur — are **Phase 7**,
and belong to the live call only, through LiveKit track processors. Recordings
stay clean.

---

### Which ffmpeg

A shell with conda or another environment manager active can put a different,
usually minimal, ffmpeg first on `PATH`. The symptom is a filter mysteriously
missing. So the binary is chosen explicitly, in this order:

1. `--ffmpeg /path/to/ffmpeg`
2. `FFMPEG_PATH=/path/to/ffmpeg`
3. `/opt/homebrew/bin/ffmpeg` (or `/usr/local/bin/ffmpeg` on Intel), if present
4. whatever `PATH` says

`ffprobe` is taken from the **same directory** as the chosen `ffmpeg`. A 7.x
ffprobe reporting on a file a 9.x ffmpeg wrote is a class of mismatch nobody
wants to debug at midnight.

Every run says what it picked and what that build can do:

```
ffmpeg: /opt/homebrew/bin/ffmpeg (homebrew)
        9.0.2 · no drawtext · arnndn · loudnorm
```

That second line is worth reading before blaming the render. `no drawtext`
means `--labels` will refuse; `no arnndn` means `--enhance` falls back to
`afftdn`.

### Tests

`npm run test:media` checks the mic thresholds — both failure modes are
expensive, so the quiet warning, the headset patterns and the meter mapping all
have assertions.

`npm run test:render` checks the placement arithmetic: crash gaps, clock
overlap, nudges in both directions, truncated files, unusable segments.

`npm run test:render:ffmpeg` renders synthetic sources with real ffmpeg and
then **measures the output** — every planned gap must be silent and every
planned segment must not be. A filter graph that runs without error but places
somebody two seconds out produces a file that plays perfectly and is useless,
and only measuring the result catches it. Needs ffmpeg on your PATH.

`npm test` runs every offline suite: **444 assertions**, no network and no
ffmpeg. `npm run test:all` adds the ffmpeg one.

`npm run test:render` also draws real label PNGs, because a label that measures
correctly and comes out blank would pass every arithmetic assertion and ship a
video with no names on it.

For Phase 6 the end-to-end test goes further than checking that ffmpeg did not
error. It measures the enhanced track's loudness against the −16 LUFS target,
re-measures every gap to prove the audio chain moved nothing, and **samples
individual pixels** of the framed grid: the frame edge and the area outside a
tile's rounded corner must be the background colour, and the middle of a tile
must not be.

Labels get the same treatment: the band where the name should be is scanned in
the finished video **and in the same render without labels**, because a bright
pixel only proves a label arrived if the picture underneath was not already
bright there. On the last run that read `0 unlabelled -> 255 labelled`.

---

## "Storage is not marked persistent"

Expected, and not a problem. `navigator.storage.persist()` is not a prompt:
Chrome decides silently, granting it to sites that are installed, bookmarked,
or visited often, and refusing otherwise. A freshly-opened deployment is
refused every time, and there is nothing for the person to accept.

What it costs: IndexedDB stays in the "best effort" bucket, which Chrome may
evict **under genuine disk pressure**, least-recently-used origin first. Since
chunks are uploaded continuously while recording rather than at the end, the
window in which eviction could cost anything is small. Bookmarking the room
link is enough to get it granted on a machine that will be used again.

The panel says this rather than warning, because a scary message about a
condition nobody can act on just teaches people to ignore panels.

---

## Why headphones

The camera and mic tracks published to LiveKit are the *same* tracks
`MediaRecorder` writes locally. There is no way to have browser echo
cancellation for the live call and a clean track for the recording, so the
locked config turns `echoCancellation`, `noiseSuppression` and `autoGainControl`
all **off**. Clean tracks, but anyone on speakers gets bled into everyone
else's recording permanently. The green room makes confirming headphones a
condition of entry, and because AGC is off the mic meter shows clipping
explicitly — input level is yours to set at the interface.

---

## Two people, one name

Twice now this has cost a render, so it gets its own section.

**Nothing is ever keyed by display name.** A display name is typed by a guest,
is not unique, and is not under anyone's control. Downloads and intermediate
files are named `<slug>-<segmentIndex>-<trackId>`: the slug is there so the
downloads directory is readable, and the **track id** is what makes the name
unique, because it is unique by construction.

That was learned the hard way. Local files used to be `<slug>-<segmentIndex>`,
so two participants both called "Gideon Akinlotan" both resolved to
`gideon-akinlotan-0`. The second download silently overwrote the first, both
track ids were then mapped to that one file, and **every tile in the grid
rendered the same camera**. Five renders shipped before anyone noticed, and the
clue that should have given it away — two tracks with near-identical silence
patterns — got explained away as the two browsers hearing the same voice.

So the render now proves it rather than assuming it:

- Every downloaded object is **hashed**, and the report prints the R2 object
  key and sha256 behind each segment. Two participants showing the same hash
  means one of them is missing from a video that otherwise looks complete.
- `assertDistinctSources` stops the render on two conditions, because they
  fail differently: two track ids pointing at one **path** is a bug in the
  script, while two different paths holding identical **bytes** means the same
  recording reached R2 under two track ids. Neither should ever produce a grid.

```
    0:00.153  segment 0 for 3:05.531 · 106 MB
              from sessions/<id>/gideon-akinlotan-emvcpr2pxy9ezupg.mkv
              sha256 047b9b6ded10b29597e9648e799736495515d4ba1267bd9d5a2e5001360241b8
```

### Output names

A participant's slug is a file name (`tracks/<slug>.mp4`) and the name
`--nudge` addresses. Two guests called "Sam", or one person who joined from a
laptop and a phone, used to collide: the second track silently overwrote the
first, the grid showed the same person twice, and neither could be nudged.

The first keeps the bare slug and the rest are numbered in participant order —
`gideon-akinlotan`, `gideon-akinlotan-2` — so a session where nobody clashes is
completely unaffected. Display names are left alone; only the slug changes.

## Mic level, caught in the green room

AGC is off, which means nothing silently rescues an input set too low. The
first real session came back at about **−50 LUFS**. Nothing in the app said so
at the time, and by the time it showed up in a render the only repair left was
35 dB of gain applied to the room tone along with the voice.

So the green room meter is not decorative. It draws an explicit **target zone**
between −18 and −6 dBFS, a red zone below −30, and reports the loudest sample
it has heard in dBFS. The band on screen is computed from the same thresholds
the verdict uses, so what you aim at and what the app judges you on cannot
drift apart.

| Peak | Verdict |
|---|---|
| below −50 dBFS | nothing heard yet |
| below −30 dBFS | **"Your mic is very quiet."** |
| −30 to −18 | a little low |
| −18 to −6 | good |
| above −6 | hot |
| at or above -0.1 dBFS | clipping, which outranks everything |

Two decisions worth knowing:

- The verdict is judged on the **all-time peak of the session**, not a rolling
  one. A rolling peak dips in every pause, so the warning would flicker on and
  off while somebody breathes.
- It **refuses to judge before hearing 1.5 s of speech**. A warning that is
  usually wrong gets ignored on the day it is right.
- Clipping is decided by **either** a frame containing a full-scale sample
  **or** the session peak reaching -0.1 dBFS. The flag depends on an animation
  frame landing on the offending sample; the peak is a running maximum that
  cannot be missed once seen. A real session stored +13.8 dBFS and would have
  read merely "Hot" if only the flag had been consulted.

### The check before Join

The meter cannot warn about a microphone it has never heard, and nothing used
to ask. So the green room now asks for **three seconds of speech** — *"Say a
sentence to test your mic."* — with a progress bar and a visible **Skip**.

**Nothing is a hard block.** One cough should never lock somebody out of their
own session, and a person who knows their setup should not have to argue with
a meter. Clipping and too-quiet both show the problem and the fix, and the
button becomes *"Enter the studio anyway"*. Skipping releases Join at once but
does not hide a problem already found.

Clipping is reported **before** the three seconds are up. It is the one fault
that cannot be repaired, so waiting to mention it only means more of it.

During recording, repeated clipping — three events or more — shows a small
warning. Only clipping: being a little quiet is repairable afterwards and is
not worth a message on screen while somebody is presenting.

### Bluetooth headset microphones

Bluetooth cannot carry good playback and a microphone at the same time. Asking
for the mic drops the whole device into a call profile, and both directions
collapse to something like 16 kHz. The green room calls this out two ways: by
device name (AirPods, Hands-Free, Headset, Bluetooth, and the usual product
names), and by a **narrowband sample rate**, which is the giveaway when the name
says nothing useful.

The remedy deliberately does not say to take the headphones off — they are
mandatory here. It says to keep wearing them and pick the built-in or USB mic
as the *input*.

### It follows the recording

The peak is measured in `room-client`, not inside the meter, so one
`AnalyserNode` covers the green room **and** the whole session; a peak that
stopped being collected the moment somebody looked away from the meter would
not be worth storing.

It is stored — on the local track (IndexedDB v4), through `/api/upload/create`
to Firestore, and into the render plan — so `report.txt` ends a quiet
participant's entry with:

```
*** QUIET TRACK: microphone peaked at -42.0 dBFS, below -30. ***
```

### The recording outranks the meter

A track was once flagged as clipped on a browser reading of **+13.8 dBFS**.
The recording peaked at **−5.46 dBFS** and contained **not one saturated
sample** in three minutes. The flag was about to send somebody to change
system audio settings to fix a problem that did not exist.

So the render no longer takes the browser's word for it. It decodes each
written track and reports what is actually in it: how many samples are
saturated, how many separate events, and when they happened. A measurement
taken from a live stream through an `AnalyserNode` is a report about a moment;
the file is evidence.

```
  recorded audio peaks at -8.1 dBFS (8.1 dB of headroom), nothing clipped
  *** NOTE: the browser reported 13.8 dBFS but the recording peaks at -8.1 dBFS
      and has no saturated samples.
      Trust the recording. Do not change your input level on the strength of
      the browser figure.
```

Three things make the detector say something useful rather than something
alarming:

- **A lone sample at the ceiling is not clipping.** Clipping flattens the top
  of a waveform, so it appears as consecutive samples pinned there; the
  minimum run is 3.
- **Runs within 50 ms are one event.** A clipping voice saturates on most of a
  syllable, and counting every half-cycle would report thousands of events for
  one loud word.
- **The verdict decides the advice.** One short event is `isolated` — a knock,
  a cough, the mic being handled — and explicitly *not* a reason to change
  your gain. Four or more is `occasional`. One long event, or twenty, is
  `sustained` and means the level is wrong.

The browser figure was made robust too: the session peak is now the
**second-highest** frame reading rather than the highest. Discarding the
single loudest frame costs nothing real at sixty frames a second — a genuine
peak recurs — and it is exactly what stops one frame of nonsense defining a
whole session.

The other end is flagged too. A track that peaked at or above 0 dBFS was
clipped on the way in, and unlike a quiet track it cannot be repaired:

```
*** CLIPPED TRACK: microphone peaked at 13.8 dBFS, at or above full scale.
```

Tracks recorded before this existed migrate to `null`, not to a guessed number:
"never measured" must not read the same as "measured and silent". And someone
with several segments is judged on their **loudest**, so fixing your input
halfway through a session is not held against you afterwards.

---

## The browser gate

Three gates, in order, and the order matters:

1. **Platform.** Phones and tablets are blocked outright with "Please join from a
   laptop or desktop using Chrome", before any feature is probed. Phase 1
   testing found iOS Safari passing every capability check — it answers
   `MediaRecorder.isTypeSupported` affirmatively for a format it cannot usefully
   produce — and a phone could not do the job anyway. iPadOS sends a desktop
   macOS user agent on purpose, so it is caught by reported touch points, which
   no Mac has. On iOS every browser is WebKit, so Chrome there is blocked too.
2. **Engine.** Desktop Safari and Firefox are blocked by name, not by
   consequence, because `isTypeSupported` is not trustworthy enough to be the
   only thing between a guest and an unusable recording.
3. **Capability.** For everything Chromium-ish: eight feature checks, and an
   amber "untested" banner for non-Chrome Chromium (Edge, Brave, Arc all work).

---

## Testing Phase 1

Two machines are better than two windows, but two windows prove most of it.
Use a normal window and an incognito window so you get two Firebase identities.

### A. Browser gate

1. Open `http://localhost:3000` in **Safari** → full-page block, "Please use
   Google Chrome", listing what is missing.
2. Same in **Firefox** → blocked.
3. In **Chrome** → no block, no banner.
4. In **Edge, Brave or Arc** if you have one → *not* blocked; an amber
   "untested" banner above the page. That is the intended behaviour: those pass
   every capability check, and a UA containing "Chrome" proves nothing.

### B. Host sign-in and room creation

5. In Chrome, click **Continue with Google** and sign in.
6. Type a room name, click **Create room and enter** → you land on
   `/r/<22-char-id>` immediately. Creation does not wait on, or depend on, the
   room list query.
7. Go back to `/`. The room is listed under "Your rooms"; **Copy link** gives
   you `http://localhost:3000/r/<22-char-id>`.
8. Open Firestore in the console: `rooms/<id>` exists with your `hostUid`,
   the name, a `createdAt` timestamp and `activeSessionId: null`.
9. If the composite index is missing or still building, "Your rooms" shows an
   amber panel naming the index it needs, with a Retry button — creating and
   joining rooms keep working regardless.

### B2. Joining by link or id

10. Sign out, or open an incognito window. The **Join a room** panel is visible
    without signing in.
11. Paste the full `http://localhost:3000/r/<id>` link → Enter, or click Join →
    you land in the green room.
12. Paste just the bare `<id>` → same result.
13. Paste nonsense → an inline "That does not look like a room link or id."
    with no navigation.

### C. Green room

14. From the home page click **Open** on your room, or just stay on the room
    you landed in. Chrome asks for camera and microphone → allow.
15. You should see a mirrored preview, your device names in both pickers, and a
    moving mic meter when you speak.
16. Check the **Capture settings** panel:
    - Ceiling reads `up to 1920×1080 @ 30fps`.
    - "Recording at" shows what your camera actually gave. 1280×720 is normal
      and reported as information, not a fault; below 720p or under 25 fps is
      a warning with a remedy.
    - **Processing must read `AEC off · NS off · AGC off`.** If any says "on",
      stop and tell me: that means Chrome overrode the constraint on your
      hardware and the recordings would be degraded.
    - Recorder should read `video/x-matroska;codecs=avc1,opus` on a Mac.
      `video/webm;codecs=vp8,opus` means hardware H.264 was unavailable and we
      fell back — worth knowing, not a failure.
17. Switch camera or microphone in the pickers → preview and meter re-acquire on
    the new device, and the settings panel updates.
18. **Enter the studio** stays disabled until you have a name, a working
    preview, and the headphones box checked. The line under the button says
    which one is missing.
19. Shout into the mic → the meter turns red and says "Clipping".

### D. The live call

20. Check the headphones box, click **Enter the studio**.
21. Firestore: `rooms/<id>/participants/<your-uid>` now exists with
    `role: "host"` and a `capture` map recording what your hardware actually
    gave us.
22. Copy the room link into an **incognito** window (or a second machine).
    It should go straight to the green room without any sign-in — the guest is
    signed in anonymously behind the scenes.
23. Enter a guest name, confirm headphones, enter the studio.
24. Both windows should now show two tiles, with names, and audio flowing.
    **Wear headphones for this or you will get feedback** — AEC is off by design.
25. Speak in one window → that tile gets a green border in the other.
26. Click **Mute in call** → the other window's tile shows a "muted in call"
    badge and the participant list flips to "mic off".
27. **Leave** returns you to the green room with your devices still open.

### E. The published-vs-recorded split

28. In the studio, open DevTools → Console. You should see a line like
    `[studio] published recording source 1920x1080@30 | published ladder capped at 360p`.
29. Open `chrome://webrtc-internals`, find the outbound video stream, and
    confirm the sent resolution is **360p or less**, not 1080p. The 1080p stream
    exists only to feed the recorder in Phase 2.
30. The right-hand **Your recording source** panel should read
    `Settings stable: yes` for the whole session.
31. Now provoke the failure this guards against: with the studio open, launch
    Photo Booth or a Zoom test call and grab the same camera. You should get a
    red "Your camera changed resolution mid-session" banner, and the console
    logs the transition. Nothing is being recorded yet, so this is harmless
    now — in Phase 2 this is the check that proves a track is trustworthy.

### F. Cross-machine (optional, recommended before Phase 2)

`getUserMedia` needs a secure context, and a LAN IP over plain HTTP is not one.
Either deploy to Vercel and test against that URL, or run
`npx next dev --experimental-https` and accept the self-signed certificate on
both machines.

---

### What I would like to know from your run

- Did Processing read `AEC off · NS off · AGC off` on every machine, Mac and Windows?
- Which recorder mime type each machine selected.
- What each camera actually delivered, and at what frame rate.
- Whether `Settings stable` stayed `yes` across a full 10-minute call.

---

## Testing Phase 2

Nothing is uploaded yet. Recording is written to IndexedDB and saved to disk by
hand, which is the point: it isolates capture from the network.

Two machines with two Google accounts is the real test; one machine with a
normal and an incognito window proves most of it. **Wear headphones.**

### A. Recording together

1. Host and at least one guest enter the studio.
2. Host panel shows **Recording / idle** and a **Start recording everyone** button.
   Guests see no start button, just "The host controls recording".
3. Host clicks start. Within a second or so:
   - a pulsing red **REC** badge with a running timer appears at the top of
     **every** participant's screen, not just the host's;
   - every "Your local recording" panel flips to **recording** and the chunk
     counter starts climbing, one chunk roughly every 2 seconds;
   - the host's **Per person** list fills in with each participant's state,
     chunk count and bytes, updating every 3 seconds.
4. Firestore: `sessions/<id>` exists with `state: "recording"`, a numeric
   `startedAtServer`, and `participantUids` listing everyone. `rooms/<id>`
   now has `activeSessionId` pointing at it.
5. Record for about a minute. Check the console on each machine for
   `[recorder] started` with the mime type, resolution and bitrate, and
   `[recorder] first frame at …`.
6. **Mute yourself in the call** while recording. The chunk counter must keep
   climbing — muting is a call-only control, and your own track keeps your
   audio. (Verify it in the saved file afterwards.)
7. Host clicks **Stop recording everyone**. Everyone's REC badge disappears,
   state goes to **ready**, and `[recorder] stopped` logs chunk count, bytes
   and duration. `rooms/<id>.activeSessionId` is back to `null` and the session
   reads `state: "done"` with a `stoppedAtServer`.

### B. The resolution-stability check (point #1, verified against the bytes)

8. On each machine, click **Download** under "Saved on this machine". You get
   `<name>-<sessionId>-<trackId>.mkv` (or `.webm` on a machine that fell back).
9. Run the verifier over every downloaded file:
   ```bash
   npm run verify -- ~/Downloads/*.mkv
   ```
10. Each file must report **`resolution stable at 1920×1080 for all N frames`**
    and **PASS**. A `CHANGED n time(s)` result prints the timestamp of every
    switch, and the script exits non-zero.
11. Sanity-check the rest of its output: measured fps near 30, audio 48000 Hz,
    and a frame span close to how long you recorded. "duration absent" is
    expected and harmless — browser recordings have no container duration, and
    Phase 5 remuxes to fix it.
12. Now provoke a real failure. Start a new recording, and while it runs open
    Photo Booth or a Zoom test call to grab the same camera. You should see the
    red drift banner in the studio, the host's Per person row should show
    `n drift(s)`, and the saved track's local entry should list the drift.
    Download that file and run the verifier: it must **FAIL** and name the
    timestamp where the resolution changed. That is the whole point of the
    check — the live watcher and the file agree.

### C. A guest joining mid-recording

This is the late-join reconcile path, and it does not use the start packet at
all — a guest who was not in the room never received it.

13. Start recording with the host and one guest.
14. While recording, open the room link in a **third** window (a second
    incognito profile, or another machine) and join as a new guest.
15. That guest should begin recording **on its own**, within a second or two of
    entering the studio, with no action from the host:
    - its console logs `[recording] reconciling: session is live, starting locally`;
    - the REC badge appears with a timer starting from zero, since their track
      genuinely starts later;
    - the host's Per person list grows a row for them.
16. Firestore: `sessions/<id>.participantUids` now includes the late joiner's
    uid, added server-side by `/api/sessions/register`.
17. Host stops. The late joiner stops too, and their saved track is shorter
    than the others. That length difference is exactly what the Phase 5 render
    step pads out.
18. Download and verify the late joiner's file as well — it must PASS too.

### D. Crash safety

19. Start recording. After ~30 seconds, kill the tab hard (Chrome's Task
    Manager → End process, or quit Chrome entirely). Do **not** click stop.
20. Reopen the room and enter the studio. "Saved on this machine" lists the
    interrupted track with its chunk count and byte total intact.
21. Download it and run the verifier. It should PASS: a MediaRecorder file
    truncated at a chunk boundary is still a valid file, which is the entire
    reason chunks hit IndexedDB before anything else touches them.
22. Try to close the tab while recording, or with an unsaved track in the list.
    Chrome must show its "Leave site?" confirmation.
23. Check **Eviction-proof** in your local panel. It should read `yes`; Chrome
    grants persistent storage to sites you visit often and may refuse at first,
    in which case you get an amber warning instead of silence.

### E. Reconnect reconcile

24. While recording, turn Wi-Fi off on a guest machine for ~20 seconds, then
    back on. The local recorder must keep running throughout — it has no
    network dependency — and the chunk counter must not stall.
25. Have the host stop while that guest is still offline. When the guest
    reconnects, the room listener sees `activeSessionId: null` and stops that
    guest's recorder automatically, logging
    `[recording] reconciling: session ended, stopping locally`. They keep
    everything recorded up to that point.

### What I would like to know from your run

- Did the verifier PASS on every track from a full-length multi-person recording?
- Chunk counts and byte totals per machine — roughly 1 MB/s/person is expected
  at 8 Mbps, so a minute should be near 60 MB.
- Did the late joiner start recording by itself, and how long did it take?
- Did anyone's machine report drift during a normal session, with nothing else
  touching the camera?
- Does **Eviction-proof** read `yes` on each machine?

---

---

## Testing Phase 3

**Do the Cloudflare R2 setup first** — the R2 variables in `.env.local` are
still empty, so uploads cannot work until they are filled in. Then:

```bash
npm run check:r2
```

That does two real multipart round trips against your bucket under a
`_preflight/` key and cleans up after itself, uploading about 29 MiB in all.

- The first is the shape the uploader produces: three parts, two of them
  exactly 8 MiB and a short one at the end. Two full-size parts is the minimum
  that can show non-trailing parts being equal.
- The second deliberately sends **uneven** non-trailing parts and expects
  `CompleteMultipartUpload` to fail. See "The part-size rule" below.

It verifies credentials, path-style addressing and presigning. It cannot
verify CORS — Node ignores CORS, browsers do not — so a missing
`ExposeHeaders: ["ETag"]` only shows up in step 6 below.

```bash
npm run test:slicing   # no network, no bucket needed
```

checks the part arithmetic itself: random chunk sizes in, every non-trailing
part exactly 8 MiB out, and the parts concatenated byte-for-byte equal to the
chunks.

### A. Uploading while recording

1. Host and a guest enter the studio; host starts recording.
2. Within a few seconds each machine's console logs `[uploader] upload open`
   with the object key, which should read
   `sessions/<sessionId>/<your-name>-<trackId>.mkv`.
3. After roughly 15 seconds the first part lands:
   `[uploader] part accepted { partNumber: 1, byteOffset: 0, bytes: 8388608 }`.
   Every part except the last is exactly 8388608 bytes — see "The part-size
   rule" below for why that is not negotiable.
4. Watch the host's **Per person** list: each row gets a progress bar, a
   percentage and `uploading`. Your own row is under "Your local recording".
5. Firestore: `sessions/<id>/tracks/<trackId>` exists with `r2Key`, `uploadId`,
   the **actual** `width`/`height`/`frameRate`, and `partsUploaded` /
   `bytesUploaded` climbing.
6. **If a part fails with "R2 did not expose an ETag header"**, the bucket CORS
   policy is missing `ExposeHeaders: ["ETag"]`. Multipart from a browser is
   impossible without it. Fix it in the bucket settings and reload.

### B. Stop and "Safe to leave"

7. Host stops. Each machine flushes a final short part (the only one allowed
   under 5 MiB) and calls complete: `[uploader] complete` with the key.
8. The Firestore track flips to `state: "complete"` with `bytesUploaded`,
   `measuredFrameRate`, `minFrameRate` and `resolutionDrifts`.
9. A green **Safe to leave** panel appears — and only then. Before it appears,
   an amber "Still uploading — do not close this tab" banner sits above the
   grid.
10. In the R2 dashboard, `sessions/<sessionId>/` holds one object per person,
    each roughly matching the byte total shown in that person's panel.
11. Download one from R2 and run `npm run verify -- <file>`. It must PASS, with
    a stable resolution — this proves the reassembled multipart object is
    byte-identical in structure to the local file.
12. Try to close the tab while an upload is still running: Chrome shows its
    "Leave site?" confirmation. Clicking **Leave** in the studio while
    uploading gives an explicit confirm, because people read "Leave" as "done".

### C. Crash recovery

This is the one worth being thorough about.

13. Start recording. After ~60 seconds (long enough for at least one part),
    kill the tab hard — Chrome Task Manager → End process. Do not stop first.
14. Reopen the room and enter the studio. On load, with nobody pressing
    anything:
    - the console logs `[uploads] resuming` with the track and its pending bytes;
    - a blue "Resuming an earlier upload" panel appears;
    - remaining parts upload and the track completes.
15. Check that it resumed rather than restarted: the part numbers in the
    console continue from where they stopped, they do not begin again at 1,
    and each `byteOffset` is the previous one plus 8388608. The resume point
    is a byte offset held in IndexedDB, not a chunk index — a part boundary
    almost always falls in the middle of a chunk.
16. Confirm the finished object in R2 is the full length, and
    `npm run verify` PASSes on it.
17. Repeat with the network instead of the tab: turn Wi-Fi off mid-recording
    for ~30 seconds. Parts fail and retry with backoff (visible in the console),
    recording continues untouched throughout, and the backlog drains when the
    network returns.

### D. Discarding

18. Record briefly, stop, then click **Discard** on the track. The multipart
    upload is aborted server-side so R2 stops holding the parts, and the local
    chunks are deleted. Anything abandoned without that call is swept by the
    bucket lifecycle rule after 7 days.

### E. Retrying a failed upload

19. With a track still uploading, turn Wi-Fi off and leave it off until the
    retries are exhausted (six attempts with backoff, about a minute). The
    track goes red and shows **the actual error message**, not just "failed".
20. Turn Wi-Fi back on and press **Retry upload** on that track. It continues
    from the last byte R2 accepted; the console shows the part numbers carrying
    on rather than restarting.
21. Reload the page instead of pressing the button: a failed track resumes on
    its own, logging `[uploads] resuming` with `previousError`. Failed tracks
    are included in the resume scan deliberately — the usual cause is a network
    that went away, and a reload is usually the moment it came back.

### F. Recordings made before uploading existed

22. Any track recorded in Phase 2 appears in an amber **Older recordings are
    waiting for a decision** panel with **Upload**, **Download** and
    **Discard** buttons, and is kept out of the automatic resume until you
    choose. Those recordings have no upload to resume and their session may
    long since have been closed, so pushing them at R2 on every page load would
    only generate noise.
23. Press **Upload** on one. If its session is still in Firestore it uploads
    normally. If the server refuses it, the panel says so with the server's own
    message — download it and discard it; the file itself is fine.

### What I would like to know from your run

- Did `npm run check:r2` pass, and did the browser ever report the ETag error?
- Upload throughput: did uploads keep pace with recording, or was there a
  backlog at stop, and how long did it take to drain?
- Did the hard-kill resume continue from the right part number and byte offset?
- Did the four pre-Phase-3 recordings upload, or did the server refuse them?
- Bitrates: at 720p you should see ~5 Mbps, so roughly 40 MB per minute per
  person. Does that match the byte totals?
- Any R2 Class A operation surprises in the Cloudflare dashboard?

---

## Testing Phase 4

```bash
npm test     # 91 assertions: slicing, chunk store, clock + segments
```

### A. The clock offset

1. Enter a room. "Your local recording" shows **Clock vs server** as something
   like `+42 ms ±12`. The console logs `[clock] offset measured` with the
   sample count and the fastest round trip.
2. Over 60 ms of uncertainty raises an amber panel with a **Measure again**
   link. To see it deliberately, throttle the network in DevTools to Slow 3G
   and press it.
3. Deliberately break a clock: on the Windows machine turn off automatic time
   and set it 30 seconds fast. The offset should come back around `-30000 ms`,
   and recording should still align — that is the whole point of measuring it.

### B. Countdown and beep

4. Host presses **Start recording everyone**. Every machine shows a full-screen
   3-2-1 and beeps at zero. The numbers should change at the same moment on
   both screens, because they count down to a server-time instant rather than
   from each machine's own start.
5. Check the console on each machine for `[recorder] started` — the
   `offsetIntoSessionMs` values are how far apart the recorders actually began.
   Under ~100 ms is the expected range.
6. The beep is for the people in the room, not for alignment: with headphones
   on nobody's microphone records it. Confirm you cannot hear it in the
   finished track — if you can, somebody is on speakers and their recording has
   everyone else bleeding into it.

### C. Segments after a crash

7. Record for a minute. Force-quit Chrome. Reopen the room and rejoin.
8. The crashed track now resumes uploading **on its own** — no button. The
   console logs `[recording] resuming 1 upload(s) (page load)`. This is the
   bug fixed since the last round: the scan used to run before Firebase had
   restored the session, fail with "Not signed in", and never look again.
9. Recording restarts as a second segment while the first is still uploading.
   Both progress at once; the new recorder must never block the old track's
   resume. Section E below is how to check that properly.
10. On `/sessions`, that person appears **once**, with a `2 segments` badge, one
    bar carrying both segments, and the gap between them named in seconds.

### D. The sessions page

11. Sign in as the host and open `/sessions`. Each session shows its length,
    participant count, total bytes in R2, and a per-person timeline.
12. **Download** on a segment gets a presigned URL and saves it as
    `name-01-sessionid.mkv`. The bucket itself stays private — confirm the R2
    object URL is not publicly readable.
13. Run `npm run verify -- <downloaded file>`. It must PASS.
14. A guest signing in should see no sessions: they belong to the host who
    recorded them.

### E. A background upload running during a live recording

This is the test for the frozen-percentage report. Two uploads run at once: the
live recording's, and the crashed segment's. Nothing in the code queues, pauses
or deprioritizes either one — so if a bar stops moving, either the bytes really
have stopped, or the UI is lying. The point of this section is to tell those
two apart from the console, not from the bar.

15. Get into the state from section C: one crashed segment resuming while a new
    recording runs.
16. Watch the console, not the percentage. Every accepted part logs
    `[uploader] part accepted` with its `trackId`, `partNumber` and `byteOffset`.
    **Both trackIds must appear, interleaved**, while recording continues. That
    is the actual proof that both are progressing.
17. Watch the bar on the resuming track. It must move *within* a part now, not
    only in 8 MiB steps, and the row shows `+N MB sending` for the part on the
    wire. A bar that advances smoothly and a console with no `part accepted`
    lines for that track means bytes are leaving but no part has landed yet —
    expected on a slow uplink, since one part is 8 MiB.
18. The row also says it is uploading alongside the live recording, and the
    Retry button reads "Uploading…" and is disabled while that is true, so
    there is nothing to press and nothing to misread as stuck.
19. Stop recording. The resuming track's percentage must **not** jump. If it
    jumps at the moment you press stop, the UI is reading a stale snapshot
    again — that was the original bug, and it is what this step guards.

Worth knowing what "slow" means here. Capture is 8 Mbps plus audio, so a live
recording uploads at roughly 1 MB/s, and many home uplinks in Germany and the
UK are not much wider than that once LiveKit is also publishing. When both
uploads compete, each gets about half, and the backfill genuinely can take
minutes per part. That is bandwidth, not a bug — but it means the live track
builds a backlog it only clears after stop, which is why "Safe to leave" can
sit behind a few minutes of uploading.

### What I would like to know from your run

- What offset and uncertainty did each machine report, and did they hold steady
  across the session?
- `offsetIntoSessionMs` for each participant: how far apart did the recorders
  actually start?
- Did the crashed track resume with nobody pressing anything this time?
- In section E step 16, did `part accepted` lines for **both** tracks appear
  while recording was still running?
- Did the resuming track's percentage stay put when you pressed stop, rather
  than jumping?
- Does the segment timeline on `/sessions` match what actually happened —
  particularly the length of the gap?
- Any overlap warnings, and if so how large?

---

## Testing Phase 5

Needs ffmpeg: `brew install ffmpeg`.

### A. The offline tests first

1. `npm test` — 149 assertions across slicing, the chunk store, sync and the
   render plan. All must pass.
2. `npm run test:render:ffmpeg` — renders synthetic sources and measures the
   result. Every planned gap must come back silent and every planned segment
   must come back loud. This is the test that would catch a filter graph which
   runs cleanly and places somebody two seconds out.

### B. A dry run on a real session

3. Get a session id from `/sessions` or the URL, then:
   `npm run render -- <sessionId> --dry-run`
4. Read the plan it prints. Check each person's pieces against what you
   remember happening: who joined late, who crashed, how long the hole was.
5. A segment whose recording was interrupted has no recorded end time, so a
   dry run cannot measure it and says so at the bottom. That is expected — a
   real run measures the file.

### C. The real render

6. `npm run render -- <sessionId>`
7. Open `tracks/<name>.mp4` for each person. Each must be one continuous
   track, the same length as everybody else's, black where that person was
   away rather than cutting their later material earlier. Check the
   resolution: it should be what that person actually recorded, not 1080p.
   `final.mp4` is the only output that should be 1080p.
8. Drop all the per-person tracks onto one timeline in your editor with every
   clip at 00:00. They must line up with no manual nudging: that is the whole
   point of the clock offset.
9. Open `final.mp4`. Grid shape should match the headcount, audio should carry
   everyone, and nobody should be stretched.
10. Read `report.txt`. Durations, the gap sizes, each person's clock
    uncertainty, and anything dropped.

### D. Lip sync, which is what actually matters

11. Watch a passage where two people talk over each other. If one reads as
    early or late, note the direction and roughly how much.
12. Re-render just that person with a nudge:
    `npm run render -- <sessionId> --nudge "<name>=+40ms"` — positive moves
    them later. Use the name in brackets in the report. Add
    `--preset veryfast` while you are iterating; it is about three times
    quicker.
13. Confirm the nudge moved their whole track: a fragmented person's gap must
    be the same length as before, just shifted.

### E. Hardware encoding

14. `npm run render -- <sessionId> --hw --out renders/hw-test`. The first line
    should confirm `h264_videotoolbox`.
15. Compare it against the software render: same length, same resolution, and
    no drift between the two. Judge the quality by eye at the size you will
    actually edit at.

### F. Purging

16. Only once you are happy with the render and have the files somewhere safe:
    `npm run render -- <sessionId> --purge`. It lists exactly what it will
    delete and asks before doing it. Check the list is this session only.

### What I would like to know from your run

- Did the per-person tracks line up in your editor with no manual nudging, and
  if not, by how much and in which direction?
- Does the crashed person's track read as one person going away and coming
  back, rather than two takes?
- Did any segment get dropped, and does the reason in `report.txt` match what
  you remember?
- How long did the render take, and was the grid worth having, or would you
  rather it only produced the separate tracks?
- Is `--nudge` granular enough, or do you want it on segments as well as whole
  people?
- Is `--hw` quality good enough to be the default, or should it stay opt-in?

---

## Testing Phase 6

Nothing in this phase can be judged by reading a log. All of it is "does it
sound right" and "does it look right", so the steps below are mostly about
getting you to a short file you can actually listen to.

### A. The offline tests

1. `npm test` — 240 assertions. All must pass.
2. `npm run test:render:ffmpeg` — 56 assertions that render real files and then
   measure them: loudness against the target, every gap still silent, and
   pixels of the framed grid in the padding, through a rounded corner, and in
   the middle of a tile.

### B. Audio, on a sample

3. `npm run render -- <sessionId> --sample 30s --out renders/light`
4. `npm run render -- <sessionId> --sample 30s --enhance strong --out renders/strong`
5. `npm run render -- <sessionId> --sample 30s --enhance off --out renders/raw`
6. Listen to `tracks/<name>.enhanced.wav` in each, against
   `renders/raw/tracks/<name>.wav`. Both samples are the same thirty seconds,
   so this is a fair comparison.
7. What to listen for, in this order: does `strong` pump or breathe on anybody;
   does sibilance smear; does the room tone get *worse* between words rather
   than better; and is anybody's voice now louder than their performance.
8. Check `final.mp4` in each: the mix should sit at the same level in all of
   them, not get louder as more voices are added.

### C. RNNoise, if you want it

9. Put a `.rnnn` model in `models/`. The run should say
   `RNNoise (models/sh.rnnn)` instead of `afftdn (no RNNoise model found)`.
10. A/B it against `afftdn` on the same sample. Keep whichever sounds less
    processed, not whichever removes more noise.

### D. The frame

11. `npm run render -- <sessionId> --sample 30s --background '#101014' --out renders/dark`
12. Then with a real image: `--background art/backdrop.jpg`. It should fill the
    frame without stretching anybody.
13. Check the rounded corners at the tile edges, and that the padding shows the
    background rather than black.
14. `--cell-padding 48 --corner-radius 64` for a stronger look; `0` for both
    turns it back into a flush grid on a coloured field.

### E. Labels

```bash
npm run render -- <sessionId> --sample 20s --background '#101014' --labels
```

Each tile gets its name bottom-left, white on a translucent pill. Check:

- Every label is the **same height and the same distance from the bottom**,
  whether or not the name has a descender.
- A long name is cut with an ellipsis and stays inside its own tile.
- Nothing needed installing. This is the point: it works on the freetype-less
  ffmpeg that `--labels-engine drawtext` refuses to run on.

The PNGs are kept in `<out>/labels/` if you want to look at one on its own.

To prove the old path still works, if you ever install a full ffmpeg:

```bash
npm run render -- <sessionId> --sample 20s --labels-engine drawtext
```

On this machine that should refuse, naming freetype, before downloading
anything.


### F. The real render

18. Once you are happy with the settings, drop `--sample` and render the whole
    session. Compare the length and the gap positions against the Phase 5
    render to be sure nothing moved.
19. Confirm `tracks/<name>.wav` is byte-identical to the Phase 5 one — the raw
    tracks must not have changed.

### G. The mic meter (no recording needed)

In the green room, before joining:

1. **Say nothing.** The meter reads empty, the verdict is "waiting for you to
   speak". No warning.
2. **Whisper, or turn your system input right down and talk normally.** After
   about 1.5 s of speech → **"Your mic is very quiet."** in red, with the
   remedy underneath. The bar should be sitting in the red zone, below the
   green band.
3. **Raise the system input until you land in the green band** and speak
   normally → "Good level". Note the dBFS figure it shows.
4. **Shout, or push the input right up** → "Hot", and if you hit full scale,
   "Clipping". Clipping should appear immediately — it does not wait the 1.5 s,
   because it is the one fault that cannot be repaired afterwards.
5. **Go quiet again.** The verdict must **not** flip back to "quiet": it judges
   the session's loudest peak, not the current one. If it flickers while you
   pause between sentences, that is a bug.

Then, if you have Bluetooth earbuds: select them as the **input** in the green
room's device picker. You should get the headset warning naming the device, and
the sample-rate note should gain a remedy pointing at it. Switch the input back
to the built-in or USB mic while still wearing them — the warning clears.

### H. The quiet flag in the report

Record a short session with your input deliberately low, let it upload, then
render it. `report.txt` should carry `*** QUIET TRACK: microphone peaked at
… dBFS, below -30. ***` under that person.

A session recorded before today has no measurement, and must say `microphone
level: not measured` rather than accusing you of anything.

### I. Which ffmpeg

Run anything with `--dry-run` and read the first two lines. They should name a
real path and its capabilities. Then:

```bash
FFMPEG_PATH=/nope/ffmpeg npm run render -- <sessionId> --dry-run
```

should refuse clearly rather than failing later mid-encode.

### J. Layout

```bash
npm run render -- <sessionId> --sample 20s --out /tmp/fill
npm run render -- <sessionId> --sample 20s --layout fit --out /tmp/fit
```

With two people, `fill` should be a full frame of picture and `fit` should have
bars above and below each tile. Check the bars are dark grey, **not black**.
Then add `--background '#301030'` to the `fit` run: the purple should show
around each tile, not just at the frame edge.

### K. Quiet and noisy tracks

The console says what the enhancer decided, per person:

```
gideon-akinlotan: speech at -28.03 LUFS, +12.0 dB (241.9s speech)
w1: speech at -32.89 LUFS, +16.9 dB (54.5s speech)
```

Worth comparing against the old whole-track numbers for the same session:
`w1` measured −39.4 LUFS over the whole track and **−32.9 across its speech
alone**, so gating saved it 6.5 dB of gain it did not need — most of its length
is silence and room noise.

To see the cap and the no-speech path, render a session where somebody barely
spoke, or force it:

```bash
npm run render -- <sessionId> --sample 20s --max-gain 3
```

Every track should report `*** GAIN CAPPED ***` and sound obviously quiet. And
a `--sample` window that lands inside somebody's crash gap should report
`*** NO SPEECH DETECTED ***` for them rather than lifting the silence.

### What I would like to know from your run

- Is `fill` right as the default, or do you want the whole shot kept?
- Is 20 dB the right ceiling? `w1` wanted 16.9, so a real quiet track would sit
  close to it.
- Does the quiet warning fire when it should and stay quiet when it should?
  −30 dBFS is a guess at the line; it is one constant to move.
- Is `light` inaudible as processing on your voices, and is `strong` usable at
  all or does it need backing off?
- The raw tracks measured around −50 LUFS. Is that normal for your setup, or
  was that session unusually quiet? It decides how much the gain matters.
- Should the per-person `.mp4` carry enhanced audio too, or is keeping it raw
  the right call?
- Is −16 LUFS the right target for where you are publishing?
- Does the background and rounded-corner look work, and is 24 px padding about
  right?
- How much slower was the grid pass with `--background`?
