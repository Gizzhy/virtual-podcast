import { CAPTURE } from '@/lib/capture-config';

/**
 * The countdown beep.
 *
 * Worth being honest about what this is and is not. The original intention was
 * a backup sync marker: a sound every microphone hears, giving an audible
 * reference to line tracks up against. Headphones being a hard requirement
 * makes that impossible — nobody's microphone hears anyone's beep, including
 * their own. So the beep is not a marker in the audio.
 *
 * What it still earns its place for:
 *
 * - It tells everyone, unmistakably and at the same instant, that recording
 *   has started. "Are we rolling?" is the single most common way to waste the
 *   first minute of a session.
 * - It is scheduled on the audio clock rather than a timer, so the instant it
 *   sounds is known precisely and is recorded against the segment. If two
 *   tracks ever need checking against each other, their beep instants are a
 *   reference point that does not depend on trusting `setTimeout`.
 *
 * Scheduled through AudioContext.currentTime, not setTimeout, because a timer
 * fires when the main thread next gets round to it — tens of milliseconds late
 * under load, and recording start is exactly when the thread is busiest. The
 * audio clock is driven by the audio hardware and does not care what the main
 * thread is doing.
 */

let sharedContext: AudioContext | null = null;

/**
 * The shared AudioContext, created on demand.
 *
 * One per page: browsers cap how many can exist, and a context created inside
 * a user gesture starts unsuspended, which is why this is first called from
 * the green room rather than at T0.
 */
export function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Constructor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Constructor) return null;
  sharedContext ??= new Constructor();
  return sharedContext;
}

/**
 * Nudge the audio context into a running state.
 *
 * Chrome suspends a context created outside a user gesture, and a suspended
 * context schedules nothing at all. Call this from a click — entering the
 * studio — so the beep at T0 is not silently dropped.
 */
export async function unlockAudio(): Promise<void> {
  const context = audioContext();
  if (!context) return;
  if (context.state === 'suspended') {
    await context.resume().catch(() => undefined);
  }
}

export interface BeepResult {
  /** Local epoch ms the beep actually sounded, from the audio clock. */
  readonly atLocalEpoch: number;
  /** How far ahead of the request it was scheduled, in ms. */
  readonly scheduledAheadMs: number;
}

/**
 * Play a short tone, optionally at a precise moment in the future.
 *
 * `atLocalEpoch` is a wall-clock instant. It is converted to the audio clock
 * once, at scheduling time, so drift between the two clocks cannot accumulate.
 * A moment already past plays immediately rather than being skipped.
 */
export function playBeep(atLocalEpoch?: number): BeepResult | null {
  const context = audioContext();
  if (!context) return null;

  const { beepFrequencyHz, beepDurationMs } = CAPTURE.sync;
  const now = Date.now();
  const aheadMs = atLocalEpoch === undefined ? 0 : Math.max(0, atLocalEpoch - now);
  const startAt = context.currentTime + aheadMs / 1000;
  const durationSeconds = beepDurationMs / 1000;

  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(beepFrequencyHz, startAt);

  // A raw gate on a sine wave clicks at both ends, and a click is both
  // unpleasant in headphones and wider in bandwidth than the tone itself.
  // A few milliseconds of ramp removes it.
  const peak = 0.2;
  const rampSeconds = 0.005;
  gain.gain.setValueAtTime(0, startAt);
  gain.gain.linearRampToValueAtTime(peak, startAt + rampSeconds);
  gain.gain.setValueAtTime(peak, startAt + durationSeconds - rampSeconds);
  gain.gain.linearRampToValueAtTime(0, startAt + durationSeconds);

  oscillator.connect(gain).connect(context.destination);
  oscillator.start(startAt);
  oscillator.stop(startAt + durationSeconds + rampSeconds);

  return { atLocalEpoch: now + aheadMs, scheduledAheadMs: Math.round(aheadMs) };
}

/** A quieter, higher tick for each second of the countdown before T0. */
export function playTick(atLocalEpoch?: number): void {
  const context = audioContext();
  if (!context) return;

  const now = Date.now();
  const aheadMs = atLocalEpoch === undefined ? 0 : Math.max(0, atLocalEpoch - now);
  const startAt = context.currentTime + aheadMs / 1000;
  const durationSeconds = 0.06;

  const oscillator = context.createOscillator();
  const gain = context.createGain();
  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(CAPTURE.sync.beepFrequencyHz / 2, startAt);

  gain.gain.setValueAtTime(0, startAt);
  gain.gain.linearRampToValueAtTime(0.08, startAt + 0.004);
  gain.gain.linearRampToValueAtTime(0, startAt + durationSeconds);

  oscillator.connect(gain).connect(context.destination);
  oscillator.start(startAt);
  oscillator.stop(startAt + durationSeconds + 0.01);
}
