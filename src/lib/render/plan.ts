import { slugify } from '@/lib/ids';
import type { ParticipantTimeline, SessionTimeline } from '@/lib/sessions/segments';

/**
 * Turning a session timeline into something ffmpeg can be told to build.
 *
 * Kept pure and free of ffmpeg, Firestore and the filesystem for the same
 * reason slicing.ts is: the arithmetic here decides where every frame of the
 * finished video sits, and arithmetic that can only be checked by rendering a
 * two-gigabyte file and watching it is arithmetic nobody checks.
 *
 * The shape of the output: one plan per participant, made of pieces laid end to
 * end. A piece is either a stretch of their real recording or a stretch of black
 * and silence. Concatenating the pieces gives one continuous track that starts
 * at the session's zero point and runs the full length of the session — which
 * is what makes the separate tracks editable as a set, since every one of them
 * has the same length and the same origin.
 */

/** A stretch of black and silence where this person was not recording. */
export interface GapPiece {
  readonly kind: 'gap';
  readonly durationMs: number;
}

/** A stretch of real recording. */
export interface SegmentPiece {
  readonly kind: 'segment';
  readonly trackId: string;
  readonly segmentIndex: number;
  readonly r2Key: string;
  /** Milliseconds to drop from the head of the file before using it. */
  readonly trimStartMs: number;
  /** Milliseconds of the file to use, after the trim. */
  readonly durationMs: number;
}

export type Piece = GapPiece | SegmentPiece;

export interface DroppedSegment {
  readonly trackId: string;
  readonly segmentIndex: number;
  readonly reason: string;
}

export interface ParticipantPlan {
  readonly participantUid: string;
  readonly displayName: string;
  /** Matches the slug in the R2 object key, which is what --nudge names. */
  readonly slug: string;
  /** The manual offset applied to this person, in ms. */
  readonly nudgeMs: number;
  readonly pieces: readonly Piece[];
  /** Milliseconds of real recording in the finished track. */
  readonly recordedMs: number;
  /** Milliseconds of black and silence in the finished track. */
  readonly blackMs: number;
  readonly fragmented: boolean;
  readonly uncertaintyMs: number;
  readonly dropped: readonly DroppedSegment[];
  /**
   * Loudest sample this person's microphone produced, in dBFS, across their
   * segments. Null when nobody measured it, which reads differently from
   * "measured and quiet" and must stay distinguishable.
   */
  readonly micPeakDb: number | null;
}

export interface RenderPlan {
  readonly sessionId: string;
  /** Every participant track is exactly this long. */
  readonly durationMs: number;
  readonly participants: readonly ParticipantPlan[];
  /** Segments with no usable object in R2, which were left out. */
  readonly skipped: readonly DroppedSegment[];
}

export interface PlanOptions {
  /** Manual per-participant offsets, keyed by slug. Positive moves later. */
  readonly nudges?: ReadonlyMap<string, number>;
}

/**
 * Parse one `--nudge name=+40ms` value.
 *
 * Accepts `ms` or a bare number of milliseconds, and `s` for whole seconds,
 * because somebody will inevitably try it. A sign is optional; positive moves
 * the person later, which is the direction people reach for when somebody
 * looks early.
 */
export function parseNudge(value: string): { readonly name: string; readonly offsetMs: number } {
  const separator = value.lastIndexOf('=');
  if (separator <= 0) {
    throw new Error(`--nudge needs the form name=offset, for example "windows=+40ms". Got "${value}".`);
  }
  const name = value.slice(0, separator).trim();
  const raw = value.slice(separator + 1).trim();
  const match = /^([+-]?)(\d+(?:\.\d+)?)(ms|s)?$/.exec(raw);
  if (!name || !match) {
    throw new Error(`Could not read the offset in "${value}". Try "windows=+40ms" or "windows=-25".`);
  }
  const [, sign, digits, unit] = match;
  const magnitude = Number(digits) * (unit === 's' ? 1_000 : 1);
  const offsetMs = Math.round(sign === '-' ? -magnitude : magnitude);
  return { name, offsetMs };
}

/**
 * Resolve `--nudge` values against the people actually in the session.
 *
 * A name that matches nobody is an error rather than a warning. The whole point
 * of the flag is to fix one person by ear, so a typo that silently nudges
 * nobody would send you back to re-watch a render that did not change.
 */
