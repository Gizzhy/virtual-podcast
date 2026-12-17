/**
 * Judging a microphone before it is too late to do anything about it.
 *
 * Two problems this exists for, both of which only became obvious after a real
 * session was recorded and rendered:
 *
 * - Tracks came back at around -50 LUFS. Nothing in the app said so at the
 *   time, and by the time anyone noticed, the only fix left was 35 dB of gain
 *   in post, which amplifies the room along with the voice.
 *
 * - A Bluetooth headset microphone sounds acceptable on the call and records
 *   terribly. Choosing one is easy to do by accident, because the headphones
 *   are mandatory here and the OS offers their microphone in the same breath.
 *
 * Pure, so the thresholds can be tested rather than eyeballed on a meter.
 */

/** Everything in dBFS, where 0 is the loudest a sample can be. */
export const MIC_LEVELS = {
  /** Below this we assume silence rather than a quiet microphone. */
  signalFloorDb: -50,
  /** Speech peaking below this is a problem worth interrupting someone for. */
  quietPeakDb: -30,
  /** The band speech peaks should reach. */
  targetPeakMinDb: -18,
  targetPeakMaxDb: -6,
  /**
   * At or above this, samples were lost on the way in.
   *
   * Just under 0 rather than 0 itself: a sample that reaches full scale has
   * already been truncated, and floating-point peak arithmetic should not get
   * a vote on whether that counts.
   */
  clippingPeakDb: -0.1,
  /** How much speech to hear before judging the level at all. */
  minSpeechMs: 1_500,
} as const;

export type MicVerdict = 'waiting' | 'silent' | 'quiet' | 'low' | 'good' | 'hot' | 'clipping';

export interface MicAssessment {
  readonly verdict: MicVerdict;
  readonly text: string;
  readonly remedy?: string;
  readonly tone: 'info' | 'warn' | 'bad' | 'ok';
}

export interface MicObservation {
  /** Loudest sample seen since this microphone was opened, in dBFS. */
  readonly sessionPeakDb: number;
  /** Milliseconds of audio seen above the signal floor. */
  readonly speechMs: number;
  readonly clipping: boolean;
}

/**
 * What to tell someone about their input level.
 *
 * Deliberately judged on the all-time peak rather than a rolling one. A
 * rolling peak dips during every pause, so a meter driven by it would flicker
 * between "fine" and "too quiet" while somebody is simply breathing. If the
 * loudest thing a microphone has produced in a whole green-room session is
 * -35 dBFS, that is a quiet microphone, and no amount of waiting will change
 * it.
 *
 * It also refuses to judge until it has heard enough. Warning "your mic is
 * very quiet" two hundred milliseconds into someone's first word would be
 * wrong most of the time, and a warning that is usually wrong gets ignored
 * when it is right.
 */
export function assessMicLevel(observation: MicObservation): MicAssessment {
  const { sessionPeakDb, speechMs, clipping } = observation;
  const { signalFloorDb, quietPeakDb, targetPeakMinDb, targetPeakMaxDb, minSpeechMs } = MIC_LEVELS;

  // Either signal is enough. The flag is set by a single frame that happened
  // to contain a full-scale sample, which depends on an animation frame
  // landing on it; the session peak is a running maximum and cannot be
  // missed once it has been seen. A real session stored +13.8 dBFS and would
  // have read merely "Hot" if the flag had not also latched.
  if (clipping || sessionPeakDb >= MIC_LEVELS.clippingPeakDb) {
    return {
      verdict: 'clipping',
      tone: 'bad',
      text: 'Clipping. This cannot be undone afterwards.',
      remedy: 'Turn your input gain down at the interface, or move back from the microphone.',
    };
  }

  if (sessionPeakDb < signalFloorDb) {
    return {
      verdict: 'silent',
      tone: 'info',
      text: 'Say something — no input detected yet.',
    };
  }

  if (speechMs < minSpeechMs) {
    return { verdict: 'waiting', tone: 'info', text: 'Keep talking, measuring your level…' };
  }

  if (sessionPeakDb < quietPeakDb) {
    return {
      verdict: 'quiet',
      tone: 'bad',
      text: 'Your mic is very quiet.',
      remedy:
        'Raise the input volume in your system sound settings, or move closer to the microphone. ' +
        'Recording this quietly means the whole room has to be amplified later along with your voice.',
    };
  }

  if (sessionPeakDb < targetPeakMinDb) {
    return {
      verdict: 'low',
      tone: 'warn',
      text: 'A little quiet, but usable.',
      remedy: 'Nudge your input volume up a few notches if you can.',
    };
  }

  if (sessionPeakDb > targetPeakMaxDb) {
    return {
      verdict: 'hot',
      tone: 'warn',
      text: 'Hot. You are close to clipping.',
      remedy: 'Bring your input gain down a little.',
    };
  }

  return { verdict: 'good', tone: 'ok', text: 'Good level.' };
}

