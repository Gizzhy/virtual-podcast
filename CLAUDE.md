# Studio

Self-hosted, Riverside-style remote podcast recorder. 2–6 people join a room by
link and talk over live video, while each person's camera and mic are recorded
**locally at full quality in their own browser** and uploaded in chunks during
the session. Afterwards a local script renders one time-aligned track per
person plus a grid video. The user edits the separate tracks themselves.

Chrome only, desktop only, deliberately. Costs stay near zero on free tiers.

## Stack

Next.js 15 App Router + TypeScript 5.7 (strict, `noUncheckedIndexedAccess`),
React 19, Tailwind v4, Node 22 (`.nvmrc`). LiveKit Cloud for the live call,
Firebase Auth + Firestore for identity and state, Cloudflare R2 for recordings,
ffmpeg for the render. Deployed on Vercel.

## Folder map

```
src/app/            routes: / (host sign-in, room create), /r/[roomId], /sessions,
                    /sessions/[id]/settings (host-only render settings)
src/app/api/        token, time, upload/*, sessions/*, backdrops/*, download
src/components/     green-room, studio, video-grid, mic-meter, recording-controls,
                    render-preview
src/hooks/          use-auth, use-capability, use-devices, use-recording,
                    use-mic-level, use-clock-offset, use-studio-room
src/lib/media/      capture.ts (locked getUserMedia config), microphone.ts, mic-check.ts
src/lib/recording/  chunk-store (IndexedDB), recorder, slicing, uploader, upload-manager
src/lib/render/     plan, layout, settings, commands, audio, labels, clipping
                                                          — all PURE, all tested
src/lib/preview/    frames.ts (one still frame per recording, for the preview)
src/lib/firebase/   client, admin, schema, sessions-admin, tracks-admin,
                    backdrops-admin
src/lib/sessions/   segments.ts (groups tracks into a session timeline),
                    cleanup.ts (PURE: which keys a session owns), cleanup-admin.ts
scripts/render.ts   the render CLI
scripts/cleanup-sessions.ts  the delete CLI
scripts/lib/        ffmpeg-path, ffmpeg, ffprobe, label-png, duration, env
assets/fonts/       Inter SemiBold (SIL OFL) — bundled, see Labels below
public/backdrops/   dusk.jpg — the preset backdrop. In public/ because the
                    settings page previews the same file the render reads.
renders/            output, gitignored
```

Everything in `src/lib/render/` is pure and has assertions. The CLI does I/O;
the arithmetic does not. Keep it that way — it is why the filter graphs are
testable without a recorded session.

## Design decisions, and why

**Publish/record split.** The same MediaStreamTracks go to LiveKit (simulcast,
lossy) and to a local MediaRecorder (full quality). The call is disposable; the
local recording is the product. Echo cancellation, noise suppression and AGC
are all **off** so tracks stay clean and editable — which makes headphones a
hard requirement, gated by a checkbox in the green room.

**A `list` rule is not a filter.** `allow list: if resource.data.hostUid ==
request.auth.uid` makes Firestore *refuse* any query that does not guarantee
the condition, rather than running it and dropping what you may not see —
filtering afterwards would leak which documents exist. So every client list
query must carry the filter its rule names, and a session's tracks are read
only through `sessionTracksQuery()`. A bare
`getDocs(collection(db, paths.tracks(id)))` is denied for the host and even
for an empty collection; it took the whole sessions page down the day the
strict rules went live. `scripts/test-firestore-queries.ts` scans the client
source for that shape, because rules only exist on the server and no offline
test can reach them.

**Firestore is the authority, not the browser.** Server time stamps every
segment; `segmentIndex` is assigned server-side by recording order, not by
timestamp, so a participant with a badly wrong clock still gets their segments
in order.

**R2 multipart: fixed 8 MiB parts, cut by byte offset.** R2 is stricter than
S3 — every non-trailing part must be *exactly* the same size, and it only says
so at CompleteMultipartUpload. A track is one byte stream; part N covers
`[(N-1)×8MiB, N×8MiB)`. The resume point is a **byte offset**, never a chunk
index. Chunks are written to IndexedDB before upload, so a crash loses nothing.

**Never key anything by display name.** Display names are typed by guests, are
not unique, and are under nobody's control. Participants are grouped by `uid`;
files are named by `trackId`. This cost two bugs: two people called "Gideon
Akinlotan" first collided on output names, then on download names — the second
download overwrote the first and *every tile in the grid rendered the same
camera* through five renders. `uniqueSlugs()` numbers clashing slugs for
display, `downloadLabel()` ends every file in the track id, and the render
hashes each downloaded object and refuses to continue if two tracks resolve to
one path or one set of bytes.

