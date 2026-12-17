import type { RecordingTrack, Session } from '@/types';

/**
 * Placing each participant's segments on the session timeline.
 *
 * A participant is not a track. One person in one session can produce several
 * recordings — their browser crashed, their machine slept, they rejoined — and
 * each is a separate object in R2 with its own start and end. The finished
 * video must still show that person as ONE tile that goes dark while they were
 * away, not as two tiles that appear and vanish.
 *
 * So the unit here is the participant, and segments are what they are made of.
 * Everything is expressed as milliseconds from the session's zero point, which
 * is the instant the countdown counted down to, because that is the only
 * reference every machine measured itself against.
 *
 * Deliberately pure and free of Firestore and ffmpeg: the sessions page and the
 * render script must agree exactly about where a segment sits, and the only way
 * to be sure of that is for them to call the same function.
 */

export interface PlacedSegment {
  readonly track: RecordingTrack;
  /** Milliseconds from the session origin to this segment's first frame. */
  readonly startMs: number;
  /** Milliseconds from the session origin to its last frame, if known. */
  readonly endMs: number | null;
  readonly durationMs: number | null;
  /**
   * Silence and black needed before this segment: the distance from the
   * previous segment's end, or from the session origin for the first one.
   *
   * Never negative. Overlapping segments are clamped rather than allowed to
   * pull later material backwards — see `overlapMs`.
   */
  readonly gapBeforeMs: number;
  /**
   * How much this segment overlaps the previous one, when clocks disagree.
   *
   * A real overlap cannot happen — one machine cannot record two segments at
   * once — so any overlap is clock error, and its size is a direct measure of
   * how much to trust the placement.
   */
  readonly overlapMs: number;
  /** True when this segment has no usable object in R2. */
  readonly unusable: boolean;
}

export interface ParticipantTimeline {
  readonly participantUid: string;
  readonly displayName: string;
  readonly segments: readonly PlacedSegment[];
  /** Total recorded milliseconds across all their segments. */
  readonly recordedMs: number;
  /** Milliseconds of session during which they were not recording. */
  readonly missingMs: number;
  /** True when more than one segment makes up this person's track. */
  readonly fragmented: boolean;
  /** The worst clock uncertainty across their segments, in ms. */
  readonly uncertaintyMs: number;
}

export interface SessionTimeline {
  readonly sessionId: string;
  /** Session origin in server time: everything above is measured from it. */
  readonly originServer: number;
  /** Length of the session, from origin to the last segment end or the stop. */
  readonly durationMs: number;
  readonly participants: readonly ParticipantTimeline[];
  /** Segments with no finished object, which the render step must skip. */
  readonly unusableSegments: readonly RecordingTrack[];
}

/**
 * The best available start for a segment, in server time.
 *
 * First frame beats recorder start: `MediaRecorder.start()` returns before the
 * encoder has seen anything, and on a cold camera the gap is easily over 100 ms
 * — which would place the whole segment that much too early.
 */
export function segmentStartServer(track: RecordingTrack): number | null {
  return track.firstFrameAtServer ?? track.startedAtServer;
}

function isUsable(track: RecordingTrack): boolean {
  return track.state === 'complete' && track.bytesUploaded > 0 && track.r2Key.length > 0;
}

/**
 * Group tracks into per-participant timelines.
 *
 * Segments are ordered by `segmentIndex`, assigned server-side in the order
 * recording actually began — not by timestamp. A participant whose clock is
 * badly wrong would otherwise have their segments reordered by the very error
 * this structure exists to measure.
 */
export function buildSessionTimeline(
  session: Pick<Session, 'id' | 'startedAtServer' | 'stoppedAtServer'>,
  tracks: readonly RecordingTrack[],
): SessionTimeline {
  // Fall back to the earliest segment start if the session has no origin,
  // which can only happen for sessions recorded before the countdown existed.
  const starts = tracks.map(segmentStartServer).filter((value): value is number => value !== null);
  const originServer =
    session.startedAtServer ?? (starts.length > 0 ? Math.min(...starts) : 0);

  const byParticipant = new Map<string, RecordingTrack[]>();
  for (const track of tracks) {
    const list = byParticipant.get(track.participantUid);
    if (list) list.push(track);
    else byParticipant.set(track.participantUid, [track]);
  }

  const unusableSegments: RecordingTrack[] = [];
  const participants: ParticipantTimeline[] = [];

  for (const [participantUid, group] of byParticipant) {
    const ordered = [...group].sort((a, b) => a.segmentIndex - b.segmentIndex);
    const placed: PlacedSegment[] = [];

    let previousEndMs = 0;
    let recordedMs = 0;
    let uncertaintyMs = 0;

    for (const track of ordered) {
      const startServer = segmentStartServer(track);
      const startMs = startServer === null ? previousEndMs : startServer - originServer;
      const endMs =
        track.endedAtServer !== null
          ? track.endedAtServer - originServer
          : track.durationMs !== null
            ? startMs + track.durationMs
            : null;
      const durationMs = endMs !== null ? Math.max(0, endMs - startMs) : track.durationMs;

      const rawGap = startMs - previousEndMs;
      const unusable = !isUsable(track);
      if (unusable) unusableSegments.push(track);

      placed.push({
        track,
        startMs,
        endMs,
        durationMs,
        gapBeforeMs: Math.max(0, rawGap),
        overlapMs: rawGap < 0 ? -rawGap : 0,
        unusable,
      });

      if (durationMs !== null) recordedMs += durationMs;
      if (endMs !== null) previousEndMs = Math.max(previousEndMs, endMs);
      uncertaintyMs = Math.max(uncertaintyMs, track.clockUncertaintyMs ?? 0);
    }

    participants.push({
      participantUid,
      displayName: ordered[0]?.displayName ?? 'Unknown',
      segments: placed,
      recordedMs,
      missingMs: 0, // filled in below, once the session length is known
      fragmented: placed.length > 1,
      uncertaintyMs,
    });
  }

  const lastEnd = participants.reduce((longest, participant) => {
    const end = participant.segments.reduce(
      (furthest, segment) => Math.max(furthest, segment.endMs ?? segment.startMs),
      0,
    );
    return Math.max(longest, end);
  }, 0);
  const stopMs = session.stoppedAtServer !== null ? session.stoppedAtServer - originServer : 0;
  const durationMs = Math.max(lastEnd, stopMs, 0);

  const withMissing = participants
    .map((participant) => ({
      ...participant,
      missingMs: Math.max(0, durationMs - participant.recordedMs),
    }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  return {
    sessionId: session.id,
    originServer,
    durationMs,
    participants: withMissing,
    unusableSegments,
  };
}
