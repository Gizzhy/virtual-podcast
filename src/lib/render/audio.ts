/**
 * Optional audio polish, as filter graphs.
 *
 * Nothing here touches a recording. The raw upload in R2 and the raw
 * tracks/<name>.wav are the record of what was said; everything this module
 * produces is an extra file you can take or leave. That separation is the
 * whole point: noise reduction and compression are judgement calls that look
 * different on every voice and every room, and a judgement call must never be
 * the only copy you have.
 *
 * Pure, so the chains can be read and tested without rendering anything. The
 * script that runs them lives in scripts/render.ts.
 */

export type EnhanceLevel = 'off' | 'light' | 'strong';

export const ENHANCE_LEVELS: readonly EnhanceLevel[] = ['off', 'light', 'strong'];

export function isEnhanceLevel(value: string): value is EnhanceLevel {
  return (ENHANCE_LEVELS as readonly string[]).includes(value);
}

/**
 * Which noise reducer to use.
 *
 * RNNoise is a trained recurrent network and is markedly better on room tone
 * and fan noise than spectral subtraction, but ffmpeg ships the filter without
 * any model: `arnndn` needs a .rnnn file that has to come from somewhere else.
 * So the choice is resolved at run time rather than assumed, and afftdn is the
 * fallback that always works.
 */
export type Denoiser =
  | { readonly kind: 'rnnoise'; readonly modelPath: string }
  | { readonly kind: 'afftdn' }
  | { readonly kind: 'none' };

export interface LoudnessTarget {
  /** Integrated loudness, LUFS. */
  readonly i: number;
  /** Maximum true peak, dBTP. */
  readonly tp: number;
  /** Loudness range. */
  readonly lra: number;
}

/**
 * -16 LUFS: the usual target for stereo podcast delivery, and what Apple
 * Podcasts and Spotify normalise towards. True peak is held at -1.5 dBTP
 * rather than 0 so that lossy encoding downstream cannot clip.
 */
export const DEFAULT_LOUDNESS: LoudnessTarget = { i: -16, tp: -1.5, lra: 11 };

/** What loudnorm's first pass measured, which its second pass needs. */
export interface LoudnormMeasurement {
  readonly inputI: number;
  readonly inputTp: number;
  readonly inputLra: number;
  readonly inputThresh: number;
  readonly targetOffset: number;
}

/**
 * Quote a value for use inside a filter argument.
 *
 * A model or font path can contain spaces, and a filtergraph treats ':' as an
 * argument separator and ',' as a stage separator, so an unquoted path breaks
 * the graph in ways the error message does not explain. Inside single quotes
 * ffmpeg takes everything literally except the quote itself.
 */