**Clock offset, not the beep, aligns the tracks.** NTP-style:
`offset = serverTime + rtt/2 − t1`, median of the fastest half of several
probes, good to about ±15 ms. The 3-2-1 countdown beep is a backup sync marker
for a human, not the mechanism.

**Segments: one person is not one track.** A crash or rejoin gives somebody
several segments in a session. They render as ONE continuous track with
black/silence in the gap, placed on the timeline by server time.

**The look lives on the session, not in the command.** Layout, backdrop,
labels and enhance are chosen at `/sessions/[id]/settings` and stored as
`sessions/{id}.renderSettings`; `npm run render -- <sessionId>` reads them.
Precedence is **defaults -> session -> flags**, and `parseArgs` tracks which
flags were actually typed, because a default and a deliberately-typed default
are different things. `--ignore-settings` renders from flags alone. Reading is
deliberately lenient (`parseRenderSettings` never throws; it defaults each
field on its own and returns sentences), writing is strict (`POST
/api/sessions/settings` refuses anything it cannot read) — a render must not
die over a field it cannot parse, but a human at a form can be told.

**The preview and the render share one arrangement.** `src/lib/render/layout.ts`
owns every rectangle: `compositionBoxes`, `tileRects`, `even`, `cellBoxes`.
ffmpeg is told where to overlay a tile by the same call the settings page uses
to place a `<div>`, and `frameGeometry()` states once that padding and radius
are zero without a backdrop. A preview drawn by eye would be a picture of a
layout nobody is going to get, which is worse than no preview because it would
be believed.

**Layouts: `grid`, `speaker`, `spotlight`.** Only `grid` can be assembled with
`xstack`, which tiles a rectangle and nothing else; the other two are
composited tile by tile, the same per-pixel cost `--background` already pays.
`gridArgs` synthesises a flat frame-colour backdrop for them when none is
chosen, since both leave frame showing by construction. Masks are only required
when the corner radius is above zero.

**The focused person is a uid.** Not a name, not a slug — `focusParticipantUid`,
resolved to a tile index by `focusIndexFor` against the people actually being
rendered. `--focus` accepts a name at the terminal and resolves it to a uid
immediately, refusing outright if two people share it.

**Preview frames come out of the head of the recording.** A MediaRecorder WebM
often has no seek index, so the settings page range-fetches the first 4 MiB,
decodes frame zero in a hidden `<video>`, and caches the thumbnail in
IndexedDB. Seeking is deliberately never attempted. Failure is ordinary: the
tile falls back to initials and the geometry is unaffected. This needs `range`
in the bucket's CORS `AllowedHeaders` — a preview that is suddenly all letters
is that rule missing.

**Trust the recording over the browser.** A browser `AnalyserNode` reading is a
report about a moment; the file is evidence. A track was once flagged as
clipped on a reading of +13.8 dBFS when the recording peaked at −5.46 dBFS with
no saturated samples at all. The render now decodes each track and reports what
is in it (`src/lib/render/clipping.ts`), and says which number to believe when
they disagree. The meter's session peak is the **second-highest** frame, so one
glitch frame cannot define a session.

**Deleting a session names what survives, not what goes.** `npm run
cleanup:sessions -- --keep <id>` deletes every *other* session the host owns,
because that is what a cleanup is and because it fails safe: a typo in `--keep`
cannot match a session and stops the run before anything is listed. The host is
taken from the kept session rather than typed, since nobody has memorised a uid
and a wrong one would scope the run to somebody else's sessions. Per session it
removes the objects under `sessions/<id>/`, any unfinished multipart upload
under that prefix (invisible to a normal listing, and still billed), the
session document with its whole `tracks` subcollection, and `renders/<id>/` on
this machine. `backdrops/` is host-owned and reused across sessions, so nothing
here can reach it: `isSessionObjectKey` is checked once when the plan is built
and again immediately before each delete call, and `src/lib/sessions/cleanup.ts`
is pure so both checks are tested offline. Order is storage, then the documents
that point at storage — R2 and Firestore share no commit, so the only
guarantee available is that every halfway state is fixed by running it again.
Deleting the documents first would leave objects nothing names. A session that
is still recording is refused without `--force`. `/sessions` has the same thing
for one session behind a two-click confirm; the server has no `renders/`, and
the reply says so rather than implying it tidied your disk.

## Render pipeline

`npm run render -- <sessionId> [flags]`

Downloads each object (hashed), remuxes, renders one mp4+wav per person at
their **native** resolution, enhances audio, then composites the grid at 1080p.
Per-person `tracks/*.mp4` deliberately keep **raw** audio; only `final.mp4`
gets the polished mix. Raw wavs are never overwritten.