/**
 * Where a dBFS value sits on a 0..1 meter.
 *
 * The meter is floored at -60 rather than scaled from zero amplitude, because
 * a linear amplitude meter spends almost all of its travel in the top few dB
 * and tells you nothing about the range speech actually occupies.
 */
export function dbToMeter(db: number, floorDb = -60): number {
  if (!Number.isFinite(db)) return 0;
  return Math.min(1, Math.max(0, (db - floorDb) / -floorDb));
}

export interface HeadsetVerdict {
  /** Why we think so, for the message. */
  readonly reason: 'label' | 'sample-rate' | 'both';
  readonly detail: string;
}

/**
 * Names that mean "this is a Bluetooth headset microphone".
 *
 * Matching device labels is a heuristic and it is the only signal the browser
 * gives before a stream is open. False positives cost a dismissible warning;
 * a false negative costs the recording.
 */
const HEADSET_PATTERNS: readonly RegExp[] = [
  /airpods/i,
  /hands[\s-]?free/i,
  /\bhfp\b/i,
  /headset/i,
  /bluetooth/i,
  /\bbeats\b/i,
  /galaxy buds/i,
  /\bjabra\b/i,
  /\bwh-?1000/i,
  /\bwf-?1000/i,
  /\bbose\b.*\b(qc|quietcomfort)\b/i,
];

/**
 * The sample rate a headset falls back to once it has to carry a microphone.
 *
 * Bluetooth cannot do high-quality playback and a microphone at the same time:
 * asking for the microphone switches the whole device into a call profile,
 * which is narrowband. 24 kHz is comfortably above the usual 8 or 16 kHz and
 * still far below the 48 kHz a real microphone reports.
 */
const HEADSET_SAMPLE_RATE_CEILING = 24_000;

export function looksLikeHeadsetMic(
  label: string | null | undefined,
  sampleRate: number | null | undefined,
): HeadsetVerdict | null {
  const name = (label ?? '').trim();
  const byLabel = name.length > 0 && HEADSET_PATTERNS.some((pattern) => pattern.test(name));
  const bySampleRate =
    typeof sampleRate === 'number' && sampleRate > 0 && sampleRate <= HEADSET_SAMPLE_RATE_CEILING;

  if (byLabel && bySampleRate) {
    return {
      reason: 'both',
      detail: `"${name}" is running at ${sampleRate} Hz`,
    };
  }
  if (byLabel) return { reason: 'label', detail: `"${name}" looks like a headset microphone` };
  if (bySampleRate) {
    return {
      reason: 'sample-rate',
      detail: `this microphone is running at ${sampleRate} Hz, which is call quality`,
    };
  }
  return null;
}

/** The warning itself, kept here so the wording is tested rather than typed twice. */
export function headsetWarning(verdict: HeadsetVerdict): { text: string; remedy: string } {
  return {
    text: `Your microphone appears to be a Bluetooth headset — ${verdict.detail}.`,
    remedy:
      'Bluetooth cannot carry good playback and a microphone at once, so choosing one drops ' +
      'everything to call quality and it cannot be fixed afterwards. Keep wearing the headphones, ' +
      'but pick your built-in or USB microphone in the list above.',
  };
}
