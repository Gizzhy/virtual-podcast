import type { LabelBox } from './labels';
import type { LagModes } from './speech-level';

/**
 * Captions: the arithmetic.
 *
 * Everything here is pure, for the same reason the filter graphs are — a
 * caption that appears 400 ms late is not something you can see by reading a
 * filter string, so the timing has to be computable, and therefore testable,
 * without an encoder or a transcript.
 *
 * The drawing lives in scripts/lib/caption-png.ts (it needs a font loaded) and
 * running Whisper lives in scripts/lib/whisper.ts (it needs a GPU and a
 * 500 MB model). This file knows nothing about either.
 */

// --- what comes back from transcription ---------------------------------

export interface TranscriptWord {
  readonly text: string;
  /** Milliseconds from the start of the SESSION, not of this person's track. */
  readonly startMs: number;
  readonly endMs: number;
  /** Whisper's own probability for this word, where the build reports one. */
  readonly confidence?: number | null;
}

export interface SpeakerTranscript {
  readonly participantUid: string;
  readonly slug: string;
  readonly displayName: string;
  readonly language: string;
  readonly words: readonly TranscriptWord[];
}

// --- settings -------------------------------------------------------------

export type CaptionSize = 'small' | 'medium' | 'large';
export const CAPTION_SIZES: readonly CaptionSize[] = ['small', 'medium', 'large'];
export const DEFAULT_CAPTION_SIZE: CaptionSize = 'medium';

/**
 * Where the caption band sits in the frame.
 *
 * `auto`   in the free backdrop below the tiles when a `fit` layout leaves
 *          any, and at the bottom of the frame when it does not. This is the
 *          only one of the three that looks at the layout.
 * `bottom` always at the foot of the frame, lifted clear of the name labels.
 * `top`    always at the head of the frame, in the free backdrop above the
 *          tiles when there is some.
 *
 * `auto` is the default because the wrong answer here is not a matter of
 * taste: a 1080p frame with three 16:9 tiles in a row under `fit` has 360
 * pixels of empty backdrop beneath the pictures, and "bottom, above the
 * labels" put the captions across the middle of three faces.
 */
export type CaptionPosition = 'auto' | 'bottom' | 'top';
export const CAPTION_POSITIONS: readonly CaptionPosition[] = ['auto', 'bottom', 'top'];
export const DEFAULT_CAPTION_POSITION: CaptionPosition = 'auto';

export function isCaptionPosition(value: unknown): value is CaptionPosition {
  return typeof value === 'string' && (CAPTION_POSITIONS as readonly string[]).includes(value);
}

export interface CaptionSettings {
  readonly enabled: boolean;
  /** Prefix each cue with who said it, on screen and in the .srt. */
  readonly speakerNames: boolean;
  readonly size: CaptionSize;
  readonly position: CaptionPosition;
}

export const DEFAULT_CAPTION_SETTINGS: CaptionSettings = {
  enabled: false,
  speakerNames: false,
  size: DEFAULT_CAPTION_SIZE,
  position: DEFAULT_CAPTION_POSITION,
};

// --- appearance -----------------------------------------------------------

/**
 * How captions look, as fractions of the frame.
 *
 * Fractions rather than pixels because the same render runs at 720p and 1080p
 * and would otherwise produce captions that are either unreadable or
 * enormous — the same reason `scaleAppearance` exists for labels, stated once
 * here instead of being rediscovered per field.
 */
export interface CaptionAppearance {
  readonly fontFraction: number;
  readonly lineGapFraction: number;
  readonly paddingXFraction: number;
  readonly paddingYFraction: number;
  readonly cornerRadiusFraction: number;
  /** Distance from the edge of the frame to the near edge of the pill. */
  readonly bottomInsetFraction: number;
  /**
   * Clearance kept between the band and a tile when it sits in free backdrop.
   *
   * Without it the band would be allowed to touch the bottom edge of a tile
   * the moment the gap was one pixel taller than the band, which reads as a
   * caption stuck to the picture rather than one placed under it.
   */
  readonly safeMarginFraction: number;
  /** Clearance kept between the caption pill and any name label. */
  readonly labelGapFraction: number;
  /** The widest the pill may be, as a fraction of frame WIDTH. */
  readonly maxWidthFraction: number;
  readonly textColour: string;
  readonly speakerColour: string;
  readonly pillColour: string;
}

export const CAPTION_APPEARANCE: CaptionAppearance = {
  // 45 px on a 1080p frame: half again the size of a name label, which is
  // about where a caption stops being something you squint at.
  fontFraction: 45 / 1080,
  lineGapFraction: 10 / 1080,
  paddingXFraction: 24 / 1080,
  paddingYFraction: 14 / 1080,
  cornerRadiusFraction: 12 / 1080,
  // 6.7% of the frame height, which is inside the 6-8% a broadcast safe area
  // allows for and far enough off the edge to survive a player's own overlay.
  bottomInsetFraction: 72 / 1080,
  safeMarginFraction: 24 / 1080,
  labelGapFraction: 16 / 1080,
  maxWidthFraction: 0.78,
  textColour: '#ffffff',
  speakerColour: '#7ad7c4',
  pillColour: 'rgba(0, 0, 0, 0.66)',
};

/** S/M/L as a multiplier on the font and its padding, not on the layout. */
export function captionSizeScale(size: CaptionSize): number {
  if (size === 'small') return 0.82;
  if (size === 'large') return 1.24;
  return 1;
}

export interface CaptionMetrics {
  readonly fontSize: number;
  readonly lineGap: number;
  readonly paddingX: number;
  readonly paddingY: number;
  readonly cornerRadius: number;
  readonly bottomInset: number;
  readonly safeMargin: number;
  readonly labelGap: number;
  readonly maxWidth: number;
  /** Height of one line box, font metrics included. */
  readonly lineHeight: number;
}

const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

export function captionMetrics(
  frame: { readonly width: number; readonly height: number },
  size: CaptionSize = DEFAULT_CAPTION_SIZE,
  appearance: CaptionAppearance = CAPTION_APPEARANCE,
): CaptionMetrics {
  const scale = captionSizeScale(size);
  const fontSize = even(frame.height * appearance.fontFraction * scale);
  return {
    fontSize,
    lineGap: even(frame.height * appearance.lineGapFraction * scale),
    paddingX: even(frame.height * appearance.paddingXFraction * scale),
    paddingY: even(frame.height * appearance.paddingYFraction * scale),
    cornerRadius: even(frame.height * appearance.cornerRadiusFraction * scale),
    bottomInset: even(frame.height * appearance.bottomInsetFraction),
    safeMargin: even(frame.height * appearance.safeMarginFraction),
    labelGap: even(frame.height * appearance.labelGapFraction),
    maxWidth: even(frame.width * appearance.maxWidthFraction),
    // 1.32 covers ascender to descender with the leading a caption needs; the
    // drawing step measures the real font box and never exceeds this.
    lineHeight: even(fontSize * 1.32),
  };
}

// --- where the band sits ---------------------------------------------------

export type CaptionPlacement = 'below the tiles' | 'above the tiles' | 'bottom' | 'top';

export interface CaptionBand {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Where it ended up, which is not always where it was asked to go. */
  readonly placement: CaptionPlacement;
}

export interface CaptionBandOptions {
  /** The name labels already placed on the frame. The band stays clear of them. */
  readonly labelBoxes?: readonly LabelBox[];
  /**
   * The rectangles the tiles actually occupy — `tileRects`, not the cells.
   * Free backdrop is measured from these, so `fit` and `fill` differ here for
   * the same reason they differ on screen.
   */
  readonly tileBoxes?: readonly LabelBox[];
  readonly position?: CaptionPosition;
}