Defaults that matter: **`--enhance light`**, **`--layout fill`**, and
**`--hw`** is worth passing on macOS (`h264_videotoolbox`, ~3.5× faster wall
clock, ~13× less CPU).

- `--compose grid|speaker|spotlight` — the arrangement. `--focus <name|uid>`
  says who gets the large tile in the latter two.
- `--layout fill|fit` — framing, not arrangement. Two 16:9 tracks cannot tile a
  16:9 frame. `fill` crops to the cell; `fit` letterboxes against the frame
  colour, and with `--background` the backdrop shows *around* the picture (so
  masks are per tile, cut to the picture, not the cell).
- `--enhance off|light|strong` — highpass → denoise → compressor → two-pass
  loudnorm to −16 LUFS. **Loudness is measured on speech only** (`silenceremove`
  in the measuring pass; the written track keeps every sample) and the gain is
  capped at `--max-gain` (20 dB). No speech found → cleaned but NOT normalised.
  The cap cannot go through loudnorm: told a measurement it disagrees with, it
  falls back to dynamic mode and hits the target anyway, so capped tracks use
  an explicit `volume` + `alimiter` with `level=false`.
- `--labels` — drawn in Node as PNGs and composited with `overlay`, never
  `drawtext`. Homebrew's ffmpeg has no freetype; an optional nicety must not
  take the render down. Font is bundled so names lay out identically anywhere.
- `--sample 30s --sample-at 2m` — A/B a window quickly.
- `--no-background`, `--no-labels`, `--ignore-settings` — override a session
  that turned something on. Passing both a flag and its `--no-` form is
  refused rather than resolved.
- `--nudge "<name>=+40ms"`, `--ffmpeg`/`FFMPEG_PATH`, `--purge`, `--dry-run`.

Every run prints which ffmpeg it chose and what that build can do, which
settings it is using and where each value came from, and writes the chosen look
into `report.txt`. Read those before blaming the render.

## Setup

`.env.local` (see `.env.local.example`): LiveKit URL + API key/secret, Firebase
client config + admin service account, R2 account/keys/bucket, `NEXT_PUBLIC_APP_URL`.
R2 needs the CORS and lifecycle rules in `r2-cors.json` / `r2-lifecycle.json`
(PUT from the app origins, ETag exposed, and `range` allowed so the settings
page can pull a preview frame out of a recording's first few megabytes).
Backdrop images live under `backdrops/<hostUid>/`, outside the `sessions/`
prefix `--purge` walks. Firestore rules are in
`firestore.rules` — room IDs are long random strings and the link is the key,
so `get` is open to any signed-in user while `list` is host-only. `backdrops`
is host-owned and server-written; its query needs the composite index in
`firestore.indexes.json`.

ffmpeg: `brew install ffmpeg`. The current Homebrew build has **no freetype**,
which only matters for `--labels-engine drawtext`.

## Commands

```
npm run dev          npm run build         npm run lint      npm run typecheck
npm test             # 705 offline assertions, no network, no ffmpeg
npm run test:all     # adds test:render:ffmpeg (83, real encodes + pixel probes)
npm run check:r2     # exercises real multipart upload incl. a must-fail case
npm run render -- <sessionId> --hw   # reads the session's saved settings
npm run cleanup:sessions -- --keep <sessionId> --dry-run   # always dry-run first
```

Run `npm test`, `npm run lint` and `npm run build` before committing. The
ffmpeg suite measures its output — loudness, silence in planned gaps, pixel
colours — because a filter graph that runs without error can still place
somebody two seconds out and produce a file that plays perfectly.

## Working style

Build in phases; stop after each, say exactly how to test, and wait. Flag real
risks before implementing. Prefer a test that would have caught the bug to a
comment explaining it.

## Open items

- **Phase 6b part 2**: live layout and backdrop control during recording —
  host controls in the studio, every change stored as a timestamped timeline
  event on the session, and `final.mp4` switching at those exact moments. The
  likely shape is one grid encode per interval between events, concatenated,
  because a filter graph cannot be rewired mid-stream. Raw per-person tracks
  must stay untouched.
- **Phase 7**: per-person video backgrounds, **live call only**, via LiveKit
  track processors. Recordings stay clean — this must never touch what
  MediaRecorder writes.
- The browser mic peak still over-reads on some machines (+6.6 and +20.0 dBFS
  against recorded −0.1 and −1.6). The render reports the truth and the
  second-highest-frame fix is in, but the root cause in the capture path is not
  understood. Treat the browser figure as advisory.
- Phase 1–6 are done. `/sessions` lists past sessions with track status.