export function escapeFilterValue(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

interface LevelSettings {
  /** afftdn noise reduction in dB, and its assumed noise floor. */
  readonly noiseReductionDb: number;
  readonly noiseFloorDb: number;
  /** acompressor threshold as linear amplitude, with its dB equivalent. */
  readonly thresholdLinear: number;
  readonly ratio: number;
  readonly makeup: number;
}

/**
 * The two levels, as numbers rather than adjectives.
 *
 * "light" is meant to be safe on any voice: enough to even out a speaker who
 * drifts off-mic and to take the edge off room tone, little enough that it
 * cannot be heard working. "strong" trades that safety for a noisier room, and
 * will audibly pump and smear sibilance on some voices — which is exactly what
 * --sample exists to let you hear before committing an hour to it.
 */
const SETTINGS: Record<Exclude<EnhanceLevel, 'off'>, LevelSettings> = {
  // threshold 0.126 ~ -18 dBFS, makeup 1.4 ~ +2.9 dB
  light: { noiseReductionDb: 10, noiseFloorDb: -40, thresholdLinear: 0.126, ratio: 3, makeup: 1.4 },
  // threshold 0.1 = -20 dBFS, makeup 1.8 ~ +5.1 dB
  strong: { noiseReductionDb: 20, noiseFloorDb: -30, thresholdLinear: 0.1, ratio: 4, makeup: 1.8 },
};

function denoiseStage(denoiser: Denoiser, settings: LevelSettings): string | null {
  switch (denoiser.kind) {
    case 'rnnoise':
      return `arnndn=m=${escapeFilterValue(denoiser.modelPath)}`;
    case 'afftdn':
      return `afftdn=nr=${settings.noiseReductionDb}:nf=${settings.noiseFloorDb}`;
    case 'none':
      return null;
  }
}

function loudnormStage(
  target: LoudnessTarget,
  measured: LoudnormMeasurement | null,
  sampleRate: number,
  measuring: boolean,
): string[] {
  const base = [`I=${target.i}`, `TP=${target.tp}`, `LRA=${target.lra}`];
  // Mono voice measured as a single channel reads about 3 LU quieter than the
  // same signal heard from both speakers, which is how every player will
  // present it. dual_mono makes the measurement match what a listener hears.
  base.push('dual_mono=true');

  if (measured) {
    base.push(
      `measured_I=${measured.inputI}`,
      `measured_TP=${measured.inputTp}`,
      `measured_LRA=${measured.inputLra}`,
      `measured_thresh=${measured.inputThresh}`,
      `offset=${measured.targetOffset}`,
      // With real measurements loudnorm can apply one gain to the whole file
      // instead of riding it, which leaves the performance intact.
      'linear=true',
    );
  } else if (measuring) {
    base.push('print_format=json');
  }
  // Neither: a single dynamic pass. Used when the measurement came back
  // unusable, which happens when the audio is silent — a participant's gap, or
  // a --sample window that landed inside one. Riding the level is wrong for
  // speech but it is safe, whereas a linear gain from a bogus measurement
  // would amplify silence into a wall of noise.

  return [
    `loudnorm=${base.join(':')}`,
    // loudnorm works internally at 192 kHz and hands that back. Without this
    // the wav silently comes out at 192 kHz, four times the size, and no
    // longer matching the raw track beside it.
    `aresample=${sampleRate}`,
  ];
}

export interface EnhanceOptions {
  readonly level: EnhanceLevel;
  readonly denoiser: Denoiser;
  readonly target?: LoudnessTarget;
  readonly sampleRate?: number;
  /** First-pass measurements, for the linear second pass. */
  readonly measured?: LoudnormMeasurement | null;
  /** True for the measuring pass, which prints stats and writes nothing. */
  readonly measuring?: boolean;
  /** High-pass corner. Rumble, desk bumps and handling noise live below it. */
  readonly highPassHz?: number;
  /**
   * Strip everything but speech before measuring.
   *
   * Only meaningful on a measuring pass: it changes what loudnorm is shown,
   * not what gets written. See SPEECH_GATE.
   */
  readonly gateToSpeech?: boolean;
  /** Gate threshold, when gating. Defaults to SPEECH_GATE.thresholdDb. */
  readonly gateThresholdDb?: number;
  /**
   * Lift by exactly this much instead of normalising to the target.
   *
   * Used when the gain was capped: loudnorm cannot be made to apply a gain
   * other than the one it works out for itself. See decideGain.
   */
  readonly fixedGainDb?: number;
  /**
   * Clean the track up but leave its level alone.
   *
   * Used when no speech was found: there is nothing to normalise towards, and
   * lifting room noise to a speech target is the exact failure this is here to
   * prevent.
   */
  readonly skipLoudness?: boolean;
}

/**
 * The enhancement chain, stage by stage.
 *
 * Order matters and is deliberate: high-pass first so the denoiser and the
 * compressor never see rumble they would otherwise try to work on; denoise
 * before compression so the compressor does not pull the noise floor up
 * between words; loudness last, so it measures what will actually be heard.
 */
export function enhanceStages(options: EnhanceOptions): string[] {
  if (options.level === 'off') return [];

  const settings = SETTINGS[options.level];
  const sampleRate = options.sampleRate ?? 48_000;
  const highPassHz = options.highPassHz ?? 80;
  const stages: string[] = [`highpass=f=${highPassHz}:poles=2`];

  const denoise = denoiseStage(options.denoiser, settings);
  if (denoise) stages.push(denoise);

  stages.push(
    `acompressor=threshold=${settings.thresholdLinear}:ratio=${settings.ratio}:` +
      `attack=20:release=250:makeup=${settings.makeup}`,
  );

  // The gate goes after the compressor so it judges the signal loudnorm is
  // about to see, not the one that arrived.
  if (options.gateToSpeech) {
    stages.push(...speechGateStages(options.gateThresholdDb));
  }

  if (options.skipLoudness) {
    stages.push(`aresample=${sampleRate}`);
    return stages;
  }

  if (options.fixedGainDb !== undefined) {
    stages.push(
      ...fixedGainStages(options.fixedGainDb, options.target ?? DEFAULT_LOUDNESS, sampleRate),
    );
    return stages;
  }

  stages.push(
    ...loudnormStage(
      options.target ?? DEFAULT_LOUDNESS,
      options.measured ?? null,
      sampleRate,
      options.measuring ?? false,
    ),
  );

  return stages;
}

/** The chain as one filter string. */
export function enhanceChain(options: EnhanceOptions): string {
  return enhanceStages(options).join(',');
}

/**
 * Normalise a finished mix.
 *
 * Needed because every track was normalised on its own: four voices each at
 * -16 LUFS, summed, land near -10 and can clip. The mix is measured and
 * normalised as its own programme, with a limiter behind it to catch a true
 * peak that slips through on a sample too short for loudnorm to measure well.
 */
export function mixNormalizeStages(
  target: LoudnessTarget,
  measured: LoudnormMeasurement | null,
  sampleRate = 48_000,
  measuring = false,
): string[] {
  return [
    ...loudnormStage(target, measured, sampleRate, measuring),
    `alimiter=limit=${dbToLinear(target.tp)}:level=disabled`,
  ];
}

export function dbToLinear(db: number): number {
  return Number(Math.pow(10, db / 20).toFixed(6));
}

/**
 * Pull loudnorm's measurements out of ffmpeg's stderr.
 *
 * It prints a JSON object at the end of the run. There can be more than one
 * when several loudnorm instances are in the graph, so the LAST complete
 * object wins — that is the one belonging to the final stage.
 */
export function parseLoudnormJson(stderr: string): LoudnormMeasurement | null {
  const matches = [...stderr.matchAll(/\{[^{}]*"input_i"[\s\S]*?\}/g)];
  const last = matches[matches.length - 1];
  if (!last?.[0]) return null;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(last[0]) as Record<string, unknown>;
  } catch {
    return null;
  }

  const read = (key: string): number | null => {
    const raw = parsed[key];
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };

  const inputI = read('input_i');
  const inputTp = read('input_tp');
  const inputLra = read('input_lra');
  const inputThresh = read('input_thresh');
  const targetOffset = read('target_offset');
  if (
    inputI === null ||
    inputTp === null ||
    inputLra === null ||
    inputThresh === null ||
    targetOffset === null
  ) {
    return null;
  }

  return { inputI, inputTp, inputLra, inputThresh, targetOffset };
}

