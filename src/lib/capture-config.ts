/**
 * THE single source of truth for capture, encoding and upload settings.
 *
 * Nothing in this app may hardcode a resolution, frame rate, bitrate or mime
 * type. If you need a number that describes "how we capture or encode", it
 * belongs here.
 *
 * Design notes that matter:
 *
 * - Audio processing (echoCancellation / noiseSuppression / autoGainControl)
 *   is OFF. We publish the *same* MediaStreamTrack to LiveKit that we record
 *   locally, so there is no way to have browser AEC for the live call and a
 *   clean track for the recording. We chose the clean recording, which makes
 *   headphones a hard requirement (enforced in the green room).
 *
 * - Video capture is "up to 1080p30", not "1080p30". Testing found both a Mac
 *   and a Windows webcam settling at 1280x720, which is simply what those
 *   cameras do. `exact` constraints would have made getUserMedia reject
 *   outright instead, so we ask with `ideal`, record whatever the camera
 *   actually hands us, and report it plainly. The capture report is the
 *   authority for what was recorded — never this file's targets.
 *
 * - Video bitrate follows the real resolution. Spending 8 Mbps on 720p wastes
 *   upload bandwidth and disk for no visible gain, and the upload budget is
 *   the scarcest resource in this whole design.
 *
 * - Frame rate is requested, never required. A webcam in dim light drops to
 *   15-24 fps because its exposure time grows; constraining it would fail the
 *   capture rather than fix the light. We measure it continuously instead and
 *   tell the person, and the render step converts whatever we got to constant
 *   30 fps.
 *
 * - LiveKit publishes a bitrate-capped 360p simulcast ladder, never the
 *   capture resolution. The full-quality stream exists only to feed
 *   MediaRecorder.
 */

export interface VideoCaptureSpec {
  /** Ceiling, not a requirement: we take whatever the camera gives up to this. */
  readonly maxWidth: number;
  readonly maxHeight: number;
  /** Requested frame rate. Also the ceiling, so we never exceed 30. */
  readonly frameRate: number;
}

/** Video bitrate by capture height, highest tier first. */
export interface BitrateTier {
  readonly minHeight: number;
  readonly bitsPerSecond: number;
}

export interface AudioCaptureSpec {
  readonly sampleRate: number;
  readonly channelCount: number;
  readonly echoCancellation: boolean;
  readonly noiseSuppression: boolean;
  readonly autoGainControl: boolean;
}

export interface RecorderSpec {
  /**
   * Video bitrate tiers, matched against the actual capture height. The
   * recorder reads the capture report, not the target, so a 720p camera gets
   * a 720p bitrate.
   */
  readonly videoBitrateTiers: readonly BitrateTier[];
  /** Audio bitrate for a mono track. */
  readonly audioBitsPerSecond: number;
  /**
   * Audio bitrate when the device insists on stereo, so per-channel quality
   * does not halve. Windows webcams commonly ignore a mono request.
   */
  readonly audioBitsPerSecondStereo: number;
  /** MediaRecorder timeslice: how often we get a chunk. */
  readonly timesliceMs: number;
  /**
   * Candidate mime types in preference order.
   *
   * Matroska/avc1 first: Chrome encodes H.264 in hardware on every Mac and on
   * most Windows laptops, so recording 1080p30 while LiveKit *also* encodes a
   * 720p ladder stays well inside the CPU budget. VP8 is the software fallback
   * (cheap-ish). VP9 is last: it is software-only in MediaRecorder and drops
   * frames at 1080p30 under concurrent load.
   */
  readonly mimeCandidates: readonly string[];
}

export interface LiveKitPublishSpec {
  /** Height of the top simulcast layer we publish. Never the capture height. */
  readonly maxPublishHeight: number;
  /** Cap for the top simulcast layer, bits/s. */
  readonly maxBitrate: number;
  /** Frame rate for the published ladder. */
  readonly maxFramerate: number;
}

export interface UploadSpec {
  /**
   * Bytes per multipart part. EXACT, not a minimum.
   *
   * S3 only requires every part except the last to be at least 5 MiB. R2 also
   * requires every part except the last to be exactly the same size, and only
   * says so at CompleteMultipartUpload:
   *
   *     InvalidPart: All non-trailing parts must have the same length.
   *
   * So the recording is cut into fixed 8 MiB parts by byte offset, splitting
   * chunks where needed, and only the final part may be short. 8 MiB rather
   * than the 5 MiB floor halves the request count, and therefore the Class A
   * operations we are billed for.
   */
  readonly partBytes: number;
  readonly maxPartRetries: number;
  readonly retryBaseDelayMs: number;
  readonly retryMaxDelayMs: number;
}

