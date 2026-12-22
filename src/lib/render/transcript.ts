import {
  CAPTION_LIMITS,
  wrapLines,
  type CaptionCue,
  type CaptionLimits,
} from '@/lib/render/captions';

/**
 * The transcript as the host edits it, between one render and the next.
 *
 * Captions are produced on the machine that renders, by Whisper, and Whisper
 * mishears names — which are exactly the words a listener notices. So the cue
 * list is published to Firestore after transcription, corrected on the
 * settings page, and read back by the next render. Both the burn-in and every
 * .srt come from the corrected text, because a caption file that disagrees
 * with the picture is worse than either on its own.
 *
 * Everything here is pure. The render reads these edits with the Admin SDK and
 * the page writes them through an API route; neither lives in this file.
 */

/** One cue as it is stored and shown on the settings page. */
export interface TranscriptCueRecord {
  /** Stable across re-renders of the same audio. See `cueKey`. */
  readonly key: string;
  readonly slug: string;
  readonly speaker: string;
  readonly participantUid: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

/**
 * How a cue is addressed between renders.
 *
 * Not the index, which moves the moment anything is dropped, and not the text,
 * which is the thing being changed. A cue is (whose track, when they started),
 * both of which come from the cached transcript and so are identical on a
 * re-render of the same audio. Re-transcribing — a different `--enhance`, a
 * different model — moves the start times, and then the edits no longer match:
 * that is reported as stale rather than guessed at, because applying a
 * correction to the wrong cue is worse than not applying it.
 */
export function cueKey(slug: string, startMs: number): string {
  return `${slug}@${Math.round(startMs)}`;
}

export function cueRecordsOf(cues: readonly CaptionCue[]): TranscriptCueRecord[] {
  return cues.map((cue) => ({
    key: cueKey(cue.slug, cue.startMs),
    slug: cue.slug,
    speaker: cue.speaker,
    participantUid: cue.participantUid,
    startMs: cue.startMs,
    endMs: cue.endMs,
    text: cue.lines.join(' '),
  }));
}

/** A correction to one cue: new words, or the cue taken off screen entirely. */
export interface TranscriptEdit {
  readonly text: string | null;
  readonly removed: boolean;
}

export interface TranscriptEdits {
  readonly byKey: ReadonlyMap<string, TranscriptEdit>;
}

export const NO_TRANSCRIPT_EDITS: TranscriptEdits = { byKey: new Map() };

/** The longest a corrected cue may be. Two lines of caption, not an essay. */
export const MAX_CUE_TEXT = 240;

/**
 * Read stored edits.
 *
 * Lenient on purpose, exactly as `parseRenderSettings` is: a render must not
 * die because one cue in a saved transcript is malformed. Each key is judged on
 * its own and anything unreadable is dropped with a sentence saying so. The
 * route that writes them is strict instead, because there a human is looking at
 * the page.
 */
export function parseTranscriptEdits(value: unknown): {
  edits: TranscriptEdits;
  problems: string[];
} {
  const problems: string[] = [];
  const byKey = new Map<string, TranscriptEdit>();
  if (value === null || value === undefined) return { edits: { byKey }, problems };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { edits: { byKey }, problems: ['the stored transcript edits were not an object'] };
  }

  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 128) {
      problems.push(`ignored an edit with an unusable key`);
      continue;
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      problems.push(`ignored the edit for ${key}: it was not an object`);
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const removed = entry.removed === true;
    let text: string | null = null;
    if (typeof entry.text === 'string') {
      const trimmed = entry.text.replace(/\s+/g, ' ').trim();
      if (trimmed.length > MAX_CUE_TEXT) {
        problems.push(`shortened the edit for ${key}: it was over ${MAX_CUE_TEXT} characters`);
        text = trimmed.slice(0, MAX_CUE_TEXT);
      } else if (trimmed.length > 0) {
        text = trimmed;
      } else if (!removed) {
        // Emptying the text is how somebody deletes a cue from the page without
        // finding the remove control, so it is read as that rather than as a
        // blank caption held on screen.
        problems.push(`read the empty edit for ${key} as a removal`);
        byKey.set(key, { text: null, removed: true });
        continue;
      }
    } else if (entry.text !== undefined && entry.text !== null) {
      problems.push(`ignored the text for ${key}: it was not a string`);
    }
    byKey.set(key, { text, removed });
  }

  return { edits: { byKey }, problems };
}

