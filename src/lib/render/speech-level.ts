/**
 * How loud someone is, relative to how loud they usually are.
 *
 * This exists for one job: deciding, when the same words appear on two
 * people's tracks at the same moment, whose microphone they actually belong
 * to. The naive answer — compare the two tracks' levels — does not work here,
 * because the audio captions are produced from has already been normalised to
 * −16 LUFS per track. Comparing those absolute levels measures what the
 * loudness normaliser did, not who was nearer the microphone.
 *
 * So every measurement is expressed in dB relative to that track's OWN speech
 * level. A person's own voice sits near 0 by construction; another room's
 * voice leaking into their microphone sits well below it, whatever the
 * normaliser did to the track as a whole. The comparison is then between two
 * numbers that mean the same thing.
 *
 * Pure: the samples arrive from ffmpeg in the script, the arithmetic is here.
 */

/** Anything quieter than this is silence as far as a microphone is concerned. */
const FLOOR_DB = -120;

export interface SpeechEnvelope {
  readonly frameMs: number;
  /** One RMS level per frame, in dBFS. */
  readonly framesDb: readonly number[];
  /**
   * This track's own speech level: the median of frames loud enough to be
   * speech. Median rather than mean because a cough, a door or one clipped
   * frame should not move it.
   */
  readonly medianSpeechDb: number;
  /** How many frames were counted as speech at all. */
  readonly speechFrames: number;
}

function toDb(power: number): number {
  if (!Number.isFinite(power) || power <= 0) return FLOOR_DB;
  return Math.max(FLOOR_DB, 10 * Math.log10(power));
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return FLOOR_DB;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.round((sorted.length - 1) * fraction)),
  );
  return sorted[index] ?? FLOOR_DB;
}

/**
 * Build an envelope from samples, one frame at a time.
 *
 * Streamed rather than buffered for the same reason ClipTracker is: an hour of
 * 48 kHz mono is 170 million samples, and the envelope is twenty thousand
 * numbers.
 */
export class SpeechLevelTracker {
  private readonly samplesPerFrame: number;
  private readonly frames: number[] = [];
  private sum = 0;
  private count = 0;

  constructor(
    sampleRate: number,
    readonly frameMs: number = 20,
  ) {
    if (sampleRate <= 0) throw new Error('sampleRate must be positive');
    if (frameMs <= 0) throw new Error('frameMs must be positive');
    this.samplesPerFrame = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  }

  /** One sample, as a float in [-1, 1]. */
  add(sample: number): void {
    this.sum += sample * sample;
    this.count += 1;
    if (this.count >= this.samplesPerFrame) {
      this.frames.push(toDb(this.sum / this.count));
      this.sum = 0;
      this.count = 0;
    }
  }

  finish(): SpeechEnvelope {
    if (this.count > 0) {
      this.frames.push(toDb(this.sum / this.count));
      this.sum = 0;
      this.count = 0;
    }
    return buildEnvelope(this.frames, this.frameMs);
  }
}

/**
 * Work out a track's own speech level from its frames.
 *
 * The gate is set relative to the track's loud end (its 95th percentile)
 * rather than at a fixed dBFS, because a fixed threshold would classify a
 * quietly recorded track as pure silence and a hot one as speech throughout.
 * 25 dB below the loud end is comfortably under conversational level and
 * comfortably above room tone.
 */
export function buildEnvelope(framesDb: readonly number[], frameMs: number): SpeechEnvelope {
  const sorted = [...framesDb].sort((left, right) => left - right);
  const loud = percentile(sorted, 0.95);
  const gate = loud - 25;
  const speech = sorted.filter((value) => value >= gate && value > FLOOR_DB);
  return {
    frameMs,
    framesDb,
    medianSpeechDb: speech.length > 0 ? percentile(speech, 0.5) : loud,
    speechFrames: speech.length,
  };
}

/**
 * The level over one window, in dBFS.
 *
 * Averaged as POWER and then converted, not as decibels. Averaging decibels
 * would let one silent frame in the middle of a word drag the figure down by
 * tens of dB, which is how a clearly-spoken word gets mistaken for bleed.
 */