/**
 * Make every participant's slug unique.
 *
 * A slug is a file name (`tracks/<slug>.mp4`) and the name --nudge addresses,
 * so two people who share one are not a cosmetic problem: the second track
 * silently overwrites the first, the grid shows the same person twice, and
 * neither of them can be nudged. Two guests called "Sam", or one person who
 * joined from a laptop and a phone, is all it takes.
 *
 * The first keeps the bare slug and the rest are numbered in participant
 * order, so a session where nobody clashes is completely unaffected.
 */
export function uniqueSlugs(slugs: readonly string[]): string[] {
  const used = new Set<string>();
  return slugs.map((slug) => {
    if (!used.has(slug)) {
      used.add(slug);
      return slug;
    }
    let suffix = 2;
    while (used.has(`${slug}-${suffix}`)) suffix += 1;
    const unique = `${slug}-${suffix}`;
    used.add(unique);
    return unique;
  });
}

/**
 * The local file name for one track's download.
 *
 * It ends in the track id, and that is the whole point. The name used to be
 * `<slug>-<segmentIndex>`, which two participants called "Gideon Akinlotan"
 * both resolved to: the second download overwrote the first, both track ids
 * were mapped to that one file, and every tile in the grid showed the same
 * camera. The slug stays so the downloads directory is readable; the track id
 * is what makes it unique, because it is unique by construction.
 */
export function downloadLabel(
  displayName: string,
  segmentIndex: number,
  trackId: string,
): string {
  return `${slugify(displayName)}-${segmentIndex}-${trackId}`;
}

export function resolveNudges(
  values: readonly string[],
  participants: readonly { readonly slug: string; readonly displayName: string }[],
): Map<string, number> {
  const bySlug = new Map<string, number>();
  const known = new Set(participants.map((participant) => participant.slug));
  for (const value of values) {
    const { name, offsetMs } = parseNudge(value);
    const slug = slugify(name);
    if (!known.has(slug)) {
      const list = participants.map((participant) => participant.slug).sort().join(', ');
      throw new Error(`--nudge "${value}" names "${name}", who is not in this session. Names are: ${list}`);
    }
    bySlug.set(slug, (bySlug.get(slug) ?? 0) + offsetMs);
  }
  return bySlug;
}

function planParticipant(
  participant: ParticipantTimeline,
  slug: string,
  durations: ReadonlyMap<string, number>,
  nudgeMs: number,
): Omit<ParticipantPlan, 'pieces'> & { pieces: Piece[]; cursorMs: number } {
  const pieces: Piece[] = [];
  const dropped: DroppedSegment[] = [];
  let cursorMs = 0;
  let recordedMs = 0;
  let blackMs = 0;

  for (const segment of participant.segments) {
    const { track } = segment;
    if (segment.unusable) continue; // reported once, at the session level

    // The probed length of the file beats the recorded timestamps: a segment
    // cut short by a crash has a real duration the timestamps know nothing
    // about, and stretching black over the difference is better than lying
    // about where the next segment starts.
    const fileMs = durations.get(track.id) ?? segment.durationMs ?? 0;
    if (fileMs <= 0) {
      dropped.push({
        trackId: track.id,
        segmentIndex: track.segmentIndex,
        reason: 'the file has no usable duration',
      });
      continue;
    }

    const startMs = segment.startMs + nudgeMs;
    let trimStartMs = 0;
    let durationMs = fileMs;

    if (startMs < cursorMs) {
      // Either two segments overlap because a clock is wrong, or a negative
      // nudge pulled this person before the session origin. Both are fixed by
      // trimming the head rather than by moving the segment, which would undo
      // the alignment this whole pipeline exists to produce.
      trimStartMs = cursorMs - startMs;
      if (trimStartMs >= fileMs) {
        dropped.push({
          trackId: track.id,
          segmentIndex: track.segmentIndex,
          reason: `it sits entirely before the previous segment ends (by ${Math.round(trimStartMs - fileMs)}ms)`,
        });
        continue;
      }
      durationMs = fileMs - trimStartMs;
    } else if (startMs > cursorMs) {
      const gap = startMs - cursorMs;
      pieces.push({ kind: 'gap', durationMs: gap });
      blackMs += gap;
      cursorMs = startMs;
    }

    pieces.push({
      kind: 'segment',
      trackId: track.id,
      segmentIndex: track.segmentIndex,
      r2Key: track.r2Key,
      trimStartMs,
      durationMs,
    });
    recordedMs += durationMs;
    cursorMs += durationMs;
  }

  const micPeaks = participant.segments
    .map((segment) => segment.track.micPeakDb)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));

  return {
    participantUid: participant.participantUid,
    displayName: participant.displayName,
    slug,
    nudgeMs,
    pieces,
    recordedMs,
    blackMs,
    // The loudest across their segments: a quiet first segment followed by a
    // fixed one should not be reported as a quiet track.
    micPeakDb: micPeaks.length > 0 ? Math.max(...micPeaks) : null,
    fragmented: participant.segments.filter((segment) => !segment.unusable).length > 1,
    uncertaintyMs: participant.uncertaintyMs,
    dropped,
    cursorMs,
  };
}