export interface AppliedEdits {
  readonly cues: CaptionCue[];
  /** Cues whose words were replaced. */
  readonly corrected: number;
  /** Cues taken off screen. */
  readonly removed: number;
  /** Edits that matched no cue, because the transcript was rebuilt. */
  readonly stale: string[];
}

/**
 * Apply the host's corrections to one speaker's cues.
 *
 * Applied per speaker, BEFORE the cues are merged into one timeline, so that
 * the per-person .srt carries the same correction the burn-in does. The keys
 * are (slug, startMs) and merging never changes either, so a key taken from
 * the merged list — which is what the settings page shows — still matches here.
 *
 * Corrected text is re-wrapped to the same line limits as the original, so a
 * name that got longer cannot push a cue to three lines and silently blow the
 * band. Timing is never changed: the words were spoken when they were spoken,
 * whatever they turn out to have been.
 */
export function applyTranscriptEdits(
  cues: readonly CaptionCue[],
  edits: TranscriptEdits,
  limits: CaptionLimits = CAPTION_LIMITS,
): AppliedEdits {
  if (edits.byKey.size === 0) {
    return { cues: [...cues], corrected: 0, removed: 0, stale: [] };
  }

  const out: CaptionCue[] = [];
  const matched = new Set<string>();
  let corrected = 0;
  let removed = 0;

  for (const cue of cues) {
    const key = cueKey(cue.slug, cue.startMs);
    const edit = edits.byKey.get(key);
    if (!edit) {
      out.push(cue);
      continue;
    }
    matched.add(key);
    if (edit.removed) {
      removed += 1;
      continue;
    }
    if (edit.text === null || edit.text === cue.lines.join(' ')) {
      out.push(cue);
      continue;
    }
    // wrapLines returns null when the words need a third line, but it will
    // happily return ONE line longer than the limit when a single "word" is
    // longer than a line — it has nowhere to break. Both are overflows, so
    // both fall through to the cut.
    const wrapped = wrapLines(edit.text.split(' '), limits.maxCharsPerLine, limits.maxLines);
    const fits =
      wrapped !== null && wrapped.every((line) => line.length <= limits.maxCharsPerLine);
    const lines = fits && wrapped !== null ? wrapped : forceTwoLines(edit.text, limits);
    out.push({ ...cue, lines });
    corrected += 1;
  }

  const stale: string[] = [];
  for (const key of edits.byKey.keys()) {
    // Only this speaker's keys are this function's business; another speaker's
    // cues are judged on their own pass.
    if (!matched.has(key) && keyBelongsTo(key, cues)) stale.push(key);
  }

  return { cues: out, corrected, removed, stale };
}

function keyBelongsTo(key: string, cues: readonly CaptionCue[]): boolean {
  const slug = cues[0]?.slug;
  if (slug === undefined) return false;
  return key.startsWith(`${slug}@`);
}

/**
 * Last resort for text that will not wrap: break it to the line limit anyway.
 *
 * `wrapLines` returns null rather than overflow the band, which is right when
 * it is grouping Whisper's words — the cue can simply be split. A correction
 * cannot be split, because the person typed it as the caption for this moment,
 * so it is cut to fit and the overflow is dropped with an ellipsis. Refusing
 * the edit outright would silently show the misheard version instead.
 */
function forceTwoLines(text: string, limits: CaptionLimits): string[] {
  const lines: string[] = [];
  let rest = text;
  while (lines.length < limits.maxLines && rest.length > 0) {
    if (rest.length <= limits.maxCharsPerLine) {
      lines.push(rest);
      rest = '';
      break;
    }
    let cut = rest.lastIndexOf(' ', limits.maxCharsPerLine);
    if (cut <= 0) cut = limits.maxCharsPerLine;
    lines.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest.length > 0 && lines.length > 0) {
    const last = lines[lines.length - 1] ?? '';
    lines[lines.length - 1] = `${last.slice(0, Math.max(0, limits.maxCharsPerLine - 1))}…`;
  }
  return lines;
}

/**
 * Firestore holds a document in one megabyte, and a long session has thousands
 * of cues. The limit is checked before writing rather than discovered at the
 * write, so the render can say which session was too long to publish instead of
 * failing with a Firestore error nobody can act on.
 */
export const MAX_TRANSCRIPT_BYTES = 700_000;

export function transcriptBytes(records: readonly TranscriptCueRecord[]): number {
  return Buffer.byteLength(JSON.stringify(records), 'utf8');
}