/**
 * The strip the captions are drawn into.
 *
 * Full frame width and a fixed height, both constant for the whole render,
 * because every caption image is one frame of a single concat stream and the
 * concat demuxer requires every image to be the same size. The pill is centred
 * inside this strip; the strip itself is mostly transparent.
 *
 * Placement depends on the LAYOUT, not on the frame alone. Two 16:9 tracks
 * cannot tile a 16:9 frame, so a `fit` layout letterboxes them and leaves a
 * band of backdrop with nothing in it — which is where a caption belongs.
 * Putting it at the foot of the frame instead and merely lifting it above the
 * name labels, which is what this did first, placed it across the middle of
 * three faces on a real session, because the labels sit at the bottom of the
 * PICTURE and the picture stopped two thirds of the way down the frame.
 *
 * Nothing here can push the band off the frame: a frame too short to hold it
 * gets it clamped and overlapping, because a caption that is visible and badly
 * placed beats a negative y, which ffmpeg refuses outright.
 */
export function captionBand(
  frame: { readonly width: number; readonly height: number },
  metrics: CaptionMetrics,
  maxLines: number,
  options: CaptionBandOptions = {},
): CaptionBand {
  const height = even(maxLines * metrics.lineHeight + metrics.paddingY * 2);
  const position = options.position ?? DEFAULT_CAPTION_POSITION;
  const labelBoxes = options.labelBoxes ?? [];
  const tileBoxes = options.tileBoxes ?? [];

  const place = (y: number, placement: CaptionPlacement): CaptionBand => ({
    x: 0,
    y: even(Math.max(0, Math.min(frame.height - height, y))),
    width: frame.width,
    height,
    placement,
  });

  /** Centred in a gap, or null when the gap cannot hold the band and its margins. */
  const inGap = (top: number, bottom: number): number | null => {
    const gap = bottom - top;
    if (gap < height + metrics.safeMargin * 2) return null;
    return top + (gap - height) / 2;
  };

  const tilesBottom = tileBoxes.reduce(
    (lowest, box) => Math.max(lowest, box.y + box.height),
    0,
  );
  const tilesTop = tileBoxes.reduce(
    (highest, box) => Math.min(highest, box.y),
    frame.height,
  );

  if (position === 'top') {
    const free = tileBoxes.length > 0 ? inGap(0, tilesTop) : null;
    return free === null
      ? place(metrics.bottomInset, 'top')
      : place(free, 'above the tiles');
  }

  if (position === 'auto' && tileBoxes.length > 0) {
    const free = inGap(tilesBottom, frame.height);
    if (free !== null) return place(free, 'below the tiles');
  }

  // The foot of the frame, lifted above the highest name label rather than
  // allowed to sit on top of it: with two tiles side by side, a centred
  // caption and a bottom-left label occupy the same pixels.
  let bottom = frame.height - metrics.bottomInset;
  const highestLabelTop = labelBoxes.reduce<number | null>(
    (top, box) => (top === null ? box.y : Math.min(top, box.y)),
    null,
  );
  if (highestLabelTop !== null) {
    bottom = Math.min(bottom, highestLabelTop - metrics.labelGap);
  }
  return place(bottom - height, 'bottom');
}

/** True when the band overlaps any of these rectangles. For tests and reports. */
export function bandIntersects(
  band: CaptionBand,
  boxes: readonly LabelBox[],
): boolean {
  return boxes.some(
    (box) =>
      band.x < box.x + box.width &&
      box.x < band.x + band.width &&
      band.y < box.y + box.height &&
      box.y < band.y + band.height,
  );
}

// --- turning words into cues ------------------------------------------------

export interface CaptionLimits {
  readonly maxCharsPerLine: number;
  readonly maxLines: number;
  readonly maxDurationMs: number;
  /** The least time a cue may be on screen, if there is room to extend it. */
  readonly minDurationMs: number;
  /** A silence at least this long ends a cue. */
  readonly gapBreakMs: number;
  /**
   * A silence at least this long is a GOOD place to end a cue that has run
   * out of room — shorter than `gapBreakMs`, which ends one outright.
   */
  readonly softBreakMs: number;
}

export const CAPTION_LIMITS: CaptionLimits = {
  maxCharsPerLine: 42,
  maxLines: 2,
  maxDurationMs: 6_000,
  minDurationMs: 900,
  gapBreakMs: 700,
  softBreakMs: 300,
};

/**
 * Greedy word wrap.
 *
 * Returns null when the words will not fit in `maxLines`, which is how
 * `buildCues` knows to close the cue it is filling rather than producing a
 * third line nobody asked for. A single word longer than a line is allowed to
 * overflow on its own line instead of being hyphenated: breaking
 * "Antidisestablishmentarianism" mid-word would look like a bug, and the
 * drawing step shrinks nothing, so the pill simply gets wider than the
 * nominal 42 characters for that one cue.
 */
export function wrapLines(
  words: readonly string[],
  maxCharsPerLine: number,
  maxLines: number,
): string[] | null {
  if (words.length === 0) return null;
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (current.length === 0) {
      current = word;
      continue;
    }
    const candidate = `${current} ${word}`;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
      continue;
    }
    lines.push(current);
    current = word;
    if (lines.length >= maxLines) return null;
  }
  if (current.length > 0) lines.push(current);
  return lines.length <= maxLines ? lines : null;
}

export interface CaptionCue {
  readonly startMs: number;
  readonly endMs: number;
  readonly slug: string;
  readonly speaker: string;
  readonly participantUid: string;
  readonly lines: readonly string[];
  /** The words this cue was built from, kept for editing in part 2. */
  readonly words: readonly TranscriptWord[];
}

/**
 * The shortest this cue may be shown without lying about it or being
 * unreadable: as long as its own words take to say, and never under the
 * readability minimum.
 *
 * Both halves are load-bearing. The minimum alone let thirteen words be shown
 * for 570 ms on a real session, because 570 ms cleared the constant; the word
 * span alone would let a single 180 ms word flash past. This is the contract
 * every emitted cue keeps, and `scripts/test-captions.ts` asserts it over the
 * whole merged timeline rather than on one example.
 */
export function requiredDurationMs(
  cue: CaptionCue,
  limits: CaptionLimits = CAPTION_LIMITS,
): number {
  const first = cue.words[0];
  const last = cue.words[cue.words.length - 1];
  const spoken = first && last ? Math.max(0, last.endMs - first.startMs) : 0;
  return Math.max(spoken, limits.minDurationMs);
}