/**
 * Is this measurement usable for a linear second pass?
 *
 * Digital silence measures -inf, which loudnorm reports as a number far below
 * anything real. Feeding that back produces an enormous gain and a wall of
 * amplified nothing — which is a live risk here, because a participant's track
 * is deliberately silent wherever they were not recording, and a --sample
 * window can land entirely inside such a gap.
 */
export function measurementIsUsable(measured: LoudnormMeasurement): boolean {
  return (
    Number.isFinite(measured.inputI) &&
    measured.inputI > -70 &&
    Number.isFinite(measured.inputTp) &&
    measured.inputTp > -99
  );
}

/**
 * Gating speech out of room noise, and the ceiling on how far a track may be
 * lifted.
 *
 * loudnorm on its own will happily raise anything to the target. A track of
 * nothing but room noise measures around -60 LUFS, so normalising it to -16
 * applies about +45 dB -- and a participant who barely spoke arrives in the
 * mix as a wall of amplified hiss, their microphone effectively turned into a
 * room mic for everybody else's audio.
 *
 * Two independent defences, because each covers a case the other does not:
 *
 *  - Measure on SPEECH ONLY. The gate strips everything below the threshold
 *    first, so the gain is set by how loud the person actually talks rather
 *    than by the average of their voice and the forty minutes of silence
 *    around it.
 *  - Cap the gain regardless. If the gate is fooled -- a noisy room, a fan, a
 *    television -- the cap still stands between that and the mix.
 */
export const SPEECH_GATE = {
  /** Below this, it is not speech. Standard noise-gate territory. */
  thresholdDb: -40,
  /**
   * How long it must stay quiet before the gate closes.
   *
   * Short enough to drop the gaps between sentences, long enough not to chop
   * the quiet tail off a word.
   */
  holdSeconds: 0.2,
  /** The most the enhancer may lift a track, however quiet it measures. */
  maxGainDb: 20,
  /** Below this much detected speech, say so in the report. */
  minSpeechSeconds: 10,
  /** Or below this share of their time on the call. */
  minSpeechFraction: 0.02,
} as const;

/**
 * Stages that measure how much speech there is, and keep only that.
 *
 * `silencedetect` changes nothing: it passes the audio through and logs what
 * it found, which is how the speech duration comes back. `silenceremove` then
 * does the actual cutting, so whatever follows sees speech alone.
 *
 * Only ever used in a measuring pass. The track that gets written keeps every
 * sample, including the silence -- these are editing masters, and a gate that
 * guessed wrong would have thrown away the evidence.
 */
