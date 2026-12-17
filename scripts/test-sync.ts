#!/usr/bin/env tsx
/**
 * Tests for clock-offset estimation and segment placement.
 *
 * Both are arithmetic whose output nobody can eyeball. A clock offset that is
 * wrong by 300 ms looks exactly like one that is right, and a segment placed
 * 300 ms early produces a finished video that is subtly, unfixably out of sync
 * without ever looking broken in the UI. So they are tested against cases with
 * known answers.
 *
 * Usage:  npm run test:sync
 */
import { summarizeProbes, type ClockProbe } from '../src/lib/sync/clock';
import { buildSessionTimeline, segmentStartServer } from '../src/lib/sessions/segments';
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

function probe(roundTripMs: number, offsetMs: number): ClockProbe {
  return { roundTripMs, offsetMs };
}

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
    width: 1280,
    height: 720,
    frameRate: 30,
    audioSampleRate: 48_000,
    audioChannelCount: 1,
    micPeakDb: -9,
    r2Key: `sessions/session-1/${partial.id}.mkv`,
    uploadId: null,
    partsUploaded: 3,
    bytesUploaded: 10_000,
    sessionStartedAtServer: 1_000_000,
    startedAtServer: null,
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

const session: Pick<Session, 'id' | 'startedAtServer' | 'stoppedAtServer'> = {
  id: 'session-1',
  startedAtServer: 1_000_000,
  stoppedAtServer: 1_600_000, // 600 s session
};

