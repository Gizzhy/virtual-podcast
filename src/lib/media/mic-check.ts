/**
 * The green room microphone check, and the in-session clipping watch.
 *
 * Two lessons are built into this file.
 *
 * The first: a warning nobody is asked to trigger is a warning nobody sees.
 * The meter worked perfectly and somebody still recorded three minutes before
 * anyone looked at their level, because nothing ever asked them to speak.
 *
 * The second: one reading is not evidence. A session was flagged as clipped
 * on a single browser measurement of +13.8 dBFS when the recording peaked at
 * -5.46 dBFS and contained no saturated samples at all. A lone frame that
 * disagrees with every other frame is a glitch, and treating it as the truth
 * sends people to change settings that were never wrong.
 */
import { MIC_LEVELS, type MicAssessment, type MicVerdict } from './microphone';

export const MIC_CHECK = {
  /** Speech needed before the check passes on its own. */
  requiredSpeechMs: 3_000,
  /**
   * Clipping events in a session before the recording warning appears.
   *
   * More than one, because a single knock or cough is not a level problem and
   * a warning that fires for one is a warning people learn to dismiss.
   */
  clipEventsForWarning: 3,
} as const;

/**
 * A peak worth believing: the second-highest frame, not the highest.
 *
 * Discarding the single loudest reading costs nothing real -- at 60 frames a
 * second even a short check has hundreds of them, and a genuine peak recurs --
 * and it is exactly what turns one frame of nonsense back into a number that
 * matches the recording.
 */
export function robustPeakDb(highest: number, secondHighest: number): number {
  return Number.isFinite(secondHighest) ? secondHighest : highest;
}

export type MicCheckStage = 'waiting' | 'listening' | 'done';

export interface MicCheckResult {
  readonly stage: MicCheckStage;
  /** 0..1 toward the speech needed. */
  readonly progress: number;
  /** Join is held back only while this is true, and never after a skip. */
  readonly holdsJoin: boolean;
  /** What the button should say. */
  readonly joinLabel: string;
  /** The ask, while there is still one. */
  readonly prompt: string | null;
  /** A problem worth showing, with what to do about it. */
  readonly warning: { readonly text: string; readonly remedy: string } | null;
}

/**
 * Where the check has got to.
 *
 * It holds the Join button only until it has heard enough to say something
 * useful. After that a bad verdict warns and offers to continue anyway: one
 * cough should never lock somebody out of their own session, and a person who
 * knows their setup should not have to argue with a meter.
 */
export function evaluateMicCheck(
  assessment: MicAssessment,
  speechMs: number,
  skipped: boolean,
): MicCheckResult {
  const progress = Math.max(0, Math.min(1, speechMs / MIC_CHECK.requiredSpeechMs));
  const heardEnough = speechMs >= MIC_CHECK.requiredSpeechMs;
  const problem = problemFor(assessment);

  if (skipped) {
    return {
      stage: 'done',
      progress,
      holdsJoin: false,
      joinLabel: problem ? 'Enter the studio anyway' : 'Enter the studio',
      prompt: null,
      warning: problem,
    };
  }

  if (!heardEnough) {
    return {
      stage: speechMs > 0 ? 'listening' : 'waiting',
      progress,
      holdsJoin: true,
      joinLabel: 'Enter the studio',
      prompt:
        speechMs > 0
          ? 'Keep going — checking your level…'
          : 'Say a sentence to test your mic.',
      // Clipping is worth saying immediately: it is the one fault that
      // cannot be repaired, and waiting three seconds to mention it only
      // means three more seconds of it.
      warning: problem && assessment.verdict === 'clipping' ? problem : null,
    };
  }

  return {
    stage: 'done',
    progress: 1,
    holdsJoin: false,
    joinLabel: problem ? 'Enter the studio anyway' : 'Enter the studio',
    prompt: null,
    warning: problem,
  };
}

function problemFor(assessment: MicAssessment): { text: string; remedy: string } | null {
  if (!assessment.remedy) return null;
  const worrying: readonly MicVerdict[] = ['clipping', 'quiet', 'hot'];
  if (!worrying.includes(assessment.verdict)) return null;
  return { text: assessment.text, remedy: assessment.remedy };
}

/**
 * Whether to interrupt somebody mid-recording about their level.
 *
 * Only clipping qualifies. Being a little quiet is repairable afterwards and
 * is not worth a message on screen while they are presenting; clipping is
 * not repairable, and the sooner they know the less of it there is.
 */
export function shouldWarnWhileRecording(clipEvents: number, recording: boolean): boolean {
  return recording && clipEvents >= MIC_CHECK.clipEventsForWarning;
}

export function recordingClipWarning(clipEvents: number): { text: string; remedy: string } {
  return {
    text: `Your mic is clipping (${clipEvents} times so far).`,
    remedy:
      `Turn the input volume down in your system sound settings, or move back from the ` +
      `microphone. Anything already clipped cannot be repaired, but the rest of the ` +
      `recording can still be clean.`,
  };
}

/** Everything the meter needs to know about peaks, kept honest. */
export interface PeakTracker {
  readonly highest: number;
  readonly secondHighest: number;
}

export const EMPTY_PEAKS: PeakTracker = {
  highest: Number.NEGATIVE_INFINITY,
  secondHighest: Number.NEGATIVE_INFINITY,
};

/** Keep the top two frame peaks, so the top one can be discarded. */
export function observePeak(peaks: PeakTracker, db: number): PeakTracker {
  if (db > peaks.highest) return { highest: db, secondHighest: peaks.highest };
  if (db > peaks.secondHighest) return { highest: peaks.highest, secondHighest: db };
  return peaks;
}

export { MIC_LEVELS };