/**
 * Build the render plan for a session.
 *
 * `durations` maps a track id to the length ffprobe reported for its
 * downloaded, remuxed file. Anything absent falls back to the recorded
 * timestamps.
 */
export function buildRenderPlan(
  timeline: SessionTimeline,
  durations: ReadonlyMap<string, number>,
  options: PlanOptions = {},
): RenderPlan {
  const nudges = options.nudges ?? new Map<string, number>();

  // Slugs are settled before anything else: they name the files each track is
  // written to, so a clash has to be resolved before the plan refers to them.
  const slugs = uniqueSlugs(
    timeline.participants.map((participant) => slugify(participant.displayName)),
  );
  const drafts = timeline.participants.map((participant, index) => {
    const slug = slugs[index] ?? slugify(participant.displayName);
    return planParticipant(participant, slug, durations, nudges.get(slug) ?? 0);
  });

  // Every track gets the same length, so the set can be dropped onto one
  // timeline in an editor without aligning anything by hand.
  const durationMs = drafts.reduce(
    (longest, draft) => Math.max(longest, draft.cursorMs),
    Math.max(0, timeline.durationMs),
  );

  const participants: ParticipantPlan[] = drafts.map((draft) => {
    const pieces = [...draft.pieces];
    const tail = durationMs - draft.cursorMs;
    let blackMs = draft.blackMs;
    if (tail > 0) {
      pieces.push({ kind: 'gap', durationMs: tail });
      blackMs += tail;
    }
    return {
      participantUid: draft.participantUid,
      displayName: draft.displayName,
      slug: draft.slug,
      nudgeMs: draft.nudgeMs,
      pieces,
      recordedMs: draft.recordedMs,
      blackMs,
      micPeakDb: draft.micPeakDb,
      fragmented: draft.fragmented,
      uncertaintyMs: draft.uncertaintyMs,
      dropped: draft.dropped,
    };
  });

  const skipped: DroppedSegment[] = [
    ...timeline.unusableSegments.map((track) => ({
      trackId: track.id,
      segmentIndex: track.segmentIndex,
      reason: track.error ?? `upload state "${track.state}", ${track.bytesUploaded} bytes in R2`,
    })),
    ...participants.flatMap((participant) => participant.dropped),
  ];

  return { sessionId: timeline.sessionId, durationMs, participants, skipped };
}

export interface GridLayout {
  readonly cols: number;
  readonly rows: number;
  /** Cells with no participant, which are filled with black. */
  readonly blanks: number;
}

/**
 * Grid shape for a given number of people.
 *
 * Chosen so the cells stay as close to the sources' own 16:9 as the count
 * allows, which keeps the black bars inside each cell small. Five people get a
 * 3x2 with one black cell rather than an uneven arrangement, because xstack
 * wants a rectangle and an empty corner reads as deliberate.
 */