export interface SyncSpec {
  /** Round trips against /api/time; we take the median offset. */
  readonly clockProbeCount: number;
  readonly clockProbeTimeoutMs: number;
  /** Countdown shown before recording starts, in seconds. */
  readonly countdownSeconds: number;
  /** Sync beep. */
  readonly beepFrequencyHz: number;
  readonly beepDurationMs: number;
}

export interface CaptureConfig {
  readonly video: VideoCaptureSpec;
  readonly audio: AudioCaptureSpec;
  readonly recorder: RecorderSpec;
  readonly livekit: LiveKitPublishSpec;
  readonly upload: UploadSpec;
  readonly sync: SyncSpec;
}

export const CAPTURE: CaptureConfig = {
  video: {
    maxWidth: 1920,
    maxHeight: 1080,
    frameRate: 30,
  },
  audio: {
    sampleRate: 48_000,
    channelCount: 1,
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  },
  recorder: {
    videoBitrateTiers: [
      { minHeight: 1080, bitsPerSecond: 8_000_000 },
      { minHeight: 720, bitsPerSecond: 5_000_000 },
      { minHeight: 480, bitsPerSecond: 2_500_000 },
      { minHeight: 0, bitsPerSecond: 1_200_000 },
    ],
    audioBitsPerSecond: 128_000,
    audioBitsPerSecondStereo: 160_000,
    timesliceMs: 2_000,
    mimeCandidates: [
      'video/x-matroska;codecs=avc1,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9,opus',
    ],
  },
  livekit: {
    maxPublishHeight: 720,
    maxBitrate: 1_500_000,
    maxFramerate: 30,
  },
  upload: {
    partBytes: 8 * 1024 * 1024,
    maxPartRetries: 6,
    retryBaseDelayMs: 500,
    retryMaxDelayMs: 30_000,
  },
  sync: {
    clockProbeCount: 11,
    clockProbeTimeoutMs: 3_000,
    countdownSeconds: 3,
    beepFrequencyHz: 1_000,
    beepDurationMs: 150,
  },
} as const;

/** Constraints for the one and only getUserMedia call. */
export function buildMediaConstraints(
  videoDeviceId?: string,
  audioDeviceId?: string,
): MediaStreamConstraints {
  const { video, audio } = CAPTURE;
  return {
    video: {
      ...(videoDeviceId ? { deviceId: { exact: videoDeviceId } } : {}),
      width: { ideal: video.maxWidth, max: video.maxWidth },
      height: { ideal: video.maxHeight, max: video.maxHeight },
      frameRate: { ideal: video.frameRate, max: video.frameRate },
      resizeMode: 'none',
    } as MediaTrackConstraints,
    audio: {
      ...(audioDeviceId ? { deviceId: { exact: audioDeviceId } } : {}),
      sampleRate: { ideal: audio.sampleRate },
      channelCount: { ideal: audio.channelCount },
      echoCancellation: audio.echoCancellation,
      noiseSuppression: audio.noiseSuppression,
      autoGainControl: audio.autoGainControl,
    } as MediaTrackConstraints,
  };
}

/**
 * Below these, we tell the person something is wrong rather than quietly
 * recording it.
 *
 * 720p is the floor because it is what every camera we have tested manages and
 * what the grid render assumes. 25 fps is the floor because below it a webcam
 * is lengthening its exposure to cope with dim light, which also means motion
 * blur — and that is fixable by the person, with more light.
 */
export const QUALITY_FLOOR = {
  minHeight: 720,
  minFrameRate: 25,
} as const;

/**
 * Video bitrate for a given capture height.
 *
 * Tiers rather than a bits-per-pixel formula: a formula would hand a 15 fps
 * camera a lower bitrate exactly when each frame needs more bits, and the
 * tiers are easier to reason about when someone asks why a file is the size
 * it is.
 */
export function videoBitrateForHeight(height: number): number {
  for (const tier of CAPTURE.recorder.videoBitrateTiers) {
    if (height >= tier.minHeight) return tier.bitsPerSecond;
  }
  // The last tier has minHeight 0, so this is unreachable in practice.
  return CAPTURE.recorder.videoBitrateTiers[CAPTURE.recorder.videoBitrateTiers.length - 1]
    ?.bitsPerSecond ?? 1_200_000;
}

export function audioBitrateForChannels(channelCount: number | null): number {
  return (channelCount ?? 1) > 1
    ? CAPTURE.recorder.audioBitsPerSecondStereo
    : CAPTURE.recorder.audioBitsPerSecond;
}
