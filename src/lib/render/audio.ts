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