export function windowLevelDb(
  envelope: SpeechEnvelope,
  startMs: number,
  endMs: number,
): number | null {
  if (envelope.framesDb.length === 0) return null;
  const first = Math.max(0, Math.floor(startMs / envelope.frameMs));
  const last = Math.min(
    envelope.framesDb.length - 1,
    Math.max(first, Math.ceil(endMs / envelope.frameMs) - 1),
  );
  if (first > envelope.framesDb.length - 1) return null;

  let power = 0;
  let counted = 0;
  for (let index = first; index <= last; index += 1) {
    const db = envelope.framesDb[index];
    if (db === undefined) continue;
    power += 10 ** (db / 10);
    counted += 1;
  }
  if (counted === 0) return null;
  return toDb(power / counted);
}

/** The same window, in dB relative to this track's own speech level. */
export function relativeLevelDb(
  envelope: SpeechEnvelope,
  startMs: number,
  endMs: number,
): number | null {
  const level = windowLevelDb(envelope, startMs, endMs);
  if (level === null) return null;
  return level - envelope.medianSpeechDb;
}

/**
 * An EnergyLookup over several tracks, for resolveBleed and mergeCues.
 *
 * Returns null for a track with no envelope rather than a default, so a
 * missing measurement reads as "cannot tell" and both speakers are kept —
 * never as "this one was quiet", which would delete a line.
 */
export function makeEnergyLookup(
  envelopes: ReadonlyMap<string, SpeechEnvelope>,
): (slug: string, startMs: number, endMs: number) => number | null {
  return (slug, startMs, endMs) => {
    const envelope = envelopes.get(slug);
    if (!envelope) return null;
    return relativeLevelDb(envelope, startMs, endMs);
  };
}

// --- who spoke first ---------------------------------------------------------

/**
 * Cross-correlation of two energy envelopes.
 *
 * A POSITIVE lag means `b` is the delayed one: the same sound appears in `b`
 * that many milliseconds after it appears in `a`. Verified against a synthetic
 * pair before any of this was wired up, because a sign error here inverts
 * every attribution it feeds and produces a system that is confidently and
 * consistently wrong.
 *
 * Envelopes, not samples: an hour of audio is 170 million samples and six
 * thousand envelope frames, and the thing being measured — when a burst of
 * speech arrives — is visible in both.
 */
export function crossCorrelate(
  a: readonly number[],
  b: readonly number[],
  maxLagMs: number,
  frameMs: number,
): { lagMs: number; r: number } | null {
  const n = Math.min(a.length, b.length);
  const maxLag = Math.round(maxLagMs / frameMs);
  if (n < maxLag * 2 + 8) return null;

  const normalise = (values: readonly number[]): number[] => {
    const mean = values.reduce((total, value) => total + value, 0) / values.length;
    const centred = values.map((value) => value - mean);
    const energy = Math.sqrt(centred.reduce((total, value) => total + value * value, 0));
    return energy > 0 ? centred.map((value) => value / energy) : centred;
  };

  const left = normalise(a.slice(0, n));
  const right = normalise(b.slice(0, n));

  let bestLag = 0;
  let bestR = -2;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    let counted = 0;
    for (let index = Math.max(0, -lag); index < Math.min(n, n - lag); index += 1) {
      sum += (left[index] ?? 0) * (right[index + lag] ?? 0);
      counted += 1;
    }
    if (counted > maxLag && sum > bestR) {
      bestR = sum;
      bestLag = lag;
    }
  }
  return bestR <= -2 ? null : { lagMs: bestLag * frameMs, r: bestR };
}

/** The frames covering one window, for correlating a single phrase. */
export function framesBetween(
  envelope: SpeechEnvelope,
  startMs: number,
  endMs: number,
): number[] {
  const first = Math.max(0, Math.floor(startMs / envelope.frameMs));
  const last = Math.min(envelope.framesDb.length, Math.ceil(endMs / envelope.frameMs));
  // Back to linear amplitude: correlating decibels would weight near-silence
  // as heavily as speech, and near-silence is where the noise is.
  return envelope.framesDb.slice(first, last).map((db) => 10 ** (db / 20));
}

