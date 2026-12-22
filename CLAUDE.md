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
src/lib/render/     plan, layout, settings, commands, audio, labels, clipping,
                    captions, speech-level, transcript  — all PURE, all tested
src/lib/preview/    frames.ts (one still frame per recording, for the preview)
src/lib/firebase/   client, admin, schema, sessions-admin, tracks-admin,
                    backdrops-admin, transcripts-admin
src/lib/sessions/   segments.ts (groups tracks into a session timeline),
                    cleanup.ts (PURE: which keys a session owns), cleanup-admin.ts
scripts/render.ts   the render CLI
scripts/cleanup-sessions.ts  the delete CLI
scripts/captions-model.ts    installs a whisper.cpp model
scripts/lib/        ffmpeg-path, ffmpeg, ffprobe, label-png, duration, env,
                    whisper (run + cache), caption-png, energy
models/             whisper.cpp models, gitignored, downloaded on request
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
probes, aiming for about ±15 ms — though a real session reported 53–68 ms per
track, which is why captions never trust a single lag measurement. The 3-2-1
countdown beep is a backup sync marker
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

**Captions are burned in as one image stream, not one overlay per cue.** This
ffmpeg has neither freetype nor libass, so `drawtext` and `subtitles` are both
unavailable; caption strips are drawn in Node with the bundled Inter, exactly
like labels. The naive burn-in — an input and an `overlay ...
enable='between(t,a,b)'` per cue — costs a decoder and a filter per line of
dialogue, several hundred of each on a half-hour session. Instead every cue is
one frame of a single `concat`-demuxer stream with its duration beside it, so
the cue timing is carried by the input and the graph gains exactly one overlay
however long the session. Measured before it was built: frame-exact boundaries
and no drift after 59 transitions. Gaps are an explicit transparent PNG,
because the demuxer has no notion of a hole and would otherwise hold the last
caption until the next replaced it.

**Each person's own track is transcribed, which is why attribution is free.**
whisper.cpp (Metal) runs over the enhanced mono wav per participant, so there
is no diarisation to get wrong — each file contains one person by
construction. Word timing comes from `-ml 1 --split-on-word`, which emits one
word per *segment*, plus `-dtw`; the token arrays in `--output-json-full`
carry the same thing in a shape that moves between releases. The prompt is
part of the cache key, so changing `STYLE_PROMPT` re-transcribes instead of
quietly serving the old text. The per-person
tracks already begin at session t=0 (a leading `gap` piece pads them), so
Whisper's timestamps are session-relative with no arithmetic. Transcripts
cache on a hash of the audio actually fed to Whisper, so a re-render is free
and a re-render at a different `--enhance` correctly re-transcribes.

**Mic bleed is decided by TIMING, and per utterance, not per pair.** Two
earlier designs were wrong and a real session (`p8dm79qmw4x7my7m6s37`) killed
both. Comparing each word against its own track's median speech level is wrong
because a track that is mostly quiet with the call bleeding into it makes the
bleed look loud, so the quiet track wins and the person speaking is deleted;
comparing absolute levels is wrong because every track is normalised to −16
LUFS, which measures the normaliser. Levels now count only as a blunt
secondary signal, on a gap of 12 dB or more, taken from the RAW wav.

The primary signal is that bleed arrives late, by the call latency. One lag
measurement cannot show that, because two tracks' alignment on the session
timeline carries an error of the same size (clock uncertainty here was 53–68 ms
per track, not the ±15 ms the probe aims for). **Two modes of lag can.**
`sampleLags` cross-correlates the pair in 8 s windows and `estimateLagModes`
splits the measurements in two: whichever mode a phrase sits in says who was
the source, and that is true whatever the unknown timeline offset is, because
the offset shifts both modes equally.

**The unit of decision is the utterance, not the pair.** Three microphones hear
the same phrase, so three independent pairwise verdicts are cast and they need
not agree. They did not: gideon beat okongooooo on timing, oluwanifemi beat
gideon, okongooooo beat oluwanifemi — and applied one edge at a time that cycle
deleted the host's own opening from his own track and scattered it in pieces
across the two tracks that merely overheard it, while the report said in the
same breath that gideon was the source 190× and oluwanifemi the copy 190×.
Detecting the cycle afterwards does not help, because one of the three always
survives; it is just the wrong one. So every verdict touching the same words is
unioned (`find`/`union` over `track:word`) into one utterance which gets
exactly ONE owner: declared source loses, then net verdicts among its own
tracks, then which microphone is the copy more often across the whole session,
then earliest. One owner makes contradiction impossible rather than patched,
and keeps the guarantee for free — there is always a winner, so a phrase is
never removed from every track.

`--bleed-source <slug>` is a human declaration that outranks every measurement,
for the case where somebody plainly was not wearing headphones; `report.txt`
names them under `Microphones`. The last resort, earliest timestamp, is the
weakest link and a test says so: with no modes, no level and no declaration it
credits the wrong person on this very session, because Whisper timestamped the
overhearing copy 60 ms earlier. Levels are averaged as power, not decibels, or
one silent frame mid-word would condemn the word.

