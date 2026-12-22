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
  cellBoxes,
  escapeDrawtext,
  gridArgs,
  hardwareQuality,
  hexToFfmpegColour,
  tileRects,
  DEFAULT_FRAME_COLOUR,
  isHexColour,
  nativeCanvas,
  roundedMaskArgs,
  videoEncoderArgs,
  HARDWARE_ENCODER,
  type RenderGeometry,
} from '../src/lib/render/commands';
import {
  enhanceChain,
  enhanceStages,
  escapeFilterValue,
  isEnhanceLevel,
  measurementIsUsable,
  parseLoudnormJson,
  DEFAULT_LOUDNESS,
} from '../src/lib/render/audio';
import { parseDuration } from './lib/duration';
import {
  classifyClipping,
  eventSeconds,
  ClipTracker,
  CLIP_CEILING_DB,
  MIN_CLIP_RUN,
} from '../src/lib/render/clipping';
import {
  decideGain,
  parseSilenceSeconds,
  speechGateStages,
  speechReport,
  SPEECH_GATE,
  type LoudnormMeasurement,
} from '../src/lib/render/audio';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { resolveFfmpeg, HOMEBREW_FFMPEG } from './lib/ffmpeg-path';
import { BUNDLED_FONT, fitText, renderLabelPng, useLabelFont } from './lib/label-png';
import {
  LABEL_APPEARANCE,
  labelMaxWidth,
  labelPlacement,
  scaleAppearance,
} from '../src/lib/render/labels';
import {
  buildRenderPlan,
  defaultSampleStart,
  gridLayout,
  parseNudge,
  resolveNudges,
  sliceRenderPlan,
  downloadLabel,
  trackIsClipped,
  trackIsQuiet,
  uniqueSlugs,
  xstackLayout,
  QUIET_TRACK_PEAK_DB,
  type ParticipantPlan,
  type Piece,
  type RenderPlan,
} from '../src/lib/render/plan';
import {
  compositionBoxes,
  needsCompositing,
  tileRects as layoutRects,
  COMPOSITIONS,
} from '../src/lib/render/layout';
import {
  describeSettings,
  focusIndexFor,
  isBackdropColour,
  parseRenderSettings,
  renderCommand,
  renderCommandWithFlags,
  DEFAULT_RENDER_SETTINGS,
  PRESET_BACKDROPS,
  type RenderSettings,
} from '../src/lib/render/settings';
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

