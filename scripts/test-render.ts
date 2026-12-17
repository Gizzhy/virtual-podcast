#!/usr/bin/env tsx
/**
 * Tests for the render plan: where every piece of the finished video sits.
 *
 * This is the arithmetic that decides whether two people look in sync. It
 * cannot be checked by rendering, because a track placed 300 ms early produces
 * a file that plays perfectly and is quietly, unfixably wrong. So the cases
 * with known answers live here instead — crash gaps, clock overlap, a nudge in
 * each direction, and the ways a segment can be unusable.
 *
 * Usage:  npm run test:render
 */
import { buildSessionTimeline } from '../src/lib/sessions/segments';
import {
  hardwareQuality,
  nativeCanvas,
  videoEncoderArgs,
  HARDWARE_ENCODER,
  type RenderGeometry,
} from '../src/lib/render/commands';
import {
  buildRenderPlan,
  gridLayout,
  parseNudge,
  resolveNudges,
  xstackLayout,
  type ParticipantPlan,
  type Piece,
  type RenderPlan,
} from '../src/lib/render/plan';
import type { RecordingTrack, Session } from '../src/types';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`${GREEN}PASS${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  } else {
    failed += 1;
    console.log(`${RED}FAIL${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  }
}

function throws(label: string, run: () => unknown, expected: RegExp): void {
  try {
    run();
    check(label, false, 'no error thrown');
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    check(label, expected.test(message), message);
  }
}

const ORIGIN = 1_000_000;

function track(partial: Partial<RecordingTrack> & { id: string }): RecordingTrack {
  return {
    sessionId: 'session-1',
    roomId: 'room-1',
    hostUid: 'host',
    participantUid: 'uid-a',
    displayName: 'Alex',
    segmentIndex: 0,
    mimeType: 'video/x-matroska;codecs=avc1,opus',
    codecs: 'avc1,opus',
    extension: 'mkv',
    width: 1920,
    height: 1080,
    frameRate: 30,
    audioSampleRate: 48_000,
    audioChannelCount: 1,
    r2Key: `sessions/session-1/${partial.id}.mkv`,
    uploadId: null,
    partsUploaded: 3,
    bytesUploaded: 10_000,
    sessionStartedAtServer: ORIGIN,
    startedAtServer: ORIGIN,
    firstFrameAtServer: null,
    endedAtServer: null,
    durationMs: null,
    clockOffsetMs: 0,
    clockUncertaintyMs: 10,
    measuredFrameRate: 29.9,
    minFrameRate: 28,
    resolutionDrifts: 0,
    state: 'complete',
    error: null,
    ...partial,
  };
}

function session(stoppedAtServer: number | null): Pick<Session, 'id' | 'startedAtServer' | 'stoppedAtServer'> {
  return { id: 'session-1', startedAtServer: ORIGIN, stoppedAtServer };
}

function plan(
  tracks: readonly RecordingTrack[],
  durations: Record<string, number>,
  nudges: Map<string, number> = new Map(),
  stoppedAtServer: number | null = ORIGIN + 600_000,
): RenderPlan {
  const timeline = buildSessionTimeline(session(stoppedAtServer), tracks);
  return buildRenderPlan(timeline, new Map(Object.entries(durations)), { nudges });
}

function only(result: RenderPlan, slug: string): ParticipantPlan {
  const found = result.participants.find((participant) => participant.slug === slug);
  if (!found) throw new Error(`No participant "${slug}" in the plan`);
  return found;
}

/** Compact shape of a participant's pieces, for readable assertions. */
function shape(participant: ParticipantPlan): string {
  return participant.pieces
    .map((piece: Piece) =>
      piece.kind === 'gap'
        ? `gap(${Math.round(piece.durationMs)})`
        : `seg${piece.segmentIndex}(${Math.round(piece.durationMs)}${piece.trimStartMs > 0 ? `,trim ${Math.round(piece.trimStartMs)}` : ''})`,
    )
    .join(' ');
}