function main(): void {
  // ── Clock offset ─────────────────────────────────────────────────────────
  {
    check('clock: no probes gives no estimate', summarizeProbes([]) === null);

    // All probes agree; the answer is that agreement.
    const agreed = summarizeProbes([
      probe(20, 150),
      probe(24, 150),
      probe(22, 150),
      probe(30, 150),
    ]);
    check('clock: consistent probes give the agreed offset', agreed?.offsetMs === 150);
    check(
      'clock: uncertainty is half the fastest round trip',
      agreed?.uncertaintyMs === 10 && agreed.minRoundTripMs === 20,
      `±${agreed?.uncertaintyMs} from rtt ${agreed?.minRoundTripMs}`,
    );

    // One probe stuck behind a retransmit. Slow probes are always biased, so
    // the fast ones must win — a mean would be dragged a long way here.
    const withOutlier = summarizeProbes([
      probe(20, 100),
      probe(22, 102),
      probe(24, 98),
      probe(900, 500),
    ]);
    check(
      'clock: a slow outlier does not move the estimate',
      withOutlier !== null && Math.abs(withOutlier.offsetMs - 100) <= 2,
      `offset ${withOutlier?.offsetMs}`,
    );

    // The fastest half is kept; with 4 probes that is 2.
    const trimmed = summarizeProbes([probe(10, 0), probe(12, 2), probe(500, 90), probe(600, 95)]);
    check(
      'clock: only the fastest half is kept',
      trimmed?.samples === 2 && Math.abs(trimmed.offsetMs - 1) <= 1,
      `${trimmed?.samples} samples, offset ${trimmed?.offsetMs}`,
    );

    check('clock: a single probe is used rather than discarded', summarizeProbes([probe(40, 7)])?.offsetMs === 7);

    // A negative offset means this machine's clock is ahead of the server's.
    check('clock: a clock running fast gives a negative offset', summarizeProbes([probe(20, -2_500), probe(22, -2_500)])?.offsetMs === -2_500);
  }

  // ── Segment placement: the simple case ───────────────────────────────────
  {
    const timeline = buildSessionTimeline(session, [
      track({
        id: 't1',
        firstFrameAtServer: 1_000_200,
        startedAtServer: 1_000_100,
        endedAtServer: 1_600_000,
        durationMs: 599_800,
      }),
    ]);
    const first = timeline.participants[0]?.segments[0];
    check(
      'placement: first frame is preferred over recorder start',
      segmentStartServer(track({ id: 'x', startedAtServer: 5, firstFrameAtServer: 9 })) === 9,
    );
    check('placement: a single segment starts at its own offset', first?.startMs === 200);
    check('placement: and ends at the session stop', first?.endMs === 600_000);
    check('placement: with no gap before it', first?.gapBeforeMs === 200);
    check('placement: session length comes from the stop', timeline.durationMs === 600_000);
    check('placement: one segment is not fragmented', timeline.participants[0]?.fragmented === false);
  }

  // ── The crash case: two segments, one person, one gap ────────────────────
  {
    const timeline = buildSessionTimeline(session, [
      track({
        id: 'before',
        segmentIndex: 0,
        firstFrameAtServer: 1_000_000,
        endedAtServer: 1_120_000, // crashed at +120 s
        durationMs: 120_000,
      }),
      track({
        id: 'after',
        segmentIndex: 1,
        firstFrameAtServer: 1_200_000, // rejoined at +200 s
        endedAtServer: 1_600_000,
        durationMs: 400_000,
      }),
    ]);

    check('crash: both segments belong to ONE participant', timeline.participants.length === 1);
    const person = timeline.participants[0];
    check('crash: the participant is marked fragmented', person?.fragmented === true);
    check('crash: segments are in index order', person?.segments.map((s) => s.track.id).join(',') === 'before,after');
    check('crash: the first segment starts at zero', person?.segments[0]?.startMs === 0);
    check('crash: the second starts where it really did', person?.segments[1]?.startMs === 200_000);
    check(
      'crash: the gap between them is 80 s of black and silence',
      person?.segments[1]?.gapBeforeMs === 80_000,
      `${(person?.segments[1]?.gapBeforeMs ?? 0) / 1000}s`,
    );
    check('crash: recorded time excludes the gap', person?.recordedMs === 520_000);
    check('crash: missing time is the gap', person?.missingMs === 80_000);
  }

  // ── Two people, one of whom joined late ──────────────────────────────────
  {
    const timeline = buildSessionTimeline(session, [
      track({ id: 'a', participantUid: 'uid-a', displayName: 'Alex', firstFrameAtServer: 1_000_000, endedAtServer: 1_600_000, durationMs: 600_000 }),
      track({ id: 'b', participantUid: 'uid-b', displayName: 'Blair', firstFrameAtServer: 1_300_000, endedAtServer: 1_600_000, durationMs: 300_000 }),
    ]);
    check('late join: two participants, one segment each', timeline.participants.length === 2);
    const blair = timeline.participants.find((p) => p.displayName === 'Blair');
    check('late join: the late arrival starts 300 s in', blair?.segments[0]?.startMs === 300_000);
    check('late join: and is credited 300 s of missing time', blair?.missingMs === 300_000);
    check('late join: participants are sorted by name', timeline.participants[0]?.displayName === 'Alex');
  }

  // ── Clock disagreement: an impossible overlap is clamped, not hidden ─────
  {
    const timeline = buildSessionTimeline(session, [
      track({ id: 's1', segmentIndex: 0, firstFrameAtServer: 1_000_000, endedAtServer: 1_100_000, durationMs: 100_000 }),
      // Starts 500 ms BEFORE the previous one ended, which cannot really
      // happen: one machine cannot record two segments at once.
      track({ id: 's2', segmentIndex: 1, firstFrameAtServer: 1_099_500, endedAtServer: 1_200_000, durationMs: 100_500 }),
    ]);
    const second = timeline.participants[0]?.segments[1];
    check('overlap: the gap is clamped to zero, never negative', second?.gapBeforeMs === 0);
    check('overlap: and reported as a measured overlap', second?.overlapMs === 500, `${second?.overlapMs}ms`);
  }

  // ── Unusable segments are separated out ──────────────────────────────────
  {
    const timeline = buildSessionTimeline(session, [
      track({ id: 'ok', segmentIndex: 0, firstFrameAtServer: 1_000_000, endedAtServer: 1_100_000, durationMs: 100_000 }),
      track({ id: 'failed', segmentIndex: 1, state: 'failed', bytesUploaded: 0, error: 'Upload failed' }),
    ]);
    check('unusable: a failed segment is listed', timeline.unusableSegments.map((t) => t.id).join(',') === 'failed');
    check('unusable: and flagged on the segment', timeline.participants[0]?.segments[1]?.unusable === true);
    check('unusable: a complete segment is not', timeline.participants[0]?.segments[0]?.unusable === false);
  }

  // ── A session with no origin still places segments ───────────────────────
  {
    const timeline = buildSessionTimeline(
      { id: 'legacy', startedAtServer: null, stoppedAtServer: null },
      [
        track({ id: 'l1', firstFrameAtServer: 5_000_000, endedAtServer: 5_060_000, durationMs: 60_000 }),
        track({ id: 'l2', participantUid: 'uid-b', displayName: 'Blair', firstFrameAtServer: 5_010_000, endedAtServer: 5_060_000, durationMs: 50_000 }),
      ],
    );
    check(
      'legacy: the origin falls back to the earliest segment',
      timeline.originServer === 5_000_000,
    );
    check('legacy: the earliest segment starts at zero', timeline.participants[0]?.segments[0]?.startMs === 0);
    check('legacy: the later one keeps its 10 s offset', timeline.participants[1]?.segments[0]?.startMs === 10_000);
    check('legacy: duration comes from the furthest end', timeline.durationMs === 60_000);
  }

  // ── No tracks at all ─────────────────────────────────────────────────────
  {
    const timeline = buildSessionTimeline(session, []);
    check('empty: no participants', timeline.participants.length === 0);
    check('empty: duration still comes from the stop', timeline.durationMs === 600_000);
  }

  console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
  if (failed > 0) process.exit(1);
}

main();