**A cue is never shorter than the words in it.** The overlap resolver used to
trim a cue to a flat 450 ms, and on a real session that put thirteen words on
screen for 570 ms, because a one-word "hello" overlapped the sentence and was
louder across the overlap — both cues unreadable instead of one.
`requiredDurationMs` is now the floor: as long as the cue's own words take to
say, and never under `minDurationMs`. That has a consequence worth stating,
since it looks like a shortcut and is not: a cue already lasts exactly as long
as it needs, so there is no slack to shorten, and **an overlap can only be
resolved by one cue going entirely**. The band goes to whichever carries more
speech, because a lone word overlapping a sentence is nearly always a fragment
of that sentence the bleed matcher could not pair. Nothing leaves the
transcript — `captions.srt` and every per-person `.srt` keep it, and
`report.txt` counts the drops. `extendShortCues` then runs a SECOND time on the
merged timeline, because the first pass capped each cue at its own speaker's
next cue and a drop can take that neighbour away, which once left eight cues
under the minimum and one of 1 ms.

**The transcript is corrected on the page, between renders.** Whisper mishears
names, which are the words a listener notices. So the render publishes the
merged cue list to `sessions/{id}/transcript/current` — ONE document at a known
id, read with `get`, so none of the care a `list` rule demands applies, and off
the session document because `/sessions` reads those to draw its list and has
no use for thousands of cues. A cue is addressed by `(slug, startMs)`, not by
index, which moves the moment anything is dropped, and not by text, which is
the thing being changed. Corrections are applied per speaker BEFORE the merge,
so the per-person `.srt` says what the burn-in says. A correction that matches
no cue is reported **stale** rather than slid onto the nearest one: a
re-transcribe at a different `--enhance` moves every start time, and applying a
correction to the wrong cue is worse than not applying it. Only text is
editable — timing came from the audio, and the speaker is decided by whose
track the words were found on, which is firmer than a reader's memory of the
room. Reading is lenient, the route that writes is strict, exactly as with
render settings. Transcripts are cached, so correcting a name costs a re-encode
and no transcription at all.

**Captions are placed by the LAYOUT, not by the frame.** "Bottom of the
frame, above the name labels" sounds right and is not: a label sits at the
bottom of the *picture*, and under `fit` the picture stops short of the frame,
so on a real session three 16:9 tiles in a row letterboxed to 640×360 and the
captions landed across the middle of three faces with 360 px of empty backdrop
below them. `captionBand` now takes the `tileRects` as well, and
`--caption-position auto` (the default, also on the settings page) puts the
strip in the free backdrop under the tiles, vertically centred with a safe
margin, falling back to the frame bottom — 6.7% in, inside the broadcast safe
area — when `fill` leaves none. `bottom` and `top` are overrides. The settings
page draws the band from the same call, because where a caption lands is the
one thing about captions a still frame can honestly answer, and it was
answered wrongly for a whole render before anybody could see it. Two cues
never share the band: it holds two lines, and stacking a second speaker would
make it four, so simultaneous speech is resolved by level and reported.

**A cue breaks where a reader would pause.** Running out of characters is not
a phrase boundary, and treating it as one put "do you think making it in 70s
and now in 2026 or for i" on screen — three words whose whole job is to
introduce what comes next, and then nothing. A forced break is walked back by
`breakIndexFor` to the last full stop, else comma, else silence of 300 ms or
more, and never past halfway, because a two-word cue reads worse than a
clumsy one. With nothing to break on it sheds trailing words that cannot end a
line, from a closed list — "yes", "no" and "right" are short and are complete
utterances, so shortness is not the test. Nothing is dropped either way: the
remainder opens the next cue.

**Every speaker reads the same way, because whisper will not.** Sentence case
and punctuation are a STYLE whisper settles into while decoding the FIRST
window, and every later window is conditioned on the text of the one before
it — so that first decision propagates through the whole file. On
`p8dm79qmw4x7my7m6s37` two tracks came back ~17% capitalised and ~18%
punctuated and the third came back 0.0% and 0.0%: the same conversation, one
speaker in lower case with no full stops anywhere. The same audio decoded from
ten minutes in was punctuated, which rules out the microphone, the model and
the speaker and leaves the first window. Fixed at the source — `STYLE_PROMPT`
seeds the decode with a few lines of ordinary punctuated speech, carried to
every window with `--carry-initial-prompt`. It says nothing about the subject
on purpose: a prompt describing the content biases the words, and this one is
only allowed to bias the typography. `normaliseTranscriptStyle` is the
backstop for what the prompt cannot reach (a transcript cached before it, a
different model), detecting the two shares and giving sentence case and
terminal full stops from the silences; it leaves a non-Latin script alone,
where a full stop is the wrong mark.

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
- `--captions` — transcribe locally, burn captions into `final.mp4`, and write
  `captions.srt`, `captions.vtt` and one `.srt` per person. Off by default:
  it is the slow step (a four-person half-hour is two hours of audio, ~10–15
  min on Metal the first time, near zero after). `--caption-size s|m|l`,
  `--caption-position auto|bottom|top`, `--caption-names`, `--caption-language` (auto-detects), `--caption-model`,
  `--whisper <path>`. Needs `npm run captions:model` once. Each run publishes
  its cue list to `/sessions/<id>/settings` for correction, and applies any
  correction saved there — `--bleed-source <slug>` settles attribution for a
  microphone that plainly heard the call.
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
npm test             # 908 offline assertions, no network, no ffmpeg
npm run test:all     # adds test:render:ffmpeg (95, real encodes + pixel probes)
npm run check:r2     # exercises real multipart upload incl. a must-fail case
npm run render -- <sessionId> --hw   # reads the session's saved settings
npm run cleanup:sessions -- --keep <sessionId> --dry-run   # always dry-run first
npm run captions:model --list        # whisper models; install one before --captions
npm run test:transcript              # the editable transcript, offline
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