function totalMs(participant: ParticipantPlan): number {
  return participant.pieces.reduce((sum, piece) => sum + piece.durationMs, 0);
}

function main(): void {
  // ── --nudge parsing ──────────────────────────────────────────────────────
  {
    check('nudge: plain milliseconds', parseNudge('windows=40').offsetMs === 40);
    check('nudge: explicit ms', parseNudge('windows=+40ms').offsetMs === 40);
    check('nudge: negative moves earlier', parseNudge('windows=-25ms').offsetMs === -25);
    check('nudge: seconds are accepted', parseNudge('windows=-1.5s').offsetMs === -1500);
    check('nudge: name is kept verbatim', parseNudge('Sam Smith=+10ms').name === 'Sam Smith');
    throws('nudge: missing offset is rejected', () => parseNudge('windows'), /name=offset/);
    throws('nudge: nonsense offset is rejected', () => parseNudge('windows=soon'), /Could not read/);

    const participants = [
      { slug: 'alex', displayName: 'Alex' },
      { slug: 'sam', displayName: 'Sam' },
    ];
    const resolved = resolveNudges(['Alex=+40ms', 'sam=-10'], participants);
    check('nudge: display names resolve to slugs', resolved.get('alex') === 40 && resolved.get('sam') === -10);
    const twice = resolveNudges(['alex=+40ms', 'alex=+10ms'], participants);
    check('nudge: repeats for one person add up', twice.get('alex') === 50);
    throws(
      'nudge: an unknown name is an error, not a silent no-op',
      () => resolveNudges(['windows=+40ms'], participants),
      /not in this session.*alex, sam/,
    );
  }

  // ── The simple case ──────────────────────────────────────────────────────
  {
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex', startedAtServer: ORIGIN }),
        track({ id: 't2', participantUid: 'uid-b', displayName: 'Sam', startedAtServer: ORIGIN }),
      ],
      { t1: 600_000, t2: 600_000 },
    );
    const alex = only(result, 'alex');
    check('simple: one piece, no padding', shape(alex) === 'seg0(600000)', shape(alex));
    check('simple: no black at all', alex.blackMs === 0);
    check('simple: plan length is the session length', result.durationMs === 600_000);
    check('simple: not fragmented', !alex.fragmented);
    check('simple: nothing skipped', result.skipped.length === 0);
  }

  // ── A late joiner is padded at the head ──────────────────────────────────
  {
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
        track({
          id: 't2',
          participantUid: 'uid-b',
          displayName: 'Sam',
          startedAtServer: ORIGIN + 120_000,
        }),
      ],
      { t1: 600_000, t2: 480_000 },
    );
    const sam = only(result, 'sam');
    check('late joiner: black first, then their recording', shape(sam) === 'gap(120000) seg0(480000)', shape(sam));
    check('late joiner: track is still full length', totalMs(sam) === 600_000);
    check('late joiner: black is the time they missed', sam.blackMs === 120_000);
  }

  // ── The crash case: one person, two segments, a hole between them ────────
  {
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
        track({
          id: 't2',
          participantUid: 'uid-a',
          displayName: 'Alex',
          segmentIndex: 1,
          startedAtServer: ORIGIN + 320_000,
        }),
        track({ id: 't3', participantUid: 'uid-b', displayName: 'Sam' }),
      ],
      { t1: 240_000, t2: 280_000, t3: 600_000 },
    );
    const alex = only(result, 'alex');
    check(
      'crash: both segments in ONE track with the gap between them',
      shape(alex) === 'seg0(240000) gap(80000) seg1(280000)',
      shape(alex),
    );
    check('crash: one participant, not two', result.participants.length === 2);
    check('crash: marked fragmented', alex.fragmented);
    check('crash: recorded time excludes the hole', alex.recordedMs === 520_000);
    check('crash: black equals the hole', alex.blackMs === 80_000);
    check('crash: same length as everyone else', totalMs(alex) === totalMs(only(result, 'sam')));
  }

  // ── The probed file length wins over the recorded timestamps ────────────
  {
    // A crash cut the file short: the timestamps claim 240 s, the file holds 200 s.
    const result = plan(
      [
        track({
          id: 't1',
          participantUid: 'uid-a',
          displayName: 'Alex',
          endedAtServer: ORIGIN + 240_000,
          durationMs: 240_000,
        }),
      ],
      { t1: 200_000 },
    );
    const alex = only(result, 'alex');
    check(
      'truncated: the file length is used, and black covers the difference',
      shape(alex) === 'seg0(200000) gap(400000)',
      shape(alex),
    );
  }

  // ── Nudging ──────────────────────────────────────────────────────────────
  {
    const tracks = [
      track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
      track({
        id: 't2',
        participantUid: 'uid-a',
        displayName: 'Alex',
        segmentIndex: 1,
        startedAtServer: ORIGIN + 320_000,
      }),
    ];

    const later = only(plan(tracks, { t1: 240_000, t2: 280_000 }, new Map([['alex', 40]])), 'alex');
    check(
      'nudge later: the whole track moves, segments and gaps together',
      shape(later) === 'gap(40) seg0(240000) gap(80000) seg1(280000)',
      shape(later),
    );
    check('nudge later: the gap between segments is unchanged', later.blackMs - 40 === 80_000);
    check('nudge later: the recording itself is untouched', later.recordedMs === 520_000);
    check('nudge later: reported on the plan', later.nudgeMs === 40);

    // Negative nudge on a person who starts at the origin: there is nothing
    // before zero to show, so the head is trimmed rather than the segment
    // moved, which would break the alignment of everything after it.
    const earlier = only(plan(tracks, { t1: 240_000, t2: 280_000 }, new Map([['alex', -40]])), 'alex');
    check(
      'nudge earlier: the head is trimmed, not shifted',
      shape(earlier) === 'seg0(239960,trim 40) gap(80000) seg1(280000) gap(40)',
      shape(earlier),
    );
    check('nudge earlier: still starts at zero', earlier.pieces[0]?.kind === 'segment');
    // The 40 ms trimmed off the head reappears as 40 ms of black at the tail:
    // the track must stay exactly the plan length whatever the nudge did.
    check('nudge earlier: still the full length', totalMs(earlier) === 600_000, String(totalMs(earlier)));

    const untouched = only(plan(tracks, { t1: 240_000, t2: 280_000 }), 'alex');
    check('nudge: zero by default', untouched.nudgeMs === 0);
  }

  // ── Clock error that makes segments overlap ─────────────────────────────
  {
    // Segment 1 claims to start 500 ms before segment 0 ended. One machine
    // cannot record two things at once, so this is clock error.
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
        track({
          id: 't2',
          participantUid: 'uid-a',
          displayName: 'Alex',
          segmentIndex: 1,
          startedAtServer: ORIGIN + 239_500,
        }),
      ],
      { t1: 240_000, t2: 200_000 },
    );
    const alex = only(result, 'alex');
    check(
      'overlap: resolved by trimming the later segment, never by moving it',
      shape(alex) === 'seg0(240000) seg1(199500,trim 500) gap(160500)',
      shape(alex),
    );
    check('overlap: no negative gap is ever emitted', alex.pieces.every((piece) => piece.durationMs >= 0));
  }

  // ── A segment swallowed whole ───────────────────────────────────────────
  {
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
        track({
          id: 't2',
          participantUid: 'uid-a',
          displayName: 'Alex',
          segmentIndex: 1,
          startedAtServer: ORIGIN + 100_000,
        }),
      ],
      { t1: 240_000, t2: 5_000 },
    );
    const alex = only(result, 'alex');
    check('swallowed: the segment is dropped', alex.dropped.length === 1, alex.dropped[0]?.reason ?? '');
    check('swallowed: and reported at session level', result.skipped.length === 1);
    check('swallowed: the good segment survives', shape(alex).startsWith('seg0(240000)'), shape(alex));
  }

  // ── Unusable segments ───────────────────────────────────────────────────
  {
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
        track({
          id: 't2',
          participantUid: 'uid-b',
          displayName: 'Sam',
          state: 'failed',
          bytesUploaded: 0,
          error: 'upload never finished',
        }),
      ],
      { t1: 600_000 },
    );
    check('unusable: listed as skipped', result.skipped.length === 1);
    check('unusable: with the reason', result.skipped[0]?.reason === 'upload never finished');
    check('unusable: that person has nothing to render', only(result, 'sam').recordedMs === 0);
    check('unusable: and is all black', only(result, 'sam').blackMs === 600_000);
  }

  // ── A zero-length file ──────────────────────────────────────────────────
  {
    const result = plan([track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' })], { t1: 0 });
    check('empty file: dropped with a reason', result.skipped.length === 1, result.skipped[0]?.reason ?? '');
    check('empty file: nothing to render for them', only(result, 'alex').recordedMs === 0);
  }

  // ── Everyone ends up the same length ────────────────────────────────────
  {
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
        track({ id: 't2', participantUid: 'uid-b', displayName: 'Sam' }),
        track({ id: 't3', participantUid: 'uid-c', displayName: 'Robin', startedAtServer: ORIGIN + 5_000 }),
      ],
      { t1: 600_000, t2: 590_000, t3: 400_000 },
      new Map([['sam', 250]]),
    );
    const lengths = result.participants.map(totalMs);
    check(
      'equal length: every track is exactly the plan length',
      lengths.every((length) => length === result.durationMs),
      `${lengths.join(', ')} vs ${result.durationMs}`,
    );
    check('equal length: and that is at least the session length', result.durationMs >= 600_000);
  }

  // ── A nudge that runs past the end extends everybody ────────────────────
  {
    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex' }),
        track({ id: 't2', participantUid: 'uid-b', displayName: 'Sam' }),
      ],
      { t1: 600_000, t2: 600_000 },
      new Map([['alex', 2_000]]),
    );
    check('nudge past the end: the plan grows to fit', result.durationMs === 602_000);
    check(
      'nudge past the end: the other track is padded to match',
      totalMs(only(result, 'sam')) === 602_000,
    );
  }

  // ── A session with no recorded origin ───────────────────────────────────
  {
    const legacy = buildSessionTimeline(
      { id: 'session-1', startedAtServer: null, stoppedAtServer: null },
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex', startedAtServer: ORIGIN + 10_000 }),
        track({ id: 't2', participantUid: 'uid-b', displayName: 'Sam', startedAtServer: ORIGIN + 12_000 }),
      ],
    );
    const result = buildRenderPlan(legacy, new Map([['t1', 100_000], ['t2', 98_000]]));
    check('no origin: the earliest segment becomes zero', only(result, 'alex').pieces[0]?.kind === 'segment');
    check(
      'no origin: the later one is padded by the real difference',
      shape(only(result, 'sam')) === 'gap(2000) seg0(98000)',
      shape(only(result, 'sam')),
    );
  }

  // ── Grid shapes ─────────────────────────────────────────────────────────
  {
    check('grid: 2 people side by side', gridLayout(2).cols === 2 && gridLayout(2).rows === 1);
    check('grid: 3 across', gridLayout(3).cols === 3 && gridLayout(3).rows === 1);
    check('grid: 4 in a square', gridLayout(4).cols === 2 && gridLayout(4).rows === 2);
    check('grid: 5 in a 3x2 with one blank', gridLayout(5).blanks === 1);
    check('grid: 6 fills a 3x2', gridLayout(6).cols === 3 && gridLayout(6).blanks === 0);
    check('grid: every shape has room for everyone', [1, 2, 3, 4, 5, 6, 7, 9].every((count) => {
      const layout = gridLayout(count);
      return layout.cols * layout.rows >= count;
    }));
    throws('grid: zero people is an error', () => gridLayout(0), /at least one/);

    check(
      'grid: xstack cells are laid out row by row',
      xstackLayout({ cols: 2, rows: 2, blanks: 0 }, 960, 540) === '0_0|960_0|0_540|960_540',
      xstackLayout({ cols: 2, rows: 2, blanks: 0 }, 960, 540),
    );
  }

  // ── Native resolution for per-person tracks ─────────────────────────────
  {
    check(
      'canvas: one 720p segment stays 720p',
      JSON.stringify(nativeCanvas([{ width: 1280, height: 720 }], { width: 1920, height: 1080 })) ===
        JSON.stringify({ width: 1280, height: 720 }),
    );
    check(
      'canvas: 1080p stays 1080p',
      nativeCanvas([{ width: 1920, height: 1080 }], { width: 1280, height: 720 }).height === 1080,
    );
    // A camera that dropped resolution mid-session, or a different camera after
    // rejoining: take the largest of each dimension so nothing is downscaled.
    const mixed = nativeCanvas(
      [
        { width: 1280, height: 720 },
        { width: 640, height: 480 },
      ],
      { width: 1920, height: 1080 },
    );
    check('canvas: mixed sizes take the largest of each dimension',
      mixed.width === 1280 && mixed.height === 720, `${mixed.width}x${mixed.height}`);
    check(
      'canvas: odd dimensions are rounded even for H.264',
      nativeCanvas([{ width: 1281, height: 721 }], { width: 1920, height: 1080 }).width === 1280,
    );
    check(
      'canvas: nothing measurable falls back',
      nativeCanvas([{ width: 0, height: 0 }], { width: 1920, height: 1080 }).width === 1920,
    );
    check(
      'canvas: no segments at all falls back',
      nativeCanvas([], { width: 1280, height: 720 }).height === 720,
    );
  }

  // ── Encoder selection ───────────────────────────────────────────────────
  {
    const base: RenderGeometry = {
      width: 1920,
      height: 1080,
      fps: 30,
      sampleRate: 48_000,
      preset: 'veryfast',
      crf: 18,
    };
    const software = videoEncoderArgs(base, 18).join(' ');
    check('encoder: software uses libx264 with the preset and crf',
      software.includes('libx264') && software.includes('veryfast') && software.includes('-crf 18'),
      software);
    check('encoder: software never passes VideoToolbox options', !software.includes('allow_sw'));

    const hw = videoEncoderArgs({ ...base, hardware: true }, 18).join(' ');
    check(`encoder: --hw uses ${HARDWARE_ENCODER}`, hw.includes(HARDWARE_ENCODER), hw);
    check('encoder: --hw allows the software fallback path', hw.includes('-allow_sw 1'));
    check('encoder: --hw sends no crf, which it does not understand', !hw.includes('-crf'));
    check('encoder: --hw sends no x264 preset', !hw.includes('veryfast'));

    // The two quality scales run in opposite directions; the mapping keeps one
    // --crf flag meaningful under both encoders.
    check('quality: lower crf maps to higher VideoToolbox quality',
      hardwareQuality(18) > hardwareQuality(28), `${hardwareQuality(18)} vs ${hardwareQuality(28)}`);
    check('quality: crf 18 lands in the high range',
      hardwareQuality(18) >= 60 && hardwareQuality(18) <= 75, String(hardwareQuality(18)));
    check('quality: clamped to 1-100 at both extremes',
      hardwareQuality(0) === 100 && hardwareQuality(51) >= 1 && hardwareQuality(51) <= 100,
      `${hardwareQuality(0)} / ${hardwareQuality(51)}`);
  }

  console.log(
    `\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`,
  );
  if (failed > 0) process.exit(1);
}

main();