export function speechGateStages(
  thresholdDb: number = SPEECH_GATE.thresholdDb,
  holdSeconds: number = SPEECH_GATE.holdSeconds,
): string[] {
  return [
    `silencedetect=n=${thresholdDb}dB:d=${holdSeconds}`,
    `silenceremove=start_periods=1:start_duration=0:start_threshold=${thresholdDb}dB:` +
      `stop_periods=-1:stop_duration=${holdSeconds}:stop_threshold=${thresholdDb}dB`,
  ];
}

/** Total silence ffmpeg reported, in seconds. */
export function parseSilenceSeconds(stderr: string): number {
  let total = 0;
  for (const match of stderr.matchAll(/silence_duration:\s*([0-9]+(?:\.[0-9]+)?)/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) total += value;
  }
  return total;
}

export interface SpeechReport {
  readonly speechSeconds: number;
  readonly totalSeconds: number;
  /** Share of the track that was speech, 0..1. */
  readonly fraction: number;
  /** Worth mentioning in the report. */
  readonly little: boolean;
}

export function speechReport(stderr: string, totalSeconds: number): SpeechReport {
  const silence = parseSilenceSeconds(stderr);
  // Clamped: rounding in ffmpeg's own numbers can put the sum a hair over the
  // duration, and a negative speech time would read as nonsense.
  const speechSeconds = Math.max(0, Math.min(totalSeconds, totalSeconds - silence));
  const fraction = totalSeconds > 0 ? speechSeconds / totalSeconds : 0;
  return {
    speechSeconds,
    totalSeconds,
    fraction,
    little:
      speechSeconds < SPEECH_GATE.minSpeechSeconds ||
      fraction < SPEECH_GATE.minSpeechFraction,
  };
}

export type GainVerdict = 'normal' | 'capped' | 'no-speech';

export interface GainDecision {
  readonly verdict: GainVerdict;
  /** What loudnorm will actually apply, in dB. */
  readonly gainDb: number;
  /** What it would have applied, uncapped. */
  readonly wantedDb: number;
  /**
   * The measurement to hand the second pass, already adjusted for the cap.
   * Null means: do not normalise this track at all.
   */
  readonly measured: LoudnormMeasurement | null;
  /** Loudness of the speech alone, or null if none was found. */
  readonly speechLufs: number | null;
}

/**
 * Decide how far to lift a track, from a measurement of its speech alone.
 *
 * The cap cannot be applied through loudnorm. The obvious trick -- hand it a
 * measured_I of (target - cap) so its linear gain comes out as the cap -- does
 * not work: loudnorm analyses the audio itself, notices the declared
 * measurement does not match what it is hearing, and quietly falls back to
 * dynamic normalisation, which takes the track to the target anyway. Measured
 * on a -58 LUFS tone that is supposed to be capped at +20 dB, it arrived at
 * -16.05. So a capped track is lifted by an explicit `volume` instead, with a
 * limiter behind it, and loudnorm is left out of that path entirely.
 */
export function decideGain(
  target: LoudnessTarget,
  speech: LoudnormMeasurement | null,
  maxGainDb: number = SPEECH_GATE.maxGainDb,
): GainDecision {
  // No speech survived the gate: this is a track of room noise. Leaving it
  // where it was recorded is the only safe answer -- normalising it is how a
  // silent participant ends up louder than the people who spoke.
  if (!speech || !measurementIsUsable(speech)) {
    return { verdict: 'no-speech', gainDb: 0, wantedDb: 0, measured: null, speechLufs: null };
  }

  const wantedDb = target.i - speech.inputI;
  if (wantedDb <= maxGainDb) {
    return { verdict: 'normal', gainDb: wantedDb, wantedDb, measured: speech, speechLufs: speech.inputI };
  }

  // measured stays null: the caller applies gainDb directly rather than
  // handing this to loudnorm, for the reason above.
  return {
    verdict: 'capped',
    gainDb: maxGainDb,
    wantedDb,
    measured: null,
    speechLufs: speech.inputI,
  };
}

/**
 * Lift a track by a known amount, with a limiter instead of loudnorm.
 *
 * Used for a capped track. `level=false` matters more than it looks: alimiter
 * auto-levels by default, which would quietly make up the gain the cap just
 * took away and leave the whole thing pointless.
 */
export function fixedGainStages(
  gainDb: number,
  target: LoudnessTarget = DEFAULT_LOUDNESS,
  sampleRate = 48_000,
): string[] {
  return [
    `volume=${gainDb.toFixed(2)}dB`,
    `alimiter=limit=${dbToLinear(target.tp).toFixed(6)}:level=false`,
    `aresample=${sampleRate}`,
  ];
}
