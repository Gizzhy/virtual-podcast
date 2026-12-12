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
| 3 | R2 multipart upload, crash recovery, progress, "safe to leave" | — |
| 4 | Clock offset, server-time stamps, countdown beep, `/sessions` | — |
| 5 | ffmpeg render script: aligned tracks + grid video | — |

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
    - Target reads `1920×1080 @ 30fps`.
    - Actual should match on a decent webcam. If it reads lower, you get an
      amber warning instead of a silent downgrade — that is correct.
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
- Whether actual capture matched 1920×1080@30, and on what camera if not.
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