/** Does this word end a sentence? A cue break there reads better than mid-clause. */
function endsSentence(text: string): boolean {
  return /[.!?]["')\]]?$/.test(text);
}

/** Does this word end a clause? Weaker than a sentence end, still a good break. */
function endsClause(text: string): boolean {
  return /[,;:\u2014\u2013-]["')\]]?$/.test(text);
}

/**
 * Words that cannot be the last thing on screen without leaving the phrase
 * hanging in the air.
 *
 * Articles, conjunctions, prepositions, auxiliaries and bare pronouns: the
 * words whose whole job is to introduce what comes next. A real session ended
 * a cue on "...and now in 2026 or for i", which is three of these in a row and
 * reads as a transcription fault rather than a line break.
 *
 * Deliberately a closed list rather than "any short word": "yes", "no", "ok"
 * and "right" are two or three letters and are complete utterances, and
 * pushing those to the next cue would be the same fault in the other
 * direction.
 */
const DANGLING_WORDS: ReadonlySet<string> = new Set([
  'a', 'an', 'the',
  'and', 'or', 'but', 'so', 'if', 'as', 'than', 'that', 'because', 'when', 'while',
  'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'about',
  'is', 'are', 'was', 'were', 'be', 'been', 'am', 'do', 'does', 'did',
  'have', 'has', 'had', 'will', 'would', 'can', 'could', 'should', 'may', 'might',
  'i', 'we', 'you', 'he', 'she', 'it', 'they', 'my', 'our', 'your', 'their', 'its',
  'this', 'these', 'those', 'very', 'quite', 'just',
]);

/** True when ending a cue on this word would leave the phrase hanging. */
export function isDanglingWord(text: string): boolean {
  if (endsSentence(text) || endsClause(text)) return false;
  return DANGLING_WORDS.has(normaliseWord(text));
}

/**
 * How many of these words to keep when a cue has to be closed early.
 *
 * Called only when something has FORCED a break — the words no longer fit in
 * two lines, or the cue has run past its duration cap. Left alone, that break
 * lands wherever the character count happened to run out, which is how
 * "...making it in 70s and now in 2026 or for i" reached the screen.
 *
 * So the break is walked back to the last place a reader would have paused: a
 * full stop, then a comma, then a silence of `softBreakMs` or more. Never back
 * past halfway, because a cue holding two words of a twelve-word phrase is a
 * worse read than one broken a little clumsily, and the remainder stays
 * pending rather than being dropped either way.
 */
export function breakIndexFor(
  words: readonly TranscriptWord[],
  limits: CaptionLimits = CAPTION_LIMITS,
): number {
  if (words.length <= 1) return words.length;
  const floor = Math.max(1, Math.ceil(words.length / 2));

  const rank = (keep: number): number => {
    const last = words[keep - 1];
    const next = words[keep];
    if (!last) return 0;
    if (endsSentence(last.text)) return 3;
    if (endsClause(last.text)) return 2;
    if (next && next.startMs - last.endMs >= limits.softBreakMs) return 1;
    return 0;
  };

  // The latest good break, so the cue is as full as the phrasing allows.
  let best = 0;
  let bestRank = 0;
  for (let keep = words.length; keep >= floor; keep -= 1) {
    const score = rank(keep);
    if (score === 0) continue;
    const last = words[keep - 1];
    if (last && isDanglingWord(last.text)) continue;
    if (score > bestRank || best === 0) {
      best = keep;
      bestRank = score;
    }
    // A sentence end is the best there is; stop at the latest one.
    if (score === 3) break;
  }
  if (best > 0) return best;

  // Nothing to break on. Shed trailing words that cannot end a line, which is
  // the case the real session failed on: three of them in a row.
  let keep = words.length;
  while (keep > floor) {
    const last = words[keep - 1];
    if (!last || !isDanglingWord(last.text)) break;
    keep -= 1;
  }
  return keep;
}

/**
 * Group one speaker's words into cues.
 *
 * A cue ends at whichever comes first: a pause, the end of a sentence, the
 * duration cap, or the point where another word would need a third line.
 */
export function buildCues(
  speaker: SpeakerTranscript,
  limits: CaptionLimits = CAPTION_LIMITS,
): CaptionCue[] {
  const cues: CaptionCue[] = [];
  let pending: TranscriptWord[] = [];

  /** Emit the first `keep` words as a cue; anything after them stays pending. */
  const flush = (keep = pending.length): void => {
    const taken = pending.slice(0, Math.max(0, Math.min(keep, pending.length)));
    if (taken.length === 0) return;
    const first = taken[0];
    const last = taken[taken.length - 1];
    if (!first || !last) return;
    const lines =
      wrapLines(
        taken.map((word) => word.text),
        limits.maxCharsPerLine,
        limits.maxLines,
      ) ?? [taken.map((word) => word.text).join(' ')];
    cues.push({
      startMs: first.startMs,
      endMs: Math.max(last.endMs, first.startMs + 1),
      slug: speaker.slug,
      speaker: speaker.displayName,
      participantUid: speaker.participantUid,
      lines,
      words: taken,
    });
    pending = pending.slice(taken.length);
  };

  // A pause, a full stop or the end of the recording is a boundary the speaker
  // put there. Running out of room is not, so that break is placed by
  // breakIndexFor instead of falling where the character count ran out.
  const flushForced = (): void => flush(breakIndexFor(pending, limits));

  for (const word of speaker.words) {
    if (word.text.trim().length === 0) continue;
    const previous = pending[pending.length - 1];
    if (previous && word.startMs - previous.endMs >= limits.gapBreakMs) flush();

    const first = pending[0];
    if (first && word.endMs - first.startMs > limits.maxDurationMs) flushForced();

    const candidate = [...pending, word].map((entry) => entry.text);
    if (wrapLines(candidate, limits.maxCharsPerLine, limits.maxLines) === null) flushForced();

    pending.push(word);
    if (endsSentence(word.text)) flush();
  }
  // Whatever is left is the end of the track, which is a real boundary.
  while (pending.length > 0) flush();

  return extendShortCues(cues, limits);
}

/**
 * Hold a very short cue on screen a little longer, where there is room.
 *
 * A single word can be spoken in 180 ms, which is not long enough to read.
 * Never extended into the next cue, so the extension can delay nothing.
 */
export function extendShortCues(
  cues: readonly CaptionCue[],
  limits: CaptionLimits = CAPTION_LIMITS,
): CaptionCue[] {
  return cues.map((cue, index) => {
    const duration = cue.endMs - cue.startMs;
    if (duration >= limits.minDurationMs) return cue;
    const next = cues[index + 1];
    const ceiling = next ? next.startMs : cue.startMs + limits.minDurationMs;
    const endMs = Math.max(cue.endMs, Math.min(cue.startMs + limits.minDurationMs, ceiling));
    return { ...cue, endMs };
  });
}

// --- mic bleed ---------------------------------------------------------------

/**
 * Compare two speakers at one moment, in dB relative to each one's OWN speech
 * level. Returns null when there is nothing to measure.
 *
 * Relative, not absolute, and that is the whole trick. The enhanced tracks
 * these numbers come from have each been normalised to −16 LUFS, so their
 * absolute levels say what the normaliser did, not who was nearer the mic.
 * Measured against a track's own median, a person's own voice sits near 0 dB
 * and another room's voice leaking into their mic sits well below it.
 */
export type EnergyLookup = (slug: string, startMs: number, endMs: number) => number | null;

export interface BleedOptions {
  /** How far apart the same word may appear on two tracks and still be one event. */
  readonly toleranceMs: number;
  /** A run this long is enough to act on at all. */
  readonly minRun: number;
  /** How well two tracks must correlate before their lag means anything. */
  readonly minCorrelation: number;
  /** How much nearer one lag mode than the other before timing decides it. */
  readonly lagMarginMs: number;
  /** Raw level gap needed when timing cannot decide. Secondary, and blunt. */
  readonly levelMarginDb: number;
  /**
   * A word quieter than this on its own RAW track is in that track's silence,
   * whatever was transcribed there.
   */
  readonly silenceFloorDb: number;
  /** And this far below the track's own speech, as well. Both must hold. */
  readonly silenceBelowSpeechDb: number;
  /** Words Whisper was less sure of than this are not worth a caption. */
  readonly minConfidence: number;
}

export const BLEED_OPTIONS: BleedOptions = {
  toleranceMs: 400,
  minRun: 2,
  minCorrelation: 0.3,
  lagMarginMs: 40,
  // Deliberately large. Level is the weakest signal here: on a real session
  // one participant's microphone ran 15 dB hotter than the person actually
  // speaking, so anything less than a decisive gap says more about gain
  // staging than about who was talking.
  levelMarginDb: 12,
  silenceFloorDb: -38,
  silenceBelowSpeechDb: 18,
  minConfidence: 0.35,
};

/**
 * What the render knows about who was speaking, beyond the words.
 *
 * Supplied by the script, which has the audio. Every member may return null,
 * and null always means "cannot tell" — never "no", because the cost of
 * mistaking silence for evidence is a deleted sentence.
 */
export interface BleedEvidence {
  /** Lag between two tracks over one window. Positive: the second lags. */
  readonly lagFor: (
    a: string,
    b: string,
    startMs: number,
    endMs: number,
  ) => { readonly lagMs: number; readonly r: number } | null;
  /** The pair's two lag modes over the whole session. See estimateLagModes. */
  readonly modesFor: (a: string, b: string) => LagModes | null;
  /** Level on the RAW track, before any normalisation. */
  readonly rawLevelDb: (slug: string, startMs: number, endMs: number) => number | null;
  /** That track's own speech level, for judging its own silence. */
  readonly speechLevelDb: (slug: string) => number | null;
  /**
   * Tracks known to be picking up the call — somebody not wearing headphones.
   * Declared by a human, from the report, and believed: it is the one piece of
   * evidence the audio cannot supply.
   */
  readonly bleedSources?: ReadonlySet<string>;
}

/** Strip everything that is not a letter or digit, for comparing two hearings. */
export function normaliseWord(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * How formatted a track's transcript came back.
 *
 * Whisper decides sentence case and punctuation per DECODE, and conditions
 * each window on the text of the one before it — so the style it falls into
 * over the first thirty seconds propagates through the whole file. On a real
 * three-person session that produced two tracks at ~17% capitalised words and
 * ~18% punctuated ones, and a third at 0.0% and 0.0%: the same conversation,
 * one speaker in lower case with no full stops at all.
 *
 * The cure is at the source (scripts/lib/whisper.ts seeds the decode with a
 * punctuated prompt), and the two figures are so far apart that this is a
 * reliable detector for anything the cure did not reach: an old cached
 * transcript, another model, a build without the flag.
 */
export function transcriptStyle(words: readonly TranscriptWord[]): {
  readonly capitalisedShare: number;
  readonly punctuatedShare: number;
  readonly latin: boolean;
  readonly formatted: boolean;
} {
  if (words.length === 0) {
    return { capitalisedShare: 0, punctuatedShare: 0, latin: false, formatted: true };
  }
  let capitalised = 0;
  let punctuated = 0;
  let latinWords = 0;
  for (const word of words) {
    if (/^\p{Lu}/u.test(word.text)) capitalised += 1;
    if (/[.,!?;:]["')\]]?$/.test(word.text)) punctuated += 1;
    if (/[A-Za-z]/.test(word.text)) latinWords += 1;
  }
  const capitalisedShare = capitalised / words.length;
  const punctuatedShare = punctuated / words.length;
  const latin = latinWords / words.length >= 0.5;
  // 2% against a measured 17%: anything in between is a track that mostly
  // worked, and rewriting that one would do more harm than leaving it.
  const formatted = capitalisedShare >= 0.02 && punctuatedShare >= 0.02;
  return { capitalisedShare, punctuatedShare, latin, formatted };
}

/** The possessive and contracted forms of "I", which are always capitalised. */
const I_FORMS = /^i(['\u2019](m|ll|ve|d))?$/i;

/**
 * Give an unformatted track sentence case and terminal punctuation.
 *
 * A fallback, and it says so: the real punctuation is the model's, and this
 * can only put capitals where a silence says a sentence began and full stops
 * where one ended. That is still the right trade, because the alternative is
 * what the session actually produced — one speaker in lower case throughout
 * while the other two were punctuated, which reads as a broken render rather
 * than as a transcription that could be better.
 *
 * Does nothing to a track that already came back formatted, and nothing to a
 * script where the idea does not apply: capitalisation is a Latin-script
 * habit and a full stop is the wrong mark in half the world's writing.
 */
export function normaliseTranscriptStyle(
  speaker: SpeakerTranscript,
  limits: CaptionLimits = CAPTION_LIMITS,
): { speaker: SpeakerTranscript; changed: number; formatted: boolean } {
  const style = transcriptStyle(speaker.words);
  if (style.formatted || !style.latin) {
    return { speaker, changed: 0, formatted: style.formatted };
  }

  const words = speaker.words;
  let changed = 0;
  const out = words.map((word, index) => {
    const previous = words[index - 1];
    const next = words[index + 1];
    const startsSentence =
      index === 0 ||
      !previous ||
      endsSentence(previous.text) ||
      word.startMs - previous.endMs >= limits.gapBreakMs;
    const endsBreath =
      index === words.length - 1 ||
      !next ||
      next.startMs - word.endMs >= limits.gapBreakMs;

    let text = word.text;
    if (I_FORMS.test(text)) text = `I${text.slice(1)}`;
    if (startsSentence) text = text.charAt(0).toUpperCase() + text.slice(1);
    if (endsBreath && !/[.,!?;:]["')\]]?$/.test(text)) text = `${text}.`;

    if (text === word.text) return word;
    changed += 1;
    return { ...word, text };
  });

  return { speaker: { ...speaker, words: out }, changed, formatted: false };
}

/**
 * Drop a word repeated far beyond what anyone says.
 *
 * Whisper's characteristic failure on near-silence is a loop: the same word or
 * short phrase emitted dozens of times over a stretch where nothing was said.
 * It looks nothing like a transcription error on screen — it looks like the
 * render is broken. Three repeats in a row is emphasis; nine is a model that
 * has lost the thread, and the whole run is dropped rather than trimmed,
 * because a loop carries no information to preserve.
 */
export function dropRepeatLoops(
  words: readonly TranscriptWord[],
  maxRepeats = 8,
): { words: TranscriptWord[]; dropped: number } {
  const kept: TranscriptWord[] = [];
  let dropped = 0;
  let index = 0;

  while (index < words.length) {
    const word = words[index];
    if (!word) {
      index += 1;
      continue;
    }
    const key = normaliseWord(word.text);
    let run = 1;
    while (index + run < words.length) {
      const next = words[index + run];
      if (!next || normaliseWord(next.text) !== key || key.length === 0) break;
      run += 1;
    }
    if (run > maxRepeats) dropped += run;
    else for (let k = 0; k < run; k += 1) {
      const entry = words[index + k];
      if (entry) kept.push(entry);
    }
    index += run;
  }

  return { words: kept, dropped };
}

export type BleedReason = 'declared' | 'timing' | 'level' | 'track record' | 'earliest';

export interface BleedDrop {
  readonly slug: string;
  readonly keptSlug: string;
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly runLength: number;
  readonly reason: BleedReason;
  readonly detail: string;
}

/** A duplicate nothing could decide. Both copies are kept and it is reported. */
export interface BleedUnresolved {
  readonly slugs: readonly [string, string];
  readonly text: string;
  readonly startMs: number;
  readonly why: string;
}

/** What one track's microphone appears to have been doing. */
export interface TrackBleedScore {
  readonly slug: string;
  readonly words: number;
  readonly wordsLostToBleed: number;
  /** Share of this track's words that belonged to somebody else. */
  readonly bleedShare: number;
  /** Times this track was judged the copy, against times it was the source. */
  readonly timesCopy: number;
  readonly timesSource: number;
  /** Strongest correlation with any other track, where one was measured. */
  readonly peakCorrelation: number | null;
  readonly wordsInSilence: number;
  readonly likelyNoHeadphones: boolean;
}

interface Run {
  readonly aStart: number;
  readonly bStart: number;
  readonly length: number;
}

/**
 * Runs of the same words heard on two tracks at the same time.
 *
 * Runs rather than single words because a single match is weak evidence:
 * two people both saying "yeah" within 400 ms happens in every conversation,
 * and dropping one of them would delete a real reply. Two consecutive matching
 * words at the same moment is a different proposition.
 */
export function findBleedRuns(
  a: readonly TranscriptWord[],
  b: readonly TranscriptWord[],
  toleranceMs: number,
): Run[] {
  const runs: Run[] = [];
  const usedB = new Set<number>();
  let i = 0;

  while (i < a.length) {
    const wordA = a[i];
    if (!wordA) {
      i += 1;
      continue;
    }
    const keyA = normaliseWord(wordA.text);
    if (keyA.length === 0) {
      i += 1;
      continue;
    }

    let matched = -1;
    for (let j = 0; j < b.length; j += 1) {
      const wordB = b[j];
      if (!wordB || usedB.has(j)) continue;
      if (Math.abs(wordB.startMs - wordA.startMs) > toleranceMs) continue;
      if (normaliseWord(wordB.text) !== keyA) continue;
      matched = j;
      break;
    }

    if (matched === -1) {
      i += 1;
      continue;
    }

    // Extend while both sides keep agreeing, word for word.
    let length = 0;
    while (i + length < a.length && matched + length < b.length) {
      const nextA = a[i + length];
      const nextB = b[matched + length];
      if (!nextA || !nextB) break;
      if (usedB.has(matched + length) && length > 0) break;
      if (normaliseWord(nextA.text) !== normaliseWord(nextB.text)) break;
      if (Math.abs(nextB.startMs - nextA.startMs) > toleranceMs) break;
      length += 1;
    }

    for (let k = 0; k < length; k += 1) usedB.add(matched + k);
    runs.push({ aStart: i, bStart: matched, length });
    i += length;
  }

  return runs;
}

function spanOf(words: readonly TranscriptWord[], start: number, length: number): {
  startMs: number;
  endMs: number;
  text: string;
} | null {
  const first = words[start];
  const last = words[start + length - 1];
  if (!first || !last) return null;
  return {
    startMs: first.startMs,
    endMs: last.endMs,
    text: words
      .slice(start, start + length)
      .map((word) => word.text)
      .join(' '),
  };
}

/**
 * Decide who each duplicated phrase actually belongs to.
 *
 * The first version of this compared each word against its own track's median
 * speech level and kept the relatively louder one. That is wrong, and a real
 * session showed exactly how: a track that is mostly quiet, with the call
 * bleeding into it, makes the bleed look loud against its own median, so the
 * quiet track wins and the person actually speaking is deleted. Worse, the
 * same reasoning cannot see the difference between a near microphone and a
 * generous input gain.
 *
 * So the signals now run in this order, strongest first:
 *
 *  1. A declared bleed source. If a human has said a microphone was picking up
 *     the call, that settles it — no measurement competes with knowing.
 *  2. Timing. Bleed arrives late, by the call latency. One lag measurement
 *     cannot prove that, because the alignment of two tracks on the session
 *     timeline carries an error of the same size; two modes of lag can, and
 *     which mode a phrase sits in is independent of the offset entirely.
 *  3. Raw level, before normalisation, and only on a decisive gap.
 *
 * Those three are judged per PAIR, and a pair is the wrong unit to decide
 * anything on: three microphones hear the same phrase, so three independent
 * verdicts are cast and they need not agree. So the verdicts are only evidence
 * here. Every verdict touching the same words is unioned into one utterance,
 * and the utterance gets exactly one owner — net verdicts among its own
 * tracks, then which microphone is the copy more often across the session,
 * then earliest, since bleed cannot arrive before the sound it copies.
 *
 * One owner per utterance is what makes the result consistent. It also keeps
 * the guarantee for free: there is always a winner, so a phrase is never
 * removed from every track, and the worst case is a line credited to the wrong
 * person rather than a sentence nobody knows is missing.
 */
export function resolveBleed(
  speakers: readonly SpeakerTranscript[],
  evidence: BleedEvidence,
  options: BleedOptions = BLEED_OPTIONS,
): {
  speakers: SpeakerTranscript[];
  dropped: BleedDrop[];
  unresolved: BleedUnresolved[];
  scores: TrackBleedScore[];
} {
  const removals = speakers.map(() => new Set<number>());
  const dropped: BleedDrop[] = [];
  const unresolved: BleedUnresolved[] = [];
  const timesCopy = new Map<string, number>();
  const timesSource = new Map<string, number>();
  const peakCorrelation = new Map<string, number>();
  const declared = evidence.bleedSources ?? new Set<string>();

  // Pass one records a verdict for every pair and every repeated run, and
  // tallies who tends to hold the copy across the whole session. Nothing is
  // deleted yet.
  //
  // With three or more microphones a phrase is heard by more than two of them,
  // and a decision taken one pair at a time cannot be made consistent
  // afterwards. A real session proved it: gideon beat okongooooo on timing,
  // oluwanifemi beat gideon, okongooooo beat oluwanifemi — a cycle that
  // deleted the host's own opening from his own track and left it scattered in
  // pieces across the two tracks that merely overheard it. Patching only the
  // case where every holder loses does not help, because here one of the three
  // always survived; it was just the wrong one.
  interface PairVerdict {
    readonly aIndex: number;
    readonly bIndex: number;
    readonly aWords: readonly number[];
    readonly bWords: readonly number[];
    readonly aStartMs: number;
    readonly bStartMs: number;
    readonly text: string;
    /** null when nothing could separate them; the group decides those. */
    readonly loserIsA: boolean | null;
    readonly reason: BleedReason;
    readonly detail: string;
  }
  const verdicts: PairVerdict[] = [];

  const noteCorrelation = (slug: string, r: number): void => {
    const current = peakCorrelation.get(slug);
    if (current === undefined || r > current) peakCorrelation.set(slug, r);
  };

  for (let x = 0; x < speakers.length; x += 1) {
    for (let y = x + 1; y < speakers.length; y += 1) {
      const left = speakers[x];
      const right = speakers[y];
      if (!left || !right) continue;

      const modes = evidence.modesFor(left.slug, right.slug);

      for (const run of findBleedRuns(left.words, right.words, options.toleranceMs)) {
        const leftSpan = spanOf(left.words, run.aStart, run.length);
        const rightSpan = spanOf(right.words, run.bStart, run.length);
        if (!leftSpan || !rightSpan) continue;

        const startMs = Math.min(leftSpan.startMs, rightSpan.startMs);
        const endMs = Math.max(leftSpan.endMs, rightSpan.endMs);

        let loserIsLeft: boolean | null = null;
        let reason: BleedReason = 'timing';
        let detail = '';

        // 1. Somebody told us.
        const leftDeclared = declared.has(left.slug);
        const rightDeclared = declared.has(right.slug);
        if (leftDeclared !== rightDeclared) {
          loserIsLeft = leftDeclared;
          reason = 'declared';
          detail = `${leftDeclared ? left.slug : right.slug} is a declared bleed source`;
        }

        // 2. Timing, judged against the pair's two lag modes.
        if (loserIsLeft === null && modes) {
          // A window wider than the phrase: correlation needs something to
          // bite on, and a three-word run is under a second.
          const lag = evidence.lagFor(
            left.slug,
            right.slug,
            Math.max(0, startMs - 1500),
            endMs + 1500,
          );
          if (lag && lag.r >= options.minCorrelation) {
            noteCorrelation(left.slug, lag.r);
            noteCorrelation(right.slug, lag.r);
            const toFirst = Math.abs(lag.lagMs - modes.sourceFirstMs);
            const toSecond = Math.abs(lag.lagMs - modes.sourceSecondMs);
            if (Math.abs(toFirst - toSecond) >= options.lagMarginMs) {
              // Nearer the mode where the FIRST track is the source means the
              // second track is holding the copy, and the other way round.
              loserIsLeft = toFirst > toSecond;
              reason = 'timing';
              detail =
                `lag ${Math.round(lag.lagMs)}ms (r=${lag.r.toFixed(2)}) sits with ` +
                `${toFirst < toSecond ? left.slug : right.slug} speaking ` +
                `[modes ${Math.round(modes.sourceFirstMs)}/${Math.round(modes.sourceSecondMs)}ms]`;
            }
          }
        }

        // 3. Raw level, and only when it is not close.
        if (loserIsLeft === null) {
          const leftDb = evidence.rawLevelDb(left.slug, leftSpan.startMs, leftSpan.endMs);
          const rightDb = evidence.rawLevelDb(right.slug, rightSpan.startMs, rightSpan.endMs);
          if (leftDb !== null && rightDb !== null) {
            const difference = leftDb - rightDb;
            if (Math.abs(difference) >= options.levelMarginDb) {
              loserIsLeft = difference < 0;
              reason = 'level';
              detail = `raw ${leftDb.toFixed(1)} dBFS vs ${rightDb.toFixed(1)} dBFS`;
            }
          }
        }

        if (loserIsLeft !== null) {
          const loser = loserIsLeft ? left : right;
          const winner = loserIsLeft ? right : left;
          timesCopy.set(loser.slug, (timesCopy.get(loser.slug) ?? 0) + 1);
          timesSource.set(winner.slug, (timesSource.get(winner.slug) ?? 0) + 1);
        }

        verdicts.push({
          aIndex: x,
          bIndex: y,
          aWords: Array.from({ length: run.length }, (_, k) => run.aStart + k),
          bWords: Array.from({ length: run.length }, (_, k) => run.bStart + k),
          aStartMs: leftSpan.startMs,
          bStartMs: rightSpan.startMs,
          text: leftSpan.text,
          loserIsA: loserIsLeft,
          reason,
          detail,
        });
      }
    }
  }

  // Pass two collects every verdict that touches the same words into one
  // utterance, and gives that utterance exactly ONE owner. Deciding the owner
  // per utterance rather than per pair is what makes a cycle impossible, as
  // opposed to detected and patched: there is only ever one winner to be
  // inconsistent with.
  const parent = new Map<string, string>();
  const nodeOf = (track: number, word: number): string => `${track}:${word}`;
  const find = (node: string): string => {
    let current = node;
    const path: string[] = [];
    for (;;) {
      const next = parent.get(current);
      if (next === undefined || next === current) break;
      path.push(current);
      current = next;
    }
    for (const step of path) parent.set(step, current);
    return current;
  };
  const union = (a: string, b: string): void => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  };

  for (const verdict of verdicts) {
    const nodes = [
      ...verdict.aWords.map((word) => nodeOf(verdict.aIndex, word)),
      ...verdict.bWords.map((word) => nodeOf(verdict.bIndex, word)),
    ];
    const first = nodes[0];
    if (first === undefined) continue;
    for (const node of nodes) union(first, node);
  }

  const groups = new Map<string, PairVerdict[]>();
  for (const verdict of verdicts) {
    const anchor = verdict.aWords[0];
    if (anchor === undefined) continue;
    const root = find(nodeOf(verdict.aIndex, anchor));
    const group = groups.get(root) ?? [];
    group.push(verdict);
    groups.set(root, group);
  }

  /**
   * How much of this track's history is being the source rather than the copy.
   *
   * This is the per-track bleed score, reused as a tiebreak. A microphone that
   * has been judged the copy two hundred times and the source thirty is not
   * suddenly the speaker on a phrase nothing local can settle. It is only
   * consulted once there is enough history to mean anything.
   */
  const sourceShare = (slug: string): number | null => {
    const copy = timesCopy.get(slug) ?? 0;
    const source = timesSource.get(slug) ?? 0;
    if (copy + source < 10) return null;
    return source / (copy + source);
  };

  for (const group of groups.values()) {
    const wordsByTrack = new Map<number, Set<number>>();
    const startByTrack = new Map<number, number>();
    const note = (track: number, indices: readonly number[], startMs: number): void => {
      const set = wordsByTrack.get(track) ?? new Set<number>();
      for (const index of indices) set.add(index);
      wordsByTrack.set(track, set);
      const current = startByTrack.get(track);
      if (current === undefined || startMs < current) startByTrack.set(track, startMs);
    };
    for (const verdict of group) {
      note(verdict.aIndex, verdict.aWords, verdict.aStartMs);
      note(verdict.bIndex, verdict.bWords, verdict.bStartMs);
    }

    const candidates = [...wordsByTrack.keys()];
    if (candidates.length < 2) continue;

    // 1. A declared bleed source never owns a phrase somebody else also has.
    //    If they are ALL declared, nothing is learned and everyone stays in.
    const undeclared = candidates.filter((index) => {
      const entry = speakers[index];
      return entry !== undefined && !declared.has(entry.slug);
    });
    const pool = undeclared.length > 0 ? undeclared : candidates;

    // 2. The verdicts among this utterance's own tracks, as a net score.
    const net = new Map<number, number>(pool.map((index) => [index, 0]));
    let decided = false;
    for (const verdict of group) {
      if (verdict.loserIsA === null) continue;
      const winner = verdict.loserIsA ? verdict.bIndex : verdict.aIndex;
      const loser = verdict.loserIsA ? verdict.aIndex : verdict.bIndex;
      if (!net.has(winner) || !net.has(loser)) continue;
      net.set(winner, (net.get(winner) ?? 0) + 1);
      net.set(loser, (net.get(loser) ?? 0) - 1);
      decided = true;
    }

    const topNet = Math.max(...pool.map((index) => net.get(index) ?? 0));
    let leaders = pool.filter((index) => (net.get(index) ?? 0) === topNet);
    let rule: BleedReason = decided && leaders.length === 1 ? 'timing' : 'earliest';
    // Verdicts were cast and cancelled out: this is the contradiction that the
    // old pairwise resolver acted on one edge at a time.
    const contradicted = decided && leaders.length > 1;

    // 3. The session-wide track record.
    if (leaders.length > 1) {
      const shares = leaders.map((index) => {
        const entry = speakers[index];
        return { index, share: entry ? sourceShare(entry.slug) : null };
      });
      if (shares.every((item) => item.share !== null)) {
        const top = Math.max(...shares.map((item) => item.share ?? 0));
        const within = shares.filter((item) => top - (item.share ?? 0) < 0.15);
        if (within.length < leaders.length) {
          leaders = within.map((item) => item.index);
          rule = 'track record';
        }
      }
    }

    const settledByEvidence = leaders.length === 1 && rule !== 'earliest';

    // 4. Earliest, which is what to do when nothing else knows: bleed cannot
    //    arrive before the sound it is a copy of.
    const winnerIndex = leaders.reduce((best, index) => {
      const here = startByTrack.get(index) ?? Number.POSITIVE_INFINITY;
      const there = startByTrack.get(best) ?? Number.POSITIVE_INFINITY;
      return here < there ? index : best;
    }, leaders[0] ?? candidates[0] ?? 0);

    const winner = speakers[winnerIndex];
    if (!winner) continue;

    if (!settledByEvidence) {
      const others = candidates.filter((index) => index !== winnerIndex);
      const firstOther = others[0];
      const otherEntry = firstOther === undefined ? undefined : speakers[firstOther];
      unresolved.push({
        slugs: [winner.slug, otherEntry?.slug ?? winner.slug],
        text: group[0]?.text ?? '',
        startMs: startByTrack.get(winnerIndex) ?? 0,
        why:
          rule === 'track record'
            ? 'settled by which microphone usually holds the copy'
            : contradicted
              ? 'the tracks contradicted each other, so the earliest one kept it'
              : 'nothing could tell them apart, so the earliest track kept it',
      });
    }

    for (const index of candidates) {
      if (index === winnerIndex) continue;
      const entry = speakers[index];
      const indices = wordsByTrack.get(index);
      if (!entry || !indices) continue;
      const ordered = [...indices].sort((a, b) => a - b);
      const span = spanOf(entry.words, ordered[0] ?? 0, ordered.length);
      if (!span) continue;

      // Prefer the verdict that actually named this track against this winner,
      // so the report says why rather than only what.
      const naming = group.find(
        (verdict) =>
          verdict.loserIsA !== null &&
          (verdict.loserIsA ? verdict.aIndex : verdict.bIndex) === index &&
          (verdict.loserIsA ? verdict.bIndex : verdict.aIndex) === winnerIndex,
      );

      const removal = removals[index];
      if (removal) for (const wordIndex of ordered) removal.add(wordIndex);

      dropped.push({
        slug: entry.slug,
        keptSlug: winner.slug,
        text: span.text,
        startMs: span.startMs,
        endMs: span.endMs,
        runLength: ordered.length,
        reason: naming?.reason ?? rule,
        detail:
          naming?.detail ??
          (rule === 'track record'
            ? `${winner.slug} is far more often the source across this session`
            : rule === 'timing'
              ? `the verdicts across this utterance put ${winner.slug} at the source`
              : `${winner.slug} has it earliest, and bleed cannot arrive first`),
      });
    }
  }

  const scores: TrackBleedScore[] = speakers.map((entry, index) => {
    const removal = removals[index];
    const lost = removal?.size ?? 0;
    const copy = timesCopy.get(entry.slug) ?? 0;
    const source = timesSource.get(entry.slug) ?? 0;
    const silence = countWordsInSilence(entry, evidence, options);
    const share = entry.words.length > 0 ? lost / entry.words.length : 0;
    return {
      slug: entry.slug,
      words: entry.words.length,
      wordsLostToBleed: lost,
      bleedShare: share,
      timesCopy: copy,
      timesSource: source,
      peakCorrelation: peakCorrelation.get(entry.slug) ?? null,
      wordsInSilence: silence,
      // A microphone that is mostly hearing other people, or that keeps
      // producing words in its own silence, was in the room with the call.
      likelyNoHeadphones:
        declared.has(entry.slug) ||
        share >= 0.2 ||
        (copy >= 5 && copy >= source * 3) ||
        (entry.words.length > 0 && silence / entry.words.length >= 0.25),
    };
  });

  return {
    speakers: speakers.map((entry, index) => {
      const removal = removals[index];
      if (!removal || removal.size === 0) return entry;
      return {
        ...entry,
        words: entry.words.filter((_word, wordIndex) => !removal.has(wordIndex)),
      };
    }),
    dropped,
    unresolved,
    scores,
  };
}

/**
 * Words transcribed where that track's own microphone heard nothing.
 *
 * This is the lone "I", "have", "don't" that Whisper emits over silence, and
 * it is judged WITHIN one track — which is a different question from the one
 * that misattributed speech earlier. Comparing a word against its own track's
 * median to decide who was louder was wrong; asking whether a word happened
 * during this track's own silence is exactly what its own median is for. Both
 * tests must agree: far below this track's speech AND quiet in absolute terms,
 * so a quietly-recorded track is not mistaken for an empty one.
 */
function countWordsInSilence(
  speaker: SpeakerTranscript,
  evidence: BleedEvidence,
  options: BleedOptions,
): number {
  const speech = evidence.speechLevelDb(speaker.slug);
  let count = 0;
  for (const word of speaker.words) {
    const level = evidence.rawLevelDb(speaker.slug, word.startMs, word.endMs);
    if (level === null) continue;
    const absolutelyQuiet = level <= options.silenceFloorDb;
    const farBelowSpeech = speech !== null && level <= speech - options.silenceBelowSpeechDb;
    if (absolutelyQuiet && farBelowSpeech) count += 1;
  }
  return count;
}

/**
 * Drop words that this track's own microphone did not hear, or that Whisper
 * was not confident about.
 *
 * Separate from bleed, and applied first: a hallucination is not somebody
 * else's speech, it is nobody's, and letting it reach the bleed stage invites
 * it to be matched against a real word on another track.
 */
export function dropSilentWords(
  speaker: SpeakerTranscript,
  evidence: BleedEvidence,
  options: BleedOptions = BLEED_OPTIONS,
): { words: TranscriptWord[]; droppedSilent: number; droppedUnsure: number } {
  const speech = evidence.speechLevelDb(speaker.slug);
  const words: TranscriptWord[] = [];
  let droppedSilent = 0;
  let droppedUnsure = 0;

  for (const word of speaker.words) {
    if (word.confidence !== null && word.confidence !== undefined && word.confidence < options.minConfidence) {
      droppedUnsure += 1;
      continue;
    }
    const level = evidence.rawLevelDb(speaker.slug, word.startMs, word.endMs);
    if (level !== null) {
      const absolutelyQuiet = level <= options.silenceFloorDb;
      const farBelowSpeech = speech !== null && level <= speech - options.silenceBelowSpeechDb;
      if (absolutelyQuiet && farBelowSpeech) {
        droppedSilent += 1;
        continue;
      }
    }
    words.push(word);
  }

  return { words, droppedSilent, droppedUnsure };
}

// --- one timeline from several speakers ----------------------------------------

export interface OverlapResolution {
  readonly slug: string;
  readonly startMs: number;
  /**
   * Always 'dropped'. A cue cannot be shortened to make room without going
   * under `requiredDurationMs`, so giving way means going entirely.
   */
  readonly action: 'dropped';
  readonly againstSlug: string;
}

/**
 * Merge every speaker's cues into one caption track.
 *
 * Two cues cannot share the band: it holds two lines, and stacking a second
 * speaker underneath would make it four. So an overlap is resolved by one cue
 * going entirely, and that is not a shortcut — it follows from
 * `requiredDurationMs`. A cue already lasts exactly as long as its words take
 * to say, so there is no slack in either one to shorten: any trim at all puts
 * it under its own floor. Shortening used to be allowed, against a flat 450 ms
 * constant, and on a real session it put thirteen words on screen for 570 ms
 * because a one-word "hello" overlapped the sentence and was louder across the
 * overlap. Both cues were then unreadable instead of one.
 *
 * The band goes to the cue carrying more speech, and to the louder speaker when
 * they carry the same. More speech first, because a lone word overlapping a
 * sentence is nearly always a fragment of that same sentence that the bleed
 * matcher could not pair, and because the alternative takes more words off the
 * screen. Nothing is lost from the transcript either way: captions.srt and the
 * per-person .srt keep every word, and the drop is counted in report.txt.
 */
export function mergeCues(
  cueLists: readonly (readonly CaptionCue[])[],
  energy: EnergyLookup | null = null,
  limits: CaptionLimits = CAPTION_LIMITS,
): { cues: CaptionCue[]; resolutions: OverlapResolution[] } {
  const all = cueLists
    .flat()
    .slice()
    .sort((left, right) => left.startMs - right.startMs || left.slug.localeCompare(right.slug));

  const cues: CaptionCue[] = [];
  const resolutions: OverlapResolution[] = [];

  for (const cue of all) {
    const previous = cues[cues.length - 1];
    if (!previous || previous.endMs <= cue.startMs) {
      cues.push(cue);
      continue;
    }

    const overlapStart = cue.startMs;
    const overlapEnd = Math.min(previous.endMs, cue.endMs);
    const previousDb = energy?.(previous.slug, overlapStart, overlapEnd) ?? null;
    const currentDb = energy?.(cue.slug, overlapStart, overlapEnd) ?? null;
    const louderIsLater =
      previousDb !== null && currentDb !== null ? currentDb > previousDb : true;

    const laterWins =
      cue.words.length !== previous.words.length
        ? cue.words.length > previous.words.length
        : louderIsLater;

    if (laterWins) {
      cues.pop();
      resolutions.push({
        slug: previous.slug,
        startMs: previous.startMs,
        action: 'dropped',
        againstSlug: cue.slug,
      });
      cues.push(cue);
      continue;
    }

    resolutions.push({
      slug: cue.slug,
      startMs: cue.startMs,
      action: 'dropped',
      againstSlug: previous.slug,
    });
  }

  // Hold the brief ones again, now that the timeline is final.
  //
  // extendShortCues already ran per speaker, but its ceiling was that speaker's
  // OWN next cue, and a drop above can take that neighbour away — leaving a cue
  // short while the screen time it was denied is now spare. On a real session
  // that left eight cues under the minimum and one of 1 ms. Re-running it here
  // is the same rule applied to the timeline that will actually be burned in.
  return { cues: extendShortCues(cues, limits), resolutions };
}

// --- subtitle files -------------------------------------------------------------

function pad(value: number, width: number): string {
  return String(Math.floor(value)).padStart(width, '0');
}

function clock(ms: number, decimalMark: string): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}${decimalMark}${pad(
    safe % 1000,
    3,
  )}`;
}

export function formatSrtTime(ms: number): string {
  return clock(ms, ',');
}

export function formatVttTime(ms: number): string {
  return clock(ms, '.');
}

export interface SubtitleOptions {
  readonly speakerNames?: boolean;
}

function cueText(cue: CaptionCue, options: SubtitleOptions): readonly string[] {
  if (!options.speakerNames) return cue.lines;
  const [first, ...rest] = cue.lines;
  return [`${cue.speaker}: ${first ?? ''}`, ...rest];
}

export function toSrt(cues: readonly CaptionCue[], options: SubtitleOptions = {}): string {
  return (
    cues
      .map((cue, index) =>
        [
          String(index + 1),
          `${formatSrtTime(cue.startMs)} --> ${formatSrtTime(cue.endMs)}`,
          ...cueText(cue, options),
        ].join('\n'),
      )
      .join('\n\n') + (cues.length > 0 ? '\n' : '')
  );
}

export function toVtt(cues: readonly CaptionCue[], options: SubtitleOptions = {}): string {
  const body = cues
    .map((cue) =>
      [
        `${formatVttTime(cue.startMs)} --> ${formatVttTime(cue.endMs)}`,
        ...cueText(cue, options),
      ].join('\n'),
    )
    .join('\n\n');
  return `WEBVTT\n\n${body}${cues.length > 0 ? '\n' : ''}`;
}

// --- the burn-in timeline ----------------------------------------------------------

export interface CaptionFrameEntry {
  readonly path: string;
  readonly durationMs: number;
  /** Null for the transparent stretches between cues. */
  readonly cueIndex: number | null;
}

/**
 * The caption track, as a list of images and how long each is held.
 *
 * This becomes an ffmpeg concat list: one input, one overlay, however many
 * cues there are. The alternative — an input and an `overlay ...
 * enable='between(t,a,b)'` per cue — costs an extra decoder and an extra
 * filter for every line of dialogue, which a thirty-minute session turns into
 * several hundred of each.
 *
 * Gaps are an explicit fully-transparent image rather than an absence, because
 * the concat demuxer has no notion of a hole: without them the previous
 * caption would simply stay on screen until the next one replaced it.
 */
export function captionTimeline(
  cues: readonly CaptionCue[],
  cuePaths: readonly string[],
  transparentPath: string,
  totalMs: number,
): CaptionFrameEntry[] {
  if (cuePaths.length !== cues.length) {
    throw new Error(
      `Got ${cuePaths.length} caption image(s) for ${cues.length} cue(s); they must match`,
    );
  }

  const entries: CaptionFrameEntry[] = [];
  let cursor = 0;

  cues.forEach((cue, index) => {
    const path = cuePaths[index];
    if (path === undefined) return;
    const start = Math.max(cursor, Math.round(cue.startMs));
    const end = Math.min(Math.round(cue.endMs), Math.round(totalMs));
    if (end <= start) return;

    if (start > cursor) {
      entries.push({ path: transparentPath, durationMs: start - cursor, cueIndex: null });
    }
    entries.push({ path, durationMs: end - start, cueIndex: index });
    cursor = end;
  });

  if (cursor < totalMs) {
    entries.push({
      path: transparentPath,
      durationMs: Math.round(totalMs) - cursor,
      cueIndex: null,
    });
  }

  return entries;
}

/**
 * The concat list ffmpeg reads.
 *
 * Two things here are not style choices.
 *
 * Every path must be ABSOLUTE. The concat demuxer resolves a relative path
 * against the directory holding the list, not against the working directory —
 * so a list written at `renders/<id>/captions/captions.txt` naming
 * `renders/<id>/captions/gap.png` sends ffmpeg looking for
 * `renders/<id>/captions/renders/<id>/captions/gap.png`, and the render dies
 * at the last step with every caption already drawn. This refuses a relative
 * path rather than writing a list that cannot work.
 *
 * The last file is repeated with no duration of its own, because the concat
 * demuxer gives the final entry no end, and without the repeat ffmpeg drops
 * the last image a frame early — which, when the session ends on a caption,
 * is the one cue a person is most likely to be reading.
 */
export function captionConcatList(entries: readonly CaptionFrameEntry[]): string {
  if (entries.length === 0) return '';
  const lines: string[] = [];
  for (const entry of entries) {
    if (!entry.path.startsWith('/')) {
      throw new Error(
        `A caption concat list needs absolute paths; got "${entry.path}". ` +
          'The demuxer resolves relative paths against the list file, so this would double up.',
      );
    }
    lines.push(`file '${entry.path}'`);
    lines.push(`duration ${(entry.durationMs / 1000).toFixed(3)}`);
  }
  const last = entries[entries.length - 1];
  if (last) lines.push(`file '${last.path}'`);
  return `${lines.join('\n')}\n`;
}

/** Which cue, if any, is on screen at this moment. For tests and for the preview. */
export function cueAt(cues: readonly CaptionCue[], ms: number): CaptionCue | null {
  for (const cue of cues) {
    if (ms >= cue.startMs && ms < cue.endMs) return cue;
  }
  return null;
}