interface CellBoxLike {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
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
    micPeakDb: -9,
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

async function main(): Promise<void> {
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

  // ── Durations on the command line ───────────────────────────────────────
  {
    check('duration: bare numbers are seconds', parseDuration('30', '--sample') === 30_000);
    check('duration: 30s', parseDuration('30s', '--sample') === 30_000);
    check('duration: 2m', parseDuration('2m', '--sample') === 120_000);
    check('duration: 1m30s', parseDuration('1m30s', '--sample') === 90_000);
    check('duration: 1500ms', parseDuration('1500ms', '--sample') === 1_500);
    check('duration: fractional seconds', parseDuration('2.5s', '--sample') === 2_500);
    throws('duration: nonsense is rejected', () => parseDuration('soon', '--sample'), /could not read/);
    throws('duration: empty is rejected', () => parseDuration('', '--sample'), /could not read/);
    // "m" must not swallow "ms".
    check('duration: ms is not read as minutes', parseDuration('500ms', '--sample') === 500);
  }

  // ── --sample: slicing the plan ──────────────────────────────────────────
  {
    const full = plan(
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

    // A window wholly inside Alex's first segment.
    const early = sliceRenderPlan(full, 60_000, 30_000);
    check('sample: the window becomes the whole plan', early.durationMs === 30_000);
    check(
      'sample: a segment is entered further in, not restarted',
      shape(only(early, 'alex')) === 'seg0(30000,trim 60000)',
      shape(only(early, 'alex')),
    );
    check(
      'sample: everyone is cut to the same window, so they stay in sync',
      early.participants.every((p) => totalMs(p) === 30_000),
      early.participants.map(totalMs).join(', '),
    );

    // A window straddling the crash gap: segment, black, segment.
    const acrossGap = sliceRenderPlan(full, 230_000, 100_000);
    check(
      'sample: a window across a crash keeps the gap in proportion',
      shape(only(acrossGap, 'alex')) === 'seg0(10000,trim 230000) gap(80000) seg1(10000)',
      shape(only(acrossGap, 'alex')),
    );
    check('sample: and is still the requested length', totalMs(only(acrossGap, 'alex')) === 100_000);

    // A window wholly inside the gap: that person is silent throughout, which
    // is correct and must not become an error.
    const inGap = sliceRenderPlan(full, 260_000, 20_000);
    check(
      'sample: a window inside a crash gap is all black',
      shape(only(inGap, 'alex')) === 'gap(20000)',
      shape(only(inGap, 'alex')),
    );
    check('sample: while the other person is unaffected',
      shape(only(inGap, 'sam')) === 'seg0(20000,trim 260000)', shape(only(inGap, 'sam')));

    // Clamped at the end rather than running past it.
    const tail = sliceRenderPlan(full, 580_000, 60_000);
    check('sample: clamped to the end of the session', tail.durationMs === 20_000);

    throws(
      'sample: a window past the end is an error, not an empty render',
      () => sliceRenderPlan(full, 700_000, 30_000),
      /falls outside/,
    );

    check('sample: default start is a third in', defaultSampleStart(600_000, 30_000) === 200_000);
    check(
      'sample: default start never runs off the end',
      defaultSampleStart(20_000, 30_000) === 0,
      String(defaultSampleStart(20_000, 30_000)),
    );
  }

  // ── Audio enhancement chains ────────────────────────────────────────────
  {
    check('enhance: off is a valid level', isEnhanceLevel('off'));
    check('enhance: nonsense is not', !isEnhanceLevel('medium'));
    check('enhance: off produces no stages', enhanceStages({ level: 'off', denoiser: { kind: 'afftdn' } }).length === 0);

    const light = enhanceChain({ level: 'light', denoiser: { kind: 'afftdn' }, measuring: true });
    check('enhance: high-pass comes first', light.startsWith('highpass=f=80'), light);
    check('enhance: denoise before compression',
      light.indexOf('afftdn') < light.indexOf('acompressor'), light);
    check('enhance: loudness last',
      light.indexOf('acompressor') < light.indexOf('loudnorm'), light);
    check('enhance: measuring pass asks for the stats', light.includes('print_format=json'));
    check('enhance: mono is measured as it will be heard', light.includes('dual_mono=true'));
    // loudnorm hands back 192 kHz; without this the wav silently quadruples.
    check('enhance: resampled back to 48 kHz after loudnorm',
      light.indexOf('aresample=48000') > light.indexOf('loudnorm'), light);

    const strong = enhanceChain({ level: 'strong', denoiser: { kind: 'afftdn' }, measuring: true });
    check('enhance: strong reduces more noise',
      strong.includes('nr=20') && light.includes('nr=10'));
    check('enhance: strong compresses harder',
      strong.includes('ratio=4') && light.includes('ratio=3'));

    const rnnoise = enhanceChain({
      level: 'light',
      denoiser: { kind: 'rnnoise', modelPath: '/models/sh.rnnn' },
      measuring: true,
    });
    check('enhance: RNNoise replaces afftdn', rnnoise.includes('arnndn') && !rnnoise.includes('afftdn'));

    const applied = enhanceChain({
      level: 'light',
      denoiser: { kind: 'afftdn' },
      measured: {
        inputI: -27.4,
        inputTp: -7.19,
        inputLra: 9,
        inputThresh: -38.2,
        targetOffset: -0.47,
      },
    });
    check('enhance: second pass feeds the measurements back', applied.includes('measured_I=-27.4'));
    check('enhance: second pass can use one linear gain', applied.includes('linear=true'));
    check('enhance: second pass does not re-print stats', !applied.includes('print_format'));

    const target = enhanceChain({
      level: 'light',
      denoiser: { kind: 'none' },
      target: { ...DEFAULT_LOUDNESS, i: -14 },
      measuring: true,
    });
    check('enhance: the loudness target is honoured', target.includes('I=-14'));
    check('enhance: a denoiser of none skips that stage', !target.includes('afftdn'));
  }

  // ── loudnorm's own output ───────────────────────────────────────────────
  {
    const stderr = `
[Parsed_loudnorm_3 @ 0x14e704040]
{
	"input_i" : "-27.44",
	"input_tp" : "-7.19",
	"input_lra" : "9.00",
	"input_thresh" : "-38.21",
	"output_i" : "-16.01",
	"output_tp" : "-1.50",
	"output_lra" : "7.20",
	"output_thresh" : "-26.80",
	"normalization_type" : "dynamic",
	"target_offset" : "-0.47"
}`;
    const parsed = parseLoudnormJson(stderr);
    check('loudnorm: measurements are read', parsed?.inputI === -27.44 && parsed?.targetOffset === -0.47,
      JSON.stringify(parsed));
    check('loudnorm: nothing to read gives null', parseLoudnormJson('no json here') === null);
    check('loudnorm: malformed json gives null',
      parseLoudnormJson('{ "input_i" : "oops" }') === null);

    // Several loudnorm instances in one graph: the last belongs to the stage
    // that actually produced the output.
    const twice = parseLoudnormJson(`${stderr}\n{ "input_i" : "-11.00", "input_tp" : "-2.00", "input_lra" : "5.00", "input_thresh" : "-21.00", "target_offset" : "0.10" }`);
    check('loudnorm: the last measurement wins', twice?.inputI === -11, JSON.stringify(twice));

    // Digital silence. A participant's gap measures like this, and so does a
    // sample window that landed inside one.
    check('loudnorm: silence is rejected as unusable', !measurementIsUsable({
      inputI: -70.1, inputTp: -99, inputLra: 0, inputThresh: -70, targetOffset: 0,
    }));
    check('loudnorm: real speech is usable', measurementIsUsable({
      inputI: -27.44, inputTp: -7.19, inputLra: 9, inputThresh: -38.21, targetOffset: -0.47,
    }));
  }

  // ── Escaping ────────────────────────────────────────────────────────────
  {
    check('escape: a path with spaces is quoted',
      escapeFilterValue('/a b/model.rnnn') === "'/a b/model.rnnn'");
    check('escape: a quote in the path is escaped',
      escapeFilterValue("/a'b/m.rnnn") === "'/a\\'b/m.rnnn'");
    // drawtext reads % as strftime and : as its own separator.
    check('drawtext: a colon is escaped', escapeDrawtext('Sam: live') === 'Sam\\: live');
    check('drawtext: a percent is escaped', escapeDrawtext('100%') === '100\\%');
    check('drawtext: an apostrophe becomes a typographic one',
      escapeDrawtext("O'Brien") === 'O\u2019Brien');
  }

  // ── Frame background ────────────────────────────────────────────────────
  {
    check('background: #rrggbb is a colour', isHexColour('#1a2b3c'));
    check('background: bare rrggbb is a colour', isHexColour('1a2b3c'));
    check('background: a path is not a colour', !isHexColour('bg.jpg'));
    check('background: a longer path is not a colour', !isHexColour('art/backdrop.png'));
    check('background: three digits is not enough', !isHexColour('#abc'));
    check('background: converted for ffmpeg', hexToFfmpegColour('#1A2B3C') === '0x1a2b3c');

    const boxes = cellBoxes(2, { width: 1920, height: 1080 }, 24);
    check('cells: two tiles sit side by side', boxes.length === 2 && boxes[0]?.x === 24 && boxes[1]?.x === 984,
      JSON.stringify(boxes));
    check('cells: padding is taken off both sides',
      boxes[0]?.width === 912 && boxes[0]?.height === 1032,
      `${boxes[0]?.width}x${boxes[0]?.height}`);
    check('cells: dimensions stay even for H.264',
      boxes.every((box) => box.width % 2 === 0 && box.height % 2 === 0));
    const six = cellBoxes(6, { width: 1920, height: 1080 }, 16);
    check('cells: six tiles fill a 3x2', six.length === 6 && six[3]?.y === 556, JSON.stringify(six[3]));
    check('cells: no padding gives flush cells', cellBoxes(4, { width: 1920, height: 1080 }, 0)[0]?.width === 960);

    const mask = roundedMaskArgs(400, 300, 24, '/tmp/m.png').join(' ');
    check('mask: one frame only', mask.includes('-frames:v 1'), mask);
    check('mask: greyscale, which is what alphamerge wants', mask.includes('format=gray'));
    check('mask: the expression is quoted so its commas survive', /geq=lum='.*'/.test(mask));
    // A radius larger than the tile would wrap around and invert the shape.
    const clamped = roundedMaskArgs(100, 60, 500, '/tmp/m.png').join(' ');
    check('mask: the radius is clamped to half the shorter side', clamped.includes('30-min'), clamped);
  }

  // ── Grid assembly ───────────────────────────────────────────────────────
  {
    const tiles = [
      { slug: 'alex', mp4: 'a.mp4', displayName: 'Alex', width: 1920, height: 1080 },
      { slug: 'sam', mp4: 's.mp4', displayName: 'Sam', width: 1920, height: 1080 },
    ];
    // Same tiles, shape unknown: `fit` has nothing to fit and falls back.
    const unsized = tiles.map((tile) => ({ ...tile, width: 0, height: 0 }));
    const geometry: RenderGeometry = { width: 1920, height: 1080, fps: 30, sampleRate: 48_000 };

    const plain = gridArgs(tiles, 10_000, 'out.mp4', geometry).join(' ');
    check('grid: no background still uses xstack', plain.includes('xstack'), '');
    check('grid: and no alpha compositing', !plain.includes('alphamerge'));

    const styled = gridArgs(tiles, 10_000, 'out.mp4', geometry, {
      style: { background: '#101014', cellPadding: 24, cornerRadius: 24 },
      maskPaths: ['mask.png', 'mask.png'],
    }).join(' ');
    check('grid: a background switches to overlay compositing',
      styled.includes('overlay=') && !styled.includes('xstack'), '');
    check('grid: tiles get rounded corners', styled.includes('alphamerge'));
    check('grid: every tile gets its own mask input',
      (styled.match(/-i mask\.png/g) ?? []).length === 2);
    check('grid: the background colour is passed to ffmpeg', styled.includes('0x101014'));
    check('grid: output is brought back to yuv420p for H.264', styled.includes('format=yuv420p'));

    throws(
      'grid: a background without a mask is refused',
      () => gridArgs(tiles, 10_000, 'out.mp4', geometry, {
        style: { background: '#101014', cellPadding: 24, cornerRadius: 24 },
      }),
      /needs rounded-corner masks/,
    );
    throws(
      'grid: mismatched audio files are refused',
      () => gridArgs(tiles, 10_000, 'out.mp4', geometry, { audioFiles: ['one.wav'] }),
      /they must match/,
    );

    const labelled = gridArgs(tiles, 10_000, 'out.mp4', geometry, {
      labels: { engine: 'drawtext', fontFile: '/f.ttf', fontSize: 36 },
    }).join(' ');
    check('grid: drawtext labels draw each name',
      labelled.includes("text='Alex'") && labelled.includes("text='Sam'"));
    check('grid: labels are drawn after compositing, never onto a tile',
      labelled.indexOf('xstack') < labelled.indexOf('drawtext'));

    // ── fill and fit ──────────────────────────────────────────────────────
    //
    // Two 16:9 tracks cannot tile a 16:9 frame: side by side each cell is
    // 960x1080, taller than it is wide. Something has to give.
    const sized = [
      { slug: 'alex', mp4: 'a.mp4', displayName: 'Alex', width: 1280, height: 720 },
      { slug: 'sam', mp4: 's.mp4', displayName: 'Sam', width: 1280, height: 720 },
    ];

    const filled = gridArgs(sized, 10_000, 'out.mp4', geometry, { fit: 'fill' }).join(' ');
    check('fit: fill scales up and crops, so no bars appear',
      filled.includes('force_original_aspect_ratio=increase') && filled.includes('crop=960:1080'));
    check('fit: fill never pads', !filled.includes('pad=960:1080'));

    const fitted = gridArgs(sized, 10_000, 'out.mp4', geometry, { fit: 'fit' }).join(' ');
    check('fit: fit scales down and pads, keeping the whole shot',
      fitted.includes('force_original_aspect_ratio=decrease') && fitted.includes('pad=960:1080'));
    check('fit: the bars are the frame colour, not black',
      fitted.includes(`color=${hexToFfmpegColour(DEFAULT_FRAME_COLOUR)}`) &&
        !fitted.includes('pad=960:1080:(ow-iw)/2:(oh-ih)/2,'),
      DEFAULT_FRAME_COLOUR);
    check('fit: fill is the default',
      gridArgs(sized, 10_000, 'out.mp4', geometry).join(' ') === filled);

    // With a background, a letterboxed tile must occupy only its own picture
    // so the backdrop shows around it -- padding would hide the backdrop
    // behind a rectangle of flat colour.
    const rects = tileRects(sized, geometry, 24, 'fit');
    const first = rects[0];
    check('fit: the tile rect keeps the track\'s own shape',
      first !== undefined &&
        Math.abs(first.width / first.height - 1280 / 720) < 0.01,
      first ? `${first.width}x${first.height}` : 'none');
    check('fit: and is centred in its cell',
      first !== undefined && first.y > 24, first ? `y=${first.y}` : 'none');
    check('fit: with fill the tile rect is the whole cell',
      JSON.stringify(tileRects(sized, geometry, 24, 'fill')) ===
        JSON.stringify(cellBoxes(2, geometry, 24)));
    check('fit: a track of unknown size falls back to its cell',
      JSON.stringify(tileRects(unsized, geometry, 24, 'fit')) ===
        JSON.stringify(cellBoxes(2, geometry, 24)));
    // The bug this guards: the render script knew each track's size and
    // never passed it, so every fitted tile fell back to its cell and the
    // bars ended up inside the rounded corners, hiding the background.
    check('fit: a tile that knows its shape does NOT fill its cell',
      tileRects(sized, geometry, 24, 'fit')[0]?.height !==
        cellBoxes(2, geometry, 24)[0]?.height);
    check('fit: every rect is even, so chroma lands on whole samples',
      rects.every((r) => r.x % 2 === 0 && r.y % 2 === 0 && r.width % 2 === 0 && r.height % 2 === 0));

    const framedFit = gridArgs(sized, 10_000, 'out.mp4', geometry, {
      fit: 'fit',
      style: { background: 'bg.jpg', cellPadding: 24, cornerRadius: 24 },
      maskPaths: ['m1.png', 'm2.png'],
    }).join(' ');
    check('fit: with a background the tile is overlaid at its own size',
      first !== undefined && framedFit.includes(`overlay=${first.x}:${first.y}`));
    check('fit: so the mask matches the picture, not the cell',
      framedFit.includes('-i m1.png') && framedFit.includes('-i m2.png'));

    throws(
      'fit: a mask per tile is required',
      () => gridArgs(sized, 10_000, 'out.mp4', geometry, {
        style: { background: 'bg.jpg', cellPadding: 24, cornerRadius: 24 },
        maskPaths: ['only-one.png'],
      }),
      /they must match/,
    );

    // The default engine: PNGs drawn here and composited with overlay, so a
    // build without freetype renders the same video.
    const img = (path: string, width = 200, height = 50) => ({ path, width, height });
    const overlaid = gridArgs(tiles, 10_000, 'out.mp4', geometry, {
      labels: { engine: 'image', images: [img('/l/alex.png'), img('/l/sam.png')], inset: 20 },
    });
    const overlaidText = overlaid.join(' ');
    check('grid: image labels need no drawtext at all', !overlaidText.includes('drawtext'));
    check('grid: each label is its own input',
      overlaidText.includes('-i /l/alex.png') && overlaidText.includes('-i /l/sam.png'));
    check('grid: each label is its own overlay, not one full-frame composite',
      (overlaidText.match(/overlay=/g) ?? []).length === 2);
    check('grid: labels are overlaid after the stack',
      overlaidText.indexOf('xstack') < overlaidText.indexOf('overlay='));
    check('grid: the last label produces the output stream', overlaidText.includes('[vout]'));
    check('grid: labels are stills, held for the full duration',
      (overlaidText.match(/-loop 1/g) ?? []).length === 2);

    // 2x1 grid in 1920x1080: cells are 960 wide, 1080 tall.
    check('grid: a label sits bottom-left of its own tile, inset',
      overlaidText.includes('overlay=20:1010'), overlaidText.match(/overlay=[^ :]*:[0-9]+/)?.[0] ?? '');
    check('grid: the second label sits in the second cell',
      overlaidText.includes('overlay=980:1010'));

    throws(
      'grid: a label per tile is required, in tile order',
      () => gridArgs(tiles, 10_000, 'out.mp4', geometry, {
        labels: { engine: 'image', images: [img('/l/alex.png')], inset: 20 },
      }),
      /they must match/,
    );

    // A label wider than its tile is clamped rather than allowed to run
    // across the next person's face.
    const wide = gridArgs(tiles, 10_000, 'out.mp4', geometry, {
      labels: { engine: 'image', images: [img('/l/a.png', 4000), img('/l/s.png', 4000)], inset: 20 },
    }).join(' ');
    check('grid: an over-wide label is clamped to its tile',
      wide.includes('overlay=0:1010') && wide.includes('overlay=960:1010'));

    const enhanced = gridArgs(tiles, 10_000, 'out.mp4', geometry, {
      audioFiles: ['a.enhanced.wav', 's.enhanced.wav'],
      mixStages: ['loudnorm=I=-16'],
    }).join(' ');
    check('grid: enhanced audio replaces the tiles\' own',
      enhanced.includes('a.enhanced.wav') && enhanced.includes('[2:a][3:a]amix'), '');
    check('grid: the mix gets its own normalisation', enhanced.includes('amix=inputs=2:duration=longest:normalize=0,loudnorm=I=-16'));
  }

  // ── Which ffmpeg ────────────────────────────────────────────────────────
  {
    // A shell with conda or another environment manager active can put a
    // different, usually minimal, ffmpeg first on PATH. The symptom is a
    // filter mysteriously missing, so the binary is chosen explicitly.
    const fromEnv = resolveFfmpeg(null, { FFMPEG_PATH: '/bin/echo' });
    check('ffmpeg: FFMPEG_PATH is used', fromEnv.ffmpeg === '/bin/echo' && fromEnv.reason === 'env');
    check('ffmpeg: ffprobe is taken from the same directory, not PATH',
      fromEnv.ffprobe === 'ffprobe' || fromEnv.ffprobe.startsWith('/bin/'), fromEnv.ffprobe);

    const flagWins = resolveFfmpeg('/bin/echo', { FFMPEG_PATH: '/bin/cat' });
    check('ffmpeg: the flag beats the environment', flagWins.reason === 'flag');

    throws('ffmpeg: a bad flag is refused', () => resolveFfmpeg('/nope/ffmpeg'), /not an executable/);
    throws(
      'ffmpeg: a bad FFMPEG_PATH is refused',
      () => resolveFfmpeg(null, { FFMPEG_PATH: '/nope/ffmpeg' }),
      /not an executable/,
    );

    const fallback = resolveFfmpeg(null, {});
    check('ffmpeg: falls back to Homebrew or PATH',
      fallback.reason === 'homebrew' ? fallback.ffmpeg === HOMEBREW_FFMPEG : fallback.ffmpeg === 'ffmpeg',
      `${fallback.ffmpeg} (${fallback.reason})`);
  }

  // ── Speech gating and the gain cap ──────────────────────────────────────
  //
  // loudnorm will lift anything to the target, including a track of nothing
  // but room noise. At -60 LUFS that is about +45 dB, and the participant who
  // said least arrives in the mix as a wall of hiss.
  {
    const target = DEFAULT_LOUDNESS;
    const measurement = (inputI: number): LoudnormMeasurement => ({
      inputI,
      inputTp: inputI + 12,
      inputLra: 7,
      inputThresh: inputI - 10,
      targetOffset: 0.3,
    });

    const gate = speechGateStages().join(',');
    check('gate: silence is detected and removed',
      gate.includes('silencedetect') && gate.includes('silenceremove'));
    check('gate: detection only logs, so the cut is a separate decision',
      gate.indexOf('silencedetect') < gate.indexOf('silenceremove'));
    check('gate: the threshold is the one in SPEECH_GATE',
      gate.includes(`${SPEECH_GATE.thresholdDb}dB`));
    check('gate: all silence is removed, not just the ends',
      gate.includes('stop_periods=-1'));

    check('gate: silence durations are summed',
      Math.abs(parseSilenceSeconds(
        'silence_duration: 7.000312\nsilence_duration: 7.5\n') - 14.500312) < 1e-6);
    check('gate: no silence reported means none', parseSilenceSeconds('nothing here') === 0);

    const spoke = speechReport('silence_duration: 14\n', 20);
    check('speech: duration is the track minus the silence', Math.abs(spoke.speechSeconds - 6) < 1e-9);
    check('speech: and the fraction follows', Math.abs(spoke.fraction - 0.3) < 1e-9);
    const silent = speechReport('silence_duration: 20\n', 20);
    check('speech: an all-silent track has none', silent.speechSeconds === 0 && silent.little);
    // ffmpeg's own numbers can sum a hair over the duration.
    check('speech: rounding never produces a negative time',
      speechReport('silence_duration: 20.004\n', 20).speechSeconds === 0);
    check('speech: plenty of speech is not flagged',
      !speechReport('silence_duration: 100\n', 600).little);
    check('speech: a few seconds in a long session is flagged',
      speechReport('silence_duration: 597\n', 600).little);

    // The ordinary case: a normal voice, lifted a normal amount.
    const normal = decideGain(target, measurement(-24));
    check('gain: a normal track is normalised to the target',
      normal.verdict === 'normal' && Math.abs(normal.gainDb - 8) < 1e-9);
    check('gain: and its real measurement is handed on unchanged',
      normal.measured?.inputI === -24 && normal.measured.targetOffset === 0.3);

    // The case this exists for.
    const noisy = decideGain(target, measurement(-62));
    check('gain: a track needing +46 dB is capped',
      noisy.verdict === 'capped' && noisy.gainDb === SPEECH_GATE.maxGainDb, String(noisy.gainDb));
    check('gain: the report can say what it wanted', Math.abs(noisy.wantedDb - 46) < 1e-9);
    // The cap deliberately does NOT go through loudnorm: told a measurement
    // that disagrees with what it hears, loudnorm falls back to dynamic
    // normalisation and takes the track to the target anyway.
    check('gain: a capped track is not handed to loudnorm at all',
      noisy.measured === null);

    const capStages = enhanceStages({
      level: 'light', denoiser: { kind: 'none' }, fixedGainDb: noisy.gainDb,
    }).join(',');
    check('cap: it is lifted by an explicit gain instead',
      capStages.includes(`volume=${SPEECH_GATE.maxGainDb.toFixed(2)}dB`), capStages);
    check('cap: with no loudnorm anywhere in the chain', !capStages.includes('loudnorm'));
    check('cap: and a limiter behind it, since +20 dB is where clipping lives',
      capStages.includes('alimiter'));
    check('cap: the limiter must not auto-level, or it undoes the cap',
      capStages.includes('level=false'), capStages);

    check('gain: exactly at the cap is not capped',
      decideGain(target, measurement(target.i - SPEECH_GATE.maxGainDb)).verdict === 'normal');
    check('gain: a loud track is turned DOWN without a floor',
      decideGain(target, measurement(-8)).gainDb === -8);
    check('gain: a custom cap is honoured',
      decideGain(target, measurement(-62), 6).gainDb === 6);

    // Nothing survived the gate.
    const none = decideGain(target, null);
    check('gain: no speech means no normalisation at all',
      none.verdict === 'no-speech' && none.gainDb === 0 && none.measured === null);
    check('gain: digital silence is treated as no speech, not as -70 LUFS',
      decideGain(target, measurement(-91)).verdict === 'no-speech');

    // The chain the measuring pass actually runs.
    const measuring = enhanceStages({
      level: 'light', denoiser: { kind: 'afftdn' }, measuring: true, gateToSpeech: true,
    }).join(',');
    check('chain: the gate sits after the compressor, judging what loudnorm will see',
      measuring.indexOf('acompressor') < measuring.indexOf('silenceremove') &&
        measuring.indexOf('silenceremove') < measuring.indexOf('loudnorm'));
    const writing = enhanceStages({ level: 'light', denoiser: { kind: 'afftdn' } }).join(',');
    check('chain: the track that gets WRITTEN keeps every sample',
      !writing.includes('silenceremove'), writing);
    const unnormalised = enhanceStages({
      level: 'light', denoiser: { kind: 'afftdn' }, skipLoudness: true,
    }).join(',');
    check('chain: a no-speech track is cleaned but not normalised',
      !unnormalised.includes('loudnorm') && unnormalised.includes('highpass'));
  }

  // ── Clipping, measured from the audio ───────────────────────────────────
  //
  // A track was flagged as clipped on a browser reading of +13.8 dBFS when
  // the recording peaked at -5.46 and had not one saturated sample. The flag
  // sent somebody to change system settings to fix nothing.
  {
    const RATE = 48_000;
    const ceiling = Math.pow(10, CLIP_CEILING_DB / 20);
    const feed = (values: readonly number[]) => {
      const tracker = new ClipTracker(RATE);
      for (const value of values) tracker.add(value);
      return tracker.summary();
    };
    const quiet = (count: number) => new Array<number>(count).fill(0.2);
    const pinned = (count: number) => new Array<number>(count).fill(1);

    const clean = feed(quiet(RATE));
    check('clip: ordinary audio has no events', clean.verdict === 'none' && clean.events.length === 0);
    check('clip: and its peak is reported', Math.abs(clean.peakDb - -13.979) < 0.01,
      String(clean.peakDb));
    check('clip: digital silence does not read as 0 dBFS',
      feed(quiet(10).map(() => 0)).peakDb === Number.NEGATIVE_INFINITY);

    // A single sample at the ceiling is a loud peak, not lost audio. This
    // matters: the browser figure came from exactly one reading.
    const lone = feed([...quiet(100), 1, ...quiet(100)]);
    check('clip: one sample at the ceiling is not clipping', lone.verdict === 'none',
      JSON.stringify(lone.events));
    check('clip: but its peak is still reported as full scale', lone.peakDb === 0);
    check('clip: a run shorter than the minimum is not clipping',
      feed([...quiet(100), ...pinned(MIN_CLIP_RUN - 1), ...quiet(100)]).events.length === 0);
    check('clip: a run at the minimum is',
      feed([...quiet(100), ...pinned(MIN_CLIP_RUN), ...quiet(100)]).events.length === 1);

    // Just under the ceiling is loud, not clipped.
    check('clip: -0.2 dBFS is loud, not clipped',
      feed([...quiet(10), ...new Array<number>(50).fill(Math.pow(10, -0.2 / 20)), ...quiet(10)])
        .verdict === 'none');
    check('clip: the ceiling itself counts',
      feed([...quiet(10), ...new Array<number>(50).fill(ceiling), ...quiet(10)]).events.length === 1);
    check('clip: negative peaks clip too, not just positive ones',
      feed([...quiet(10), ...new Array<number>(50).fill(-1), ...quiet(10)]).events.length === 1);

    // Runs close together are one event: a clipping voice saturates on most
    // of a syllable, and counting every half-cycle would report thousands.
    const syllable: number[] = [...quiet(10)];
    for (let burst = 0; burst < 8; burst += 1) {
      syllable.push(...pinned(10), ...quiet(20));
    }
    const grouped = feed(syllable);
    check('clip: runs within the gap are one event', grouped.events.length === 1,
      `${grouped.events.length} events`);
    check('clip: and the event counts every saturated sample in it',
      grouped.events[0]?.samples === 80, String(grouped.events[0]?.samples));

    const apart = feed([...quiet(10), ...pinned(10), ...quiet(RATE), ...pinned(10), ...quiet(10)]);
    check('clip: a second apart is two events', apart.events.length === 2);

    // Where they are, so somebody can listen rather than guess.
    const located = feed([...quiet(RATE), ...pinned(480), ...quiet(100)]);
    const at = located.events[0] ? eventSeconds(located.events[0], RATE) : null;
    check('clip: an event reports when it happened',
      at !== null && Math.abs(at.atSeconds - 1) < 1e-9, String(at?.atSeconds));
    check('clip: and how long it lasted',
      at !== null && Math.abs(at.durationMs - 10) < 1e-9, String(at?.durationMs));

    // The verdicts, which decide what the report tells somebody to do.
    const ev = (samples: number): { startSample: number; endSample: number; samples: number } =>
      ({ startSample: 0, endSample: samples - 1, samples });
    check('verdict: nothing is none', classifyClipping([], 0) === 'none');
    check('verdict: one short event is isolated -- a cough, not a level problem',
      classifyClipping([ev(10)], 0.002) === 'isolated');
    check('verdict: four short events are occasional',
      classifyClipping([ev(10), ev(10), ev(10), ev(10)], 0.002) === 'occasional');
    check('verdict: one long event is sustained',
      classifyClipping([ev(5_000)], 0.1) === 'sustained');
    check('verdict: many events are sustained however short each one is',
      classifyClipping(new Array(25).fill(ev(10)), 0.002) === 'sustained');

    // An event still open when the audio ends must not be lost.
    const toEnd = feed([...quiet(10), ...pinned(500)]);
    check('clip: an event running to the end of the track is still counted',
      toEnd.events.length === 1 && toEnd.events[0]?.samples === 500);
  }

  // ── Labels ──────────────────────────────────────────────────────────────
  {
    check('labels: the bundled font is in the checkout', existsSync(BUNDLED_FONT), BUNDLED_FONT);
    check('labels: and its licence travels with it',
      existsSync(BUNDLED_FONT.replace('Inter-SemiBold.ttf', 'Inter-LICENSE.txt')));
    check('labels: the bundled font loads', useLabelFont() === useLabelFont());

    // Sizes are a fraction of frame height, not constants, or a 30px name
    // would be right at 1080p and unreadable at 4K.
    check('labels: 1080p is the reference size',
      scaleAppearance(LABEL_APPEARANCE, 1080) === LABEL_APPEARANCE);
    const uhd = scaleAppearance(LABEL_APPEARANCE, 2160);
    check('labels: 4K doubles them', uhd.fontSize === LABEL_APPEARANCE.fontSize * 2);
    check('labels: every scaled size stays even',
      [uhd.fontSize, uhd.paddingX, uhd.paddingY, uhd.inset].every((n) => n % 2 === 0));
    check('labels: 720p shrinks them but never to nothing',
      scaleAppearance(LABEL_APPEARANCE, 720).fontSize === 20);

    const tile = { x: 100, y: 200, width: 600, height: 400 };
    const place = labelPlacement(tile, { path: '', width: 150, height: 50 }, 20);
    check('labels: placed bottom-left inside the tile',
      place.x === 120 && place.y === 530, JSON.stringify(place));
    const huge = labelPlacement(tile, { path: '', width: 9_999, height: 9_999 }, 20);
    check('labels: an oversized label is clamped to its own tile, not a neighbour\'s',
      huge.x === tile.x && huge.y === tile.y, JSON.stringify(huge));
    check('labels: a label never gets the whole tile width',
      labelMaxWidth(600, 20) < 600 && labelMaxWidth(600, 20) > 0);
    check('labels: a tiny tile still leaves room for something',
      labelMaxWidth(10, 20) === 48);

    // Measured, not counted: 'WWWW' and 'llll' are the same length and
    // nothing like the same width.
    const width = (text: string) => text.length * 10;
    check('labels: a name that fits is left alone', fitText(width, 'Sam', 100) === 'Sam');
    check('labels: a long one is cut and marked',
      fitText(width, 'Bartholomew Cunningham', 100) === 'Bartholom\u2026',
      fitText(width, 'Bartholomew Cunningham', 100));
    check('labels: the result actually fits', width(fitText(width, 'x'.repeat(99), 100)) <= 100);
    check('labels: an impossible width still returns something drawable',
      fitText(width, 'Sam', 1) === '\u2026');
    const real = (text: string) => text.length;
    check('labels: trailing space is trimmed before the ellipsis',
      fitText(real, 'Sam Smith', 5) === 'Sam\u2026', fitText(real, 'Sam Smith', 5));

    // Draw real ones. A label that measures correctly and comes out blank
    // would pass every assertion above and ship a video with no names on it.
    const dir = await mkdtemp(nodePath.join(tmpdir(), 'studio-labels-'));
    try {
      const alex = await renderLabelPng({
        text: 'Alex',
        outPath: nodePath.join(dir, 'alex.png'),
        tileWidth: 960,
        frameHeight: 1080,
      });
      check('labels: a PNG is written', existsSync(alex.path));
      check('labels: with even dimensions, so it lands on whole chroma samples',
        alex.width % 2 === 0 && alex.height % 2 === 0, `${alex.width}x${alex.height}`);
      check('labels: sized to the text, not the tile',
        alex.width > 40 && alex.width < 300, String(alex.width));

      const png = await readFile(alex.path);
      check('labels: it really is a PNG',
        png.subarray(1, 4).toString('ascii') === 'PNG');

      // A wider name must produce a wider pill. If it does not, the font
      // never loaded and every label is coming out at a fallback width.
      const long = await renderLabelPng({
        text: 'Bartholomew Cunningham',
        outPath: nodePath.join(dir, 'long.png'),
        tileWidth: 960,
        frameHeight: 1080,
      });
      check('labels: a longer name makes a wider label', long.width > alex.width,
        `${alex.width} -> ${long.width}`);
      check('labels: but never wider than its tile allows', long.width <= 960,
        String(long.width));
      check('labels: both are the same height, whatever the name',
        long.height === alex.height);

      // Every label must be the same height whatever the name, or they sit at
      // different distances from the bottom of the frame and the grid looks
      // broken. "Greg" has a descender and "Alex" does not.
      const descender = await renderLabelPng({
        text: 'Greg',
        outPath: nodePath.join(dir, 'greg.png'),
        tileWidth: 960,
        frameHeight: 1080,
      });
      check('labels: a descender does not change the height',
        descender.height === alex.height, `${alex.height} vs ${descender.height}`);

      const empty = await renderLabelPng({
        text: '   ',
        outPath: nodePath.join(dir, 'empty.png'),
        tileWidth: 960,
        frameHeight: 1080,
      });
      check('labels: a blank name still draws something placeable',
        empty.width > 0 && empty.height > 0);

      throws('labels: a missing font file is refused',
        () => useLabelFont('/no/such/font.ttf'), /not found/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // ── Quiet tracks ────────────────────────────────────────────────────────
  {
    // The bug that shipped five renders of one person's camera twice: local
    // files were named `<slug>-<segmentIndex>`, so two people called "Gideon
    // Akinlotan" both got `gideon-akinlotan-0`. The second download
    // overwrote the first and both tiles rendered the same source.
    const a = downloadLabel('Gideon Akinlotan', 0, 'emvcpr2pxy9ezupg');
    const b = downloadLabel('Gideon Akinlotan', 0, 'znwxpxsk92buhe99');
    check('downloads: two people with one name get different file names', a !== b,
      `${a} vs ${b}`);
    check('downloads: the name still ends in the track id',
      a.endsWith('emvcpr2pxy9ezupg'), a);
    check('downloads: and still starts with something readable',
      a.startsWith('gideon-akinlotan-0'), a);
    check('downloads: segments of one person stay distinct',
      downloadLabel('Sam', 0, 't1') !== downloadLabel('Sam', 1, 't2'));

    // Two people with one name is not cosmetic: a slug is a file name and the
    // name --nudge addresses, so a clash overwrites a track and makes one of
    // them unaddressable.
    check('slugs: untouched when nobody clashes',
      JSON.stringify(uniqueSlugs(['alex', 'sam'])) === JSON.stringify(['alex', 'sam']));
    check('slugs: a clash is numbered from the second',
      JSON.stringify(uniqueSlugs(['sam', 'sam'])) === JSON.stringify(['sam', 'sam-2']));
    check('slugs: three of a kind keep counting',
      JSON.stringify(uniqueSlugs(['sam', 'sam', 'sam'])) ===
        JSON.stringify(['sam', 'sam-2', 'sam-3']));
    check('slugs: a name that already looks numbered does not collide',
      JSON.stringify(uniqueSlugs(['sam', 'sam-2', 'sam'])) ===
        JSON.stringify(['sam', 'sam-2', 'sam-3']),
      JSON.stringify(uniqueSlugs(['sam', 'sam-2', 'sam'])));

    const twins = plan(
      [
        track({ id: 'a', participantUid: 'uid-a', displayName: 'Gideon Akinlotan' }),
        track({ id: 'b', participantUid: 'uid-b', displayName: 'Gideon Akinlotan' }),
      ],
      { a: 60_000, b: 60_000 },
    );
    check('slugs: two people with one name get different tracks',
      twins.participants[0]?.slug !== twins.participants[1]?.slug,
      twins.participants.map((p) => p.slug).join(', '));
    check('slugs: and both keep their real display name',
      twins.participants.every((p) => p.displayName === 'Gideon Akinlotan'));

    check('clipping: an unmeasured track is not accused', !trackIsClipped(null));
    check('clipping: a healthy level passes', !trackIsClipped(-11.7));
    check('clipping: full scale is clipping', trackIsClipped(0));
    check('clipping: above full scale certainly is', trackIsClipped(13.8));
    check('clipping: a clipped track is not also called quiet', !trackIsQuiet(13.8));

    check('quiet: an unmeasured track is not accused', !trackIsQuiet(null));
    check('quiet: a healthy level passes', !trackIsQuiet(-12));
    check('quiet: the threshold itself passes', !trackIsQuiet(QUIET_TRACK_PEAK_DB));
    check('quiet: below it is flagged', trackIsQuiet(QUIET_TRACK_PEAK_DB - 0.1));
    // The level the real session recorded at.
    check('quiet: a -42 dBFS track is flagged', trackIsQuiet(-42));

    const result = plan(
      [
        track({ id: 't1', participantUid: 'uid-a', displayName: 'Alex', micPeakDb: -42 }),
        track({ id: 't2', participantUid: 'uid-b', displayName: 'Sam', micPeakDb: -10 }),
        track({ id: 't3', participantUid: 'uid-c', displayName: 'Robin', micPeakDb: null }),
      ],
      { t1: 600_000, t2: 600_000, t3: 600_000 },
    );
    check('quiet: the level reaches the plan', only(result, 'alex').micPeakDb === -42);
    check('quiet: an unmeasured track stays null', only(result, 'robin').micPeakDb === null);

    // Someone who fixed their input mid-session: the loudest of their
    // segments is what counts, or a fixed track would still be flagged.
    const fixed = plan(
      [
        track({ id: 's1', participantUid: 'uid-a', displayName: 'Alex', micPeakDb: -45 }),
        track({
          id: 's2',
          participantUid: 'uid-a',
          displayName: 'Alex',
          segmentIndex: 1,
          startedAtServer: ORIGIN + 320_000,
          micPeakDb: -11,
        }),
      ],
      { s1: 240_000, s2: 280_000 },
    );
    check('quiet: the loudest segment decides, so a fixed input is not flagged',
      only(fixed, 'alex').micPeakDb === -11 && !trackIsQuiet(only(fixed, 'alex').micPeakDb),
      String(only(fixed, 'alex').micPeakDb));
  }

  // ── Arrangements ────────────────────────────────────────────────────────
  //
  // Two of these put one person in a much larger cell than the others, which
  // is the first time this project has had cells of different sizes. The
  // properties worth holding are the ones whose failure is invisible in a
  // still frame and obvious in a finished video: a tile off the edge of the
  // canvas, two tiles on top of each other, or the large cell handed to
  // somebody other than the person who was focused.
  {
    const frame = { width: 1920, height: 1080 };

    const overlaps = (a: CellBoxLike, b: CellBoxLike): boolean =>
      a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

    for (const composition of COMPOSITIONS) {
      for (let count = 1; count <= 6; count += 1) {
        for (const padding of [0, 24]) {
          const boxes = compositionBoxes(composition, count, frame, padding);
          check(
            `layout: ${composition} gives ${count} tile(s) a cell each (padding ${padding})`,
            boxes.length === count,
            `${boxes.length}`,
          );
          check(
            `layout: ${composition} keeps every cell inside the frame (${count}, padding ${padding})`,
            boxes.every(
              (box) =>
                box.x >= 0 &&
                box.y >= 0 &&
                box.x + box.width <= frame.width &&
                box.y + box.height <= frame.height,
            ),
            boxes.map((box) => `${box.width}x${box.height}+${box.x}+${box.y}`).join(' '),
          );
          check(
            `layout: ${composition} never overlaps two cells (${count}, padding ${padding})`,
            boxes.every((box, index) => boxes.slice(index + 1).every((other) => !overlaps(box, other))),
          );
          check(
            `layout: ${composition} keeps every cell even, so chroma lands on whole samples (${count}, padding ${padding})`,
            boxes.every(
              (box) =>
                box.x % 2 === 0 && box.y % 2 === 0 && box.width % 2 === 0 && box.height % 2 === 0,
            ),
          );
        }
      }
    }

    // The large cell is the point of these two, so it has to actually be
    // larger -- and it has to follow the focused person, not the first one.
    for (const composition of ['speaker', 'spotlight'] as const) {
      for (let count = 2; count <= 6; count += 1) {
        for (let focus = 0; focus < count; focus += 1) {
          const boxes = compositionBoxes(composition, count, frame, 24, focus);
          const area = (index: number): number => {
            const box = boxes[index];
            return box ? box.width * box.height : 0;
          };
          const biggest = boxes.reduce(
            (best, box, index) => (box.width * box.height > area(best) ? index : best),
            0,
          );
          check(
            `layout: ${composition} gives tile ${focus} of ${count} the large cell`,
            biggest === focus,
            `biggest was ${biggest}`,
          );
        }
      }
    }

    check('layout: only grid can be tiled by xstack',
      !needsCompositing('grid') && needsCompositing('speaker') && needsCompositing('spotlight'));

    // A focus index nobody can honour must not throw or silently drop a tile:
    // it falls back to the first person, who definitely exists.
    const strayFocus = compositionBoxes('speaker', 3, frame, 24, 9);
    check('layout: a focus index out of range falls back to the first tile',
      strayFocus.length === 3 &&
        JSON.stringify(strayFocus) === JSON.stringify(compositionBoxes('speaker', 3, frame, 24, 0)));

    // Fitting applies inside whatever cell the arrangement handed out, so a
    // 16:9 track in the large speaker cell keeps its shape there too.
    const three = [
      { width: 1920, height: 1080 },
      { width: 1280, height: 720 },
      { width: 1280, height: 720 },
    ];
    const fitted = layoutRects(three, frame, 24, 'fit', { composition: 'speaker', focusIndex: 1 });
    check('layout: fit keeps the track shape in the large cell too',
      fitted[1] !== undefined && Math.abs(fitted[1].width / fitted[1].height - 16 / 9) < 0.02,
      fitted[1] ? `${fitted[1].width}x${fitted[1].height}` : 'none');
  }

  // ── Grid assembly for the new arrangements ──────────────────────────────
  {
    const geometry: RenderGeometry = { width: 1920, height: 1080, fps: 30, sampleRate: 48_000 };
    const tiles = [
      { slug: 'alex', mp4: 'a.mp4', displayName: 'Alex', width: 1920, height: 1080 },
      { slug: 'sam', mp4: 's.mp4', displayName: 'Sam', width: 1280, height: 720 },
      { slug: 'kit', mp4: 'k.mp4', displayName: 'Kit', width: 1280, height: 720 },
    ];

    const speaker = gridArgs(tiles, 10_000, 'out.mp4', geometry, {
      composition: 'speaker',
      focusIndex: 1,
    }).join(' ');
    check('speaker: xstack cannot tile it, so it is composited',
      !speaker.includes('xstack') && speaker.includes('overlay='));
    check('speaker: with no backdrop of its own it composites onto the frame colour',
      speaker.includes(`color=c=${hexToFfmpegColour(DEFAULT_FRAME_COLOUR)}`));
    check('speaker: square corners need no mask, so none is demanded',
      !speaker.includes('alphamerge'));

    const boxes = compositionBoxes('speaker', 3, geometry, 0, 1);
    check('speaker: the focused tile is overlaid at the large cell',
      boxes[1] !== undefined && speaker.includes(`overlay=${boxes[1].x}:${boxes[1].y}`),
      boxes[1] ? `${boxes[1].x},${boxes[1].y}` : 'none');

    // Labels have to follow the arrangement. Drawing them at grid positions
    // would put one person's name under another person's face, which is the
    // exact class of mistake this project has already paid for once.
    const labelled = gridArgs(tiles, 10_000, 'out.mp4', geometry, {
      composition: 'spotlight',
      focusIndex: 2,
      labels: { engine: 'drawtext', fontFile: '/f.ttf', fontSize: 36 },
    }).join(' ');
    const spotlight = compositionBoxes('spotlight', 3, geometry, 0, 2);
    check('spotlight: labels are placed from the same arrangement as the tiles',
      spotlight[2] !== undefined && labelled.includes(`x=${spotlight[2].x + 22}`),
      spotlight[2] ? `x=${spotlight[2].x + 22}` : 'none');

    // A grid with no background still takes the cheap path -- the whole point
    // of keeping xstack around.
    check('grid: the default arrangement is untouched by any of this',
      gridArgs(tiles, 10_000, 'out.mp4', geometry).join(' ').includes('xstack'));
  }

  // ── Render settings ─────────────────────────────────────────────────────
  //
  // These are read from a document somebody else wrote: an older build of the
  // app, or a hand edit in the Firestore console. Parsing must never throw,
  // because a render that dies over a field it cannot read is strictly worse
  // than one that renders the default and says so.
  {
    check('settings: nothing saved means the defaults',
      JSON.stringify(parseRenderSettings(null).settings) ===
        JSON.stringify(DEFAULT_RENDER_SETTINGS));
    check('settings: and no complaints about it',
      parseRenderSettings(undefined).problems.length === 0);

    const good = parseRenderSettings({
      composition: 'speaker',
      focusParticipantUid: 'uid-b',
      fit: 'fit',
      backdrop: { kind: 'colour', colour: '#1B2027' },
      labels: true,
      enhance: 'strong',
      cellPadding: 32,
      cornerRadius: 16,
    });
    check('settings: a complete document round-trips', good.problems.length === 0,
      good.problems.join('; '));
    check('settings: the arrangement is kept', good.settings.composition === 'speaker');
    check('settings: a colour is normalised to lower case',
      good.settings.backdrop.kind === 'colour' && good.settings.backdrop.colour === '#1b2027');

    const bad = parseRenderSettings({
      composition: 'hexagons',
      fit: 'squash',
      enhance: 'maximum',
      labels: 'yes',
      cellPadding: -5,
      backdrop: { kind: 'colour', colour: 'rebeccapurple' },
    });
    check('settings: every unreadable field falls back on its own',
      bad.settings.composition === 'grid' &&
        bad.settings.fit === 'fill' &&
        bad.settings.enhance === 'light' &&
        bad.settings.labels === false &&
        bad.settings.cellPadding === DEFAULT_RENDER_SETTINGS.cellPadding &&
        bad.settings.backdrop.kind === 'none');
    check('settings: and says so once per field, in words',
      bad.problems.length === 6, `${bad.problems.length}: ${bad.problems.join(' | ')}`);
    check('settings: a bad document never throws',
      parseRenderSettings('not even an object').problems.length === 1);

    const unknownPreset = parseRenderSettings({ backdrop: { kind: 'preset', id: 'aurora' } });
    check('settings: a preset this build does not have is dropped, not fatal',
      unknownPreset.settings.backdrop.kind === 'none' && unknownPreset.problems.length === 1);
    const knownPreset = PRESET_BACKDROPS[0];
    check('settings: a preset it does have survives',
      knownPreset !== undefined &&
        parseRenderSettings({ backdrop: { kind: 'preset', id: knownPreset.id } }).settings.backdrop
          .kind === 'preset');

    // A local path is a command-line thing and must never be storable: the
    // render may happen on a different machine, where that path is nothing.
    const localFile = parseRenderSettings({ backdrop: { kind: 'file', path: '/tmp/x.jpg' } });
    check('settings: a local file path cannot be saved on a session',
      localFile.settings.backdrop.kind === 'none' && localFile.problems.length === 1,
      localFile.problems.join('; '));
    check('settings: and the refusal says to upload it instead',
      /upload the image/.test(localFile.problems[0] ?? ''));

    const halfImage = parseRenderSettings({ backdrop: { kind: 'image', backdropId: 'abc' } });
    check('settings: an uploaded backdrop with no object key is dropped',
      halfImage.settings.backdrop.kind === 'none' && halfImage.problems.length === 1);

    check('settings: #rrggbb is the only colour spelling accepted',
      isBackdropColour('#101014') && !isBackdropColour('101014') && !isBackdropColour('#fff'));

    // Focus is held as a uid, resolved against the people actually rendered.
    const focused: RenderSettings = { ...DEFAULT_RENDER_SETTINGS, focusParticipantUid: 'uid-b' };
    check('settings: focus resolves to that person\'s tile',
      focusIndexFor(focused, ['uid-a', 'uid-b', 'uid-c']) === 1);
    check('settings: focus on somebody with no usable track falls back to the first',
      focusIndexFor(focused, ['uid-a', 'uid-c']) === 0);
    check('settings: focusing nobody means the first person',
      focusIndexFor(DEFAULT_RENDER_SETTINGS, ['uid-a', 'uid-b']) === 0);

    check('settings: the copyable command names the session and nothing else',
      renderCommand('abc123') === 'npm run render -- abc123 --hw');
    const flags = renderCommandWithFlags('abc123', good.settings);
    check('settings: the flag form ignores the saved settings it is reproducing',
      flags.includes('--ignore-settings'));
    check('settings: and spells every choice out',
      flags.includes('--compose speaker') &&
        flags.includes('--layout fit') &&
        flags.includes('--enhance strong') &&
        flags.includes('--labels') &&
        flags.includes('--background #1b2027'),
      flags);
    check('settings: labels off is an explicit flag, not an omission',
      renderCommandWithFlags('abc123', DEFAULT_RENDER_SETTINGS).includes('--no-labels'));
    check('settings: no backdrop is explicit too, so a session cannot sneak one in',
      renderCommandWithFlags('abc123', DEFAULT_RENDER_SETTINGS).includes('--no-background'));
    check('settings: the one-line description names every choice',
      describeSettings(good.settings) ===
        'speaker · fit · backdrop #1b2027 · labels · enhance strong · no captions',
      describeSettings(good.settings));
    // Captions default to off, and the description says so rather than staying
    // silent: a report that mentions captions only when they are on cannot be
    // read as evidence that they were off.
    check('settings: captions default to off, explicitly',
      !DEFAULT_RENDER_SETTINGS.captions.enabled &&
        describeSettings(DEFAULT_RENDER_SETTINGS).includes('no captions'));
    check('settings: captions on name their size and whether names are shown',
      describeSettings({
        ...DEFAULT_RENDER_SETTINGS,
        captions: { enabled: true, speakerNames: true, size: 'large', position: 'auto' },
      }).includes('captions large auto with names'));
    check('settings: captions off is an explicit flag too',
      renderCommandWithFlags('abc123', DEFAULT_RENDER_SETTINGS).includes('--no-captions'));
    check('settings: captions on spell out size and names as flags',
      (() => {
        const flags = renderCommandWithFlags('abc123', {
          ...DEFAULT_RENDER_SETTINGS,
          captions: { enabled: true, speakerNames: false, size: 'small', position: 'bottom' },
        });
        return flags.includes('--captions') &&
          flags.includes('--caption-size small') &&
          flags.includes('--caption-position bottom') &&
          flags.includes('--no-caption-names');
      })());
    check('settings: an unreadable captions field leaves captions OFF',
      (() => {
        const parsed = parseRenderSettings({ captions: 'yes please' });
        return !parsed.settings.captions.enabled && parsed.problems.length === 1;
      })());
    check('settings: captions are placed automatically unless told otherwise',
      DEFAULT_RENDER_SETTINGS.captions.position === 'auto');
    check('settings: a caption position round-trips through the store',
      (() => {
        const parsed = parseRenderSettings({ captions: { enabled: true, position: 'top' } });
        return parsed.settings.captions.position === 'top' && parsed.problems.length === 0;
      })());
    check('settings: an unknown caption position falls back to auto and says so',
      (() => {
        const parsed = parseRenderSettings({ captions: { enabled: true, position: 'middle' } });
        return parsed.settings.captions.enabled &&
          parsed.settings.captions.position === 'auto' &&
          parsed.problems.some((problem) => problem.includes('middle'));
      })());
    check('settings: an unknown caption size defaults without turning captions off',
      (() => {
        const parsed = parseRenderSettings({ captions: { enabled: true, size: 'enormous' } });
        return parsed.settings.captions.enabled &&
          parsed.settings.captions.size === 'medium' &&
          parsed.problems.some((problem) => problem.includes('enormous'));
      })());
  }

  console.log(
    `\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`,
  );
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
