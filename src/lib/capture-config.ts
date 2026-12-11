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
 * - We ask for 1080p30 with `ideal`, not `exact`. `exact` makes getUserMedia
 *   reject outright on webcams that cannot hit it, which is a worse experience
 *   than capturing 720p and telling the user. The green room reads back
 *   track.getSettings() and warns when we did not get what we asked for.
 *
 * - LiveKit publishes a bitrate-capped 720p simulcast ladder, never 1080p.
 *   The 1080p stream exists only to feed MediaRecorder.
 */

export interface VideoCaptureSpec {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
}

export interface AudioCaptureSpec {
  readonly sampleRate: number;
  readonly channelCount: number;
  readonly echoCancellation: boolean;
  readonly noiseSuppression: boolean;
  readonly autoGainControl: boolean;
}

export interface RecorderSpec {
  /** Target video bitrate handed to MediaRecorder. */
  readonly videoBitsPerSecond: number;
  /** Target audio bitrate handed to MediaRecorder. */
  readonly audioBitsPerSecond: number;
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
   * Minimum bytes per S3/R2 multipart part. The hard protocol floor is 5 MiB
   * for every part except the last; we use 8 MiB to cut the request count
   * (and therefore Class A operations) roughly in half.
   */
  readonly minPartBytes: number;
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
    width: 1920,
    height: 1080,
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
    videoBitsPerSecond: 8_000_000,
    audioBitsPerSecond: 128_000,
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
    minPartBytes: 8 * 1024 * 1024,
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
      width: { ideal: video.width },
      height: { ideal: video.height },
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

/** How far below target we tolerate before warning the user. */
export const QUALITY_TOLERANCE = {
  minHeight: 720,
  minFrameRate: 24,
} as const;
