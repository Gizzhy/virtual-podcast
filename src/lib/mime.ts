import { CAPTURE } from './capture-config';

export interface SelectedMime {
  /** Full mime string handed to MediaRecorder. */
  readonly mimeType: string;
  /** Container, derived from the mime string. */
  readonly container: 'matroska' | 'webm' | 'mp4' | 'unknown';
  /** File extension to use for the object key and local downloads. */
  readonly extension: 'mkv' | 'webm' | 'mp4' | 'bin';
  /** Codec substring as reported, for the per-track log. */
  readonly codecs: string;
  /** Index into CAPTURE.recorder.mimeCandidates, 0 means first choice. */
  readonly candidateIndex: number;
}

function describe(mimeType: string, candidateIndex: number): SelectedMime {
  const codecs = /codecs=([^;]+)/.exec(mimeType)?.[1] ?? 'unknown';
  if (mimeType.startsWith('video/x-matroska')) {
    return { mimeType, container: 'matroska', extension: 'mkv', codecs, candidateIndex };
  }
  if (mimeType.startsWith('video/webm')) {
    return { mimeType, container: 'webm', extension: 'webm', codecs, candidateIndex };
  }
  if (mimeType.startsWith('video/mp4')) {
    return { mimeType, container: 'mp4', extension: 'mp4', codecs, candidateIndex };
  }
  return { mimeType, container: 'unknown', extension: 'bin', codecs, candidateIndex };
}

/**
 * Pick the first mime type from the locked candidate list that this browser can
 * actually record. Returns null when none are supported, which the capability
 * gate turns into a hard block.
 */
export function selectRecordingMime(): SelectedMime | null {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = CAPTURE.recorder.mimeCandidates;
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (candidate && MediaRecorder.isTypeSupported(candidate)) {
      return describe(candidate, i);
    }
  }
  return null;
}

/** Every candidate with its support flag — shown in the green room diagnostics. */
export function mimeSupportMatrix(): ReadonlyArray<{ mimeType: string; supported: boolean }> {
  const supported = typeof MediaRecorder !== 'undefined';
  return CAPTURE.recorder.mimeCandidates.map((mimeType) => ({
    mimeType,
    supported: supported && MediaRecorder.isTypeSupported(mimeType),
  }));
}
