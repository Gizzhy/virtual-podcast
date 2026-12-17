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
| 5 | ffmpeg render script: aligned tracks + grid video | next |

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

## Phase 5 scope, as agreed so far

Recorded here so none of it is lost between phases.

- **One tile per person, not per segment.** Segments go at their own times on
  the timeline, with black and silence filling the gaps. See "Segments" above.
- **Constant 30 fps output.** Cameras deliver 15–24 fps in dim light, so each
  source is converted with an `fps=30` filter and CFR output, never `-r` on the
  input, which drops and duplicates frames instead of retiming them.
- **Mono downmix** with `-ac 1`. Windows webcams ignore a mono request, so
  channel count is normalised in the render rather than at capture — forcing
  `channelCount: {exact: 1}` would make `getUserMedia` reject outright and lock
  someone out of a session entirely.
- **`--purge`** to delete a session's objects from R2 after a successful render.
- **`--nudge "<name>=<offset>"`** — a manual per-participant offset applied on
  top of the measured one, e.g. `--nudge "windows=+40ms"`. The clock offset is
  accurate to roughly ±15 ms, which is under half a frame, but it is an
  estimate with an error bar and some takes will still read as slightly off by
  eye. This exists so a person can be nudged by ear without touching any
  alignment logic: it shifts one participant's whole track, segments and gaps
  together, so their internal structure cannot be broken by using it. Names
  match the slug in the object key, and accept `ms` or plain milliseconds,
  positive to move later.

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
