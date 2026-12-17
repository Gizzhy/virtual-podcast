/**
 * Finding clipping in a recorded track.
 *
 * Added after a track was flagged as clipped on the strength of a browser
 * measurement of +13.8 dBFS, and the recording turned out to peak at
 * -5.46 dBFS with not one saturated sample in three minutes. The flag sent
 * somebody to change their system audio settings to fix a problem that was
 * not there.
 *
 * So the render no longer takes the browser's word for it. It reads the
 * recorded audio -- the thing that actually has to be edited -- and reports
 * what is in it. A measurement taken from a live stream through an
 * AnalyserNode is a report about a moment; the file is evidence.
 */

/**
 * Where a sample counts as saturated.
 *
 * A real recording can touch -0.1 dBFS without having lost anything, which is
 * why a lone sample at the ceiling is not an event: clipping flattens the top
 * of a waveform, so it shows up as consecutive samples pinned there.
 */
export const CLIP_CEILING_DB = -0.1;

/** Fewer consecutive samples than this at the ceiling is a loud peak. */
export const MIN_CLIP_RUN = 3;

/**
 * Clean audio needed between two runs before they are separate events.
 *
 * 50 ms, because a voice that is clipping is clipping on most of a syllable,
 * and counting every half-cycle of a saturated wave as its own event would
 * report a thousand of them for one loud word.
 */
export const CLIP_EVENT_GAP_MS = 50;

export interface ClipEvent {
  readonly startSample: number;
  readonly endSample: number;
  /** Saturated samples inside it; less than its span if it is several runs. */
  readonly samples: number;
}

export interface ClipSummary {
  readonly totalSamples: number;
  readonly sampleRate: number;
  readonly clippedSamples: number;
  readonly events: readonly ClipEvent[];
  readonly longestEventMs: number;
  /** Loudest sample seen, in dBFS; -Infinity for digital silence. */
  readonly peakDb: number;
  readonly verdict: ClipVerdict;
}

/**
 * How bad it is, which decides what the report tells somebody to do.
 *
 * The distinction matters: a knock on the desk is not a reason to change your
 * input gain, and sustained clipping is not something to shrug off.
 */
export type ClipVerdict = 'none' | 'isolated' | 'occasional' | 'sustained';

/** Collects clipping runs from a stream of samples without holding the audio. */
export class ClipTracker {
  private readonly gapSamples: number;
  private readonly found: ClipEvent[] = [];
  private openStart = -1;
  private openEnd = -1;
  private openCount = 0;
  private runStart = -1;
  private runLength = 0;
  private index = 0;
  private peak = 0;

  constructor(private readonly sampleRate: number) {
    this.gapSamples = Math.round((sampleRate * CLIP_EVENT_GAP_MS) / 1000);
  }

  /** Feed one sample, normalised to -1..1. */
  add(value: number): void {
    const magnitude = Math.abs(value);
    if (magnitude > this.peak) this.peak = magnitude;

    if (magnitude >= CEILING) {
      if (this.runLength === 0) this.runStart = this.index;
      this.runLength += 1;
    } else if (this.runLength > 0) {
      this.closeRun();
    }
    this.index += 1;
  }

  private closeRun(): void {
    // A lone sample at the ceiling is a loud peak, not lost audio.
    if (this.runLength >= MIN_CLIP_RUN) {
      const end = this.runStart + this.runLength - 1;
      if (this.openStart >= 0 && this.runStart - this.openEnd <= this.gapSamples) {
        this.openEnd = end;
        this.openCount += this.runLength;
      } else {
        this.flush();
        this.openStart = this.runStart;
        this.openEnd = end;
        this.openCount = this.runLength;
      }
    }
    this.runLength = 0;
  }

  private flush(): void {
    if (this.openStart < 0) return;
    this.found.push({
      startSample: this.openStart,
      endSample: this.openEnd,
      samples: this.openCount,
    });
    this.openStart = -1;
  }

  summary(): ClipSummary {
    if (this.runLength > 0) this.closeRun();
    this.flush();
    this.runLength = 0;

    const clippedSamples = this.found.reduce((total, event) => total + event.samples, 0);
    const longest = this.found.reduce(
      (most, event) => Math.max(most, event.endSample - event.startSample + 1),
      0,
    );
    return {
      totalSamples: this.index,
      sampleRate: this.sampleRate,
      clippedSamples,
      events: this.found,
      longestEventMs: (longest / this.sampleRate) * 1000,
      peakDb: this.peak > 0 ? 20 * Math.log10(this.peak) : Number.NEGATIVE_INFINITY,
      verdict: classifyClipping(this.found, longest / this.sampleRate),
    };
  }
}

const CEILING = Math.pow(10, CLIP_CEILING_DB / 20);

/**
 * Turn a list of events into advice.
 *
 * One short event is a cough or a knock and nobody should touch their input
 * gain for it. Many events, or one long one, means the level is wrong.
 */
export function classifyClipping(
  events: readonly ClipEvent[],
  longestSeconds: number,
): ClipVerdict {
  if (events.length === 0) return 'none';
  if (longestSeconds >= 0.05 || events.length >= 20) return 'sustained';
  if (events.length >= 4) return 'occasional';
  return 'isolated';
}

/** Where an event sits, in seconds. */
export function eventSeconds(event: ClipEvent, sampleRate: number): {
  readonly atSeconds: number;
  readonly durationMs: number;
} {
  return {
    atSeconds: event.startSample / sampleRate,
    durationMs: ((event.endSample - event.startSample + 1) / sampleRate) * 1000,
  };
}