export interface LagModes {
  /** Lag seen when the FIRST track of the pair is the one actually speaking. */
  readonly sourceFirstMs: number;
  /** Lag seen when the SECOND track is. */
  readonly sourceSecondMs: number;
  readonly samples: number;
  readonly separationMs: number;
}

/**
 * Split a pair's measured lags into the two modes they fall into.
 *
 * This is what makes timing usable at all, and the reason is worth stating.
 * A measured lag confounds two things: the call latency, which delays bleed,
 * and the error in aligning the two tracks on the session timeline, which
 * delays everything. On a real session those are the same size — the clock
 * offsets on this project's own recordings carry 50–70 ms of uncertainty
 * each, against a call latency of much the same order — so one lag
 * measurement cannot say which it is seeing.
 *
 * Two measurements can. Where A is speaking the lag is (latency + offset);
 * where B is speaking it is (latency − offset). So the lags a pair produces
 * over a whole session fall into two clusters, and the HIGHER cluster is
 * always the one where A is the source, whatever the offset happens to be.
 * The offset never has to be known, only that it is constant — and a
 * phrase is attributed by which cluster its own lag sits nearer.
 *
 * Returns null when the lags do not separate: one cluster means one person
 * did all the talking, or that the measurement is noise, and either way
 * timing has nothing to say.
 */
export function estimateLagModes(
  lags: readonly number[],
  minSeparationMs = 60,
): LagModes | null {
  if (lags.length < 6) return null;
  const sorted = [...lags].sort((left, right) => left - right);

  // Two-means on one dimension, seeded at the extremes. Converges in a few
  // passes and cannot get the ordering wrong, which is all that is asked of it.
  let low = sorted[0] ?? 0;
  let high = sorted[sorted.length - 1] ?? 0;
  for (let pass = 0; pass < 20; pass += 1) {
    const lowGroup: number[] = [];
    const highGroup: number[] = [];
    for (const lag of sorted) {
      if (Math.abs(lag - low) <= Math.abs(lag - high)) lowGroup.push(lag);
      else highGroup.push(lag);
    }
    if (lowGroup.length === 0 || highGroup.length === 0) return null;
    const nextLow = lowGroup.reduce((t, v) => t + v, 0) / lowGroup.length;
    const nextHigh = highGroup.reduce((t, v) => t + v, 0) / highGroup.length;
    if (nextLow === low && nextHigh === high) break;
    low = nextLow;
    high = nextHigh;
  }

  const separation = high - low;
  if (separation < minSeparationMs) return null;
  return {
    sourceFirstMs: high,
    sourceSecondMs: low,
    samples: lags.length,
    separationMs: separation,
  };
}

/**
 * Measure the lag between two tracks over many windows across a session.
 *
 * Only windows where the two actually correlate are kept: where nobody is
 * bleeding into anybody, the lag of maximum correlation is the lag of
 * whatever noise happened to line up, and feeding that to estimateLagModes
 * would invent two modes out of nothing.
 */
export function sampleLags(
  a: SpeechEnvelope,
  b: SpeechEnvelope,
  options: {
    readonly windowMs?: number;
    readonly maxLagMs?: number;
    readonly minCorrelation?: number;
  } = {},
): { readonly lagMs: number; readonly r: number; readonly startMs: number }[] {
  const windowMs = options.windowMs ?? 8_000;
  const maxLagMs = options.maxLagMs ?? 600;
  const minCorrelation = options.minCorrelation ?? 0.35;
  const frameMs = a.frameMs;
  const spanMs = Math.min(a.framesDb.length, b.framesDb.length) * frameMs;
  const found: { lagMs: number; r: number; startMs: number }[] = [];

  for (let startMs = 0; startMs + windowMs <= spanMs; startMs += windowMs) {
    const result = crossCorrelate(
      framesBetween(a, startMs, startMs + windowMs),
      framesBetween(b, startMs, startMs + windowMs),
      maxLagMs,
      frameMs,
    );
    if (result && result.r >= minCorrelation) {
      found.push({ lagMs: result.lagMs, r: result.r, startMs });
    }
  }
  return found;
}