export function gridLayout(count: number): GridLayout {
  if (count <= 0) throw new Error('A grid needs at least one participant');
  const shapes: Record<number, { cols: number; rows: number }> = {
    1: { cols: 1, rows: 1 },
    2: { cols: 2, rows: 1 },
    3: { cols: 3, rows: 1 },
    4: { cols: 2, rows: 2 },
    5: { cols: 3, rows: 2 },
    6: { cols: 3, rows: 2 },
  };
  const shape = shapes[count];
  if (shape) return { ...shape, blanks: shape.cols * shape.rows - count };
  // Beyond six the spec stops caring, but a square-ish grid is still better
  // than refusing to render.
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  return { cols, rows, blanks: cols * rows - count };
}

/** Pixel offsets for xstack, row by row. */
export function xstackLayout(layout: GridLayout, cellWidth: number, cellHeight: number): string {
  const cells: string[] = [];
  for (let row = 0; row < layout.rows; row += 1) {
    for (let col = 0; col < layout.cols; col += 1) {
      cells.push(`${col * cellWidth}_${row * cellHeight}`);
    }
  }
  return cells.join('|');
}

/**
 * Cut the plan down to one window of the session.
 *
 * For `--sample`: rendering thirty seconds instead of an hour turns an audio
 * settings comparison from an afternoon into a coffee break.
 *
 * The window is applied identically to every participant, so everyone stays in
 * sync inside the sample. That is the only way an A/B of two renders means
 * anything — slice each person independently and you are comparing two
 * different moments.
 */
export function sliceRenderPlan(plan: RenderPlan, startMs: number, durationMs: number): RenderPlan {
  const from = Math.max(0, Math.round(startMs));
  const to = Math.min(plan.durationMs, from + Math.round(durationMs));
  const window = Math.max(0, to - from);
  if (window === 0) {
    throw new Error(
      `A ${Math.round(durationMs)}ms sample starting at ${from}ms falls outside this ` +
        `${Math.round(plan.durationMs)}ms session.`,
    );
  }

  const participants = plan.participants.map((participant) => {
    const pieces: Piece[] = [];
    let recordedMs = 0;
    let blackMs = 0;
    let cursor = 0;

    for (const piece of participant.pieces) {
      const pieceStart = cursor;
      const pieceEnd = cursor + piece.durationMs;
      cursor = pieceEnd;

      // Entirely outside the window.
      if (pieceEnd <= from || pieceStart >= to) continue;

      const headCut = Math.max(0, from - pieceStart);
      const tailCut = Math.max(0, pieceEnd - to);
      const kept = piece.durationMs - headCut - tailCut;
      if (kept <= 0) continue;

      if (piece.kind === 'gap') {
        pieces.push({ kind: 'gap', durationMs: kept });
        blackMs += kept;
      } else {
        pieces.push({
          ...piece,
          // Cutting the window's head means starting further into the file.
          trimStartMs: piece.trimStartMs + headCut,
          durationMs: kept,
        });
        recordedMs += kept;
      }
    }

    return { ...participant, pieces, recordedMs, blackMs };
  });

  return { ...plan, durationMs: window, participants };
}

/**
 * Where to take a sample from, when nobody said.
 *
 * A third of the way in, rather than the start: the opening of a session is
 * the countdown, people settling and someone asking whether it is recording,
 * which tells you nothing about how the room sounds. Deterministic, so two
 * renders of the same session sample the same seconds and can be compared.
 */
export function defaultSampleStart(durationMs: number, sampleMs: number): number {
  const third = Math.floor(durationMs / 3);
  return Math.max(0, Math.min(third, Math.max(0, durationMs - sampleMs)));
}

/**
 * Was this track recorded too quietly to be used without heavy gain?
 *
 * The threshold matches the green room's warning, so a track that was flagged
 * before recording is flagged again afterwards rather than quietly passing.
 */
export const QUIET_TRACK_PEAK_DB = -30;

/**
 * At or above full scale, samples were lost on the way in.
 *
 * The opposite end of trackIsQuiet, and the worse one: a quiet track can be
 * raised afterwards, a clipped one cannot be repaired at all.
 */
export const CLIPPED_TRACK_PEAK_DB = -0.1;

export function trackIsClipped(micPeakDb: number | null): boolean {
  return micPeakDb !== null && micPeakDb >= CLIPPED_TRACK_PEAK_DB;
}

export function trackIsQuiet(micPeakDb: number | null): boolean {
  return micPeakDb !== null && micPeakDb < QUIET_TRACK_PEAK_DB;
}
