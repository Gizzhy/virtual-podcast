import {
  audioBitrateForChannels,
  buildMediaConstraints,
  CAPTURE,
  QUALITY_FLOOR,
  videoBitrateForHeight,
} from '@/lib/capture-config';
import { checkCapabilities } from '@/lib/capability';
import { selectRecordingMime } from '@/lib/mime';
import type { CaptureReport } from '@/types';
import { headsetWarning, looksLikeHeadsetMic } from './microphone';

export interface CaptureStream {
  readonly stream: MediaStream;
  readonly videoTrack: MediaStreamTrack;
  readonly audioTrack: MediaStreamTrack;
  readonly report: CaptureReport;
}

export class CaptureError extends Error {
  constructor(
    message: string,
    readonly kind: 'denied' | 'not-found' | 'in-use' | 'constraints' | 'unknown',
  ) {
    super(message);
    this.name = 'CaptureError';
  }
}

function classify(error: unknown): CaptureError {
  const name = error instanceof Error ? error.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return new CaptureError(
        'Camera and microphone access was blocked. Allow both in the address-bar permissions, then reload.',
        'denied',
      );
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return new CaptureError('No camera or microphone was found on this machine.', 'not-found');
    case 'NotReadableError':
    case 'TrackStartError':
      return new CaptureError(
        'Your camera or microphone is already in use by another app. Close Zoom, Meet, Photo Booth or OBS and try again.',
        'in-use',
      );
    case 'OverconstrainedError':
      return new CaptureError(
        'Your camera cannot satisfy the required capture settings.',
        'constraints',
      );
    default:
      return new CaptureError(
        error instanceof Error ? error.message : 'Could not open the camera or microphone.',
        'unknown',
      );
  }
}

/**
 * The one and only getUserMedia call in the app.
 *
 * The resulting tracks serve two consumers at once: MediaRecorder (full
 * quality, local) and LiveKit (bitrate-capped ladder). Everything downstream
 * must treat these tracks as immutable — see assertStableVideoSettings.
 */
export async function acquireCaptureStream(
  videoDeviceId?: string,
  audioDeviceId?: string,
): Promise<CaptureStream> {
  const capability = checkCapabilities();
  if (capability.verdict === 'blocked') {
    throw new CaptureError(capability.missing.join('; '), 'unknown');
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia(
      buildMediaConstraints(videoDeviceId, audioDeviceId),
    );
  } catch (error) {
    throw classify(error);
  }

  const videoTrack = stream.getVideoTracks()[0];
  const audioTrack = stream.getAudioTracks()[0];
  if (!videoTrack || !audioTrack) {
    stream.getTracks().forEach((track) => track.stop());
    throw new CaptureError(
      'Both a camera and a microphone are required; only one was provided.',
      'not-found',
    );
  }

  return { stream, videoTrack, audioTrack, report: buildCaptureReport(videoTrack, audioTrack) };
}

export function buildCaptureReport(
  videoTrack: MediaStreamTrack,
  audioTrack: MediaStreamTrack,
): CaptureReport {
  const video = videoTrack.getSettings();
  const audio = audioTrack.getSettings();
  const width = video.width ?? 0;
  const height = video.height ?? 0;
  const frameRate = video.frameRate ?? 0;
  const capability = checkCapabilities();

  return {
    width,
    height,
    frameRate: Math.round(frameRate * 100) / 100,
    audioSampleRate: audio.sampleRate ?? null,
    audioChannelCount: audio.channelCount ?? null,
    audioDeviceLabel: audioTrack.label || null,
    echoCancellation: audio.echoCancellation ?? null,
    noiseSuppression: audio.noiseSuppression ?? null,
    autoGainControl: audio.autoGainControl ?? null,
    recordingMimeType: selectRecordingMime()?.mimeType ?? null,
    browser: capability.brand.label,
    meetsTarget: height >= QUALITY_FLOOR.minHeight && frameRate >= QUALITY_FLOOR.minFrameRate,
  };
}

/** The bitrates this capture will actually be recorded at. */
export function recordingBitratesFor(report: CaptureReport): {
  video: number;
  audio: number;
} {
  return {
    video: videoBitrateForHeight(report.height),
    audio: audioBitrateForChannels(report.audioChannelCount),
  };
}

export type CaptureNoteTone = 'info' | 'warn';

export interface CaptureNote {
  readonly tone: CaptureNoteTone;
  readonly text: string;
  /** What the person can do about it, when there is something. */
  readonly remedy?: string;
}

/**
 * What is worth telling the person about their capture.
 *
 * The distinction between `info` and `warn` is the point of this function.
 * Capturing 720p on a camera whose maximum is 720p is not a fault and must not
 * be dressed up as one — it is information. Echo cancellation still being on,
 * or a camera delivering 15 fps, is a real problem with a real remedy.
 */
export function describeCaptureNotes(report: CaptureReport): CaptureNote[] {
  const notes: CaptureNote[] = [];
  const { video, audio } = CAPTURE;

  if (report.height > 0 && report.height < video.maxHeight) {
    notes.push(
      report.height >= QUALITY_FLOOR.minHeight
        ? {
            tone: 'info',
            text: `Your camera is giving ${report.width}×${report.height}, below the ${video.maxWidth}×${video.maxHeight} ceiling. That is normal for many webcams and perfectly usable.`,
          }
        : {
            tone: 'warn',
            text: `Your camera is only giving ${report.width}×${report.height}, below the ${QUALITY_FLOOR.minHeight}p floor.`,
            remedy:
              'Close other apps using the camera, or pick a different camera in the list above.',
          },
    );
  }

  if (report.frameRate > 0 && report.frameRate < QUALITY_FLOOR.minFrameRate) {
    notes.push({
      tone: 'warn',
      text: `Your camera is delivering ${report.frameRate} fps, not ${video.frameRate}.`,
      remedy:
        'Webcams lengthen their exposure in dim light, which costs frame rate and adds motion blur. Add light, face a window or lamp, and turn off any "low light compensation" or "auto exposure" option in your camera settings.',
    });
  }

  if (report.audioChannelCount !== null && report.audioChannelCount > 1) {
    notes.push({
      tone: 'info',
      text: `Your microphone is handing us ${report.audioChannelCount} channels instead of mono.`,
      remedy:
        'Nothing to do: it is recorded as-is at a higher bitrate and downmixed to mono when the tracks are rendered.',
    });
  }

  // Before the sample-rate note, because when a headset is the cause this is
  // the explanation and the other note is only a symptom of it.
  const headset = looksLikeHeadsetMic(report.audioDeviceLabel, report.audioSampleRate);
  if (headset) {
    notes.push({ tone: 'warn', ...headsetWarning(headset) });
  }

  if (report.audioSampleRate !== null && report.audioSampleRate !== audio.sampleRate) {
    notes.push({
      tone: 'warn',
      text: `Microphone is running at ${report.audioSampleRate} Hz, not ${audio.sampleRate} Hz.`,
      ...(headset ? { remedy: 'Choosing a non-Bluetooth microphone fixes this too.' } : {}),
    });
  }

  if (report.echoCancellation) {
    notes.push({
      tone: 'warn',
      text: 'Echo cancellation is still on, which will degrade your recorded audio.',
      remedy: 'Pick a different microphone, or check your OS sound settings for a processing option.',
    });
  }
  if (report.noiseSuppression) {
    notes.push({ tone: 'warn', text: 'Noise suppression is still on.' });
  }
  if (report.autoGainControl) {
    notes.push({ tone: 'warn', text: 'Automatic gain control is still on.' });
  }

  return notes;
}

export interface VideoSettingsSnapshot {
  readonly at: number;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
}

export interface SettingsDrift {
  readonly from: VideoSettingsSnapshot;
  readonly to: VideoSettingsSnapshot;
}

function snapshot(track: MediaStreamTrack): VideoSettingsSnapshot {
  const settings = track.getSettings();
  return {
    at: Date.now(),
    width: settings.width ?? 0,
    height: settings.height ?? 0,
    frameRate: Math.round(settings.frameRate ?? 0),
  };
}

export interface FrameRateStats {
  /** Most recent reading from getSettings(). */
  readonly current: number;
  readonly min: number;
  readonly max: number;
  readonly average: number;
  readonly samples: number;
  /** True when the sustained average is below the floor. */
  readonly low: boolean;
}

const EMPTY_FRAME_RATE_STATS: FrameRateStats = {
  current: 0,
  min: 0,
  max: 0,
  average: 0,
  samples: 0,
  low: false,
};

/**
 * Watches a video track's live settings.
 *
 * Two different things are measured here, and keeping them apart matters:
 *
 * 1. **Resolution drift.** A width or height change mid-stream is the one
 *    failure that silently ruins a deliverable: MediaRecorder does not restart
 *    on a resolution change, it writes a file whose dimensions change partway
 *    through, which ffmpeg then mangles. Something calling applyConstraints on
 *    the shared source — LiveKit, another tab, the OS — causes it. We cannot
 *    always prevent it, so we detect it and mark the footage suspect.
 *
 * 2. **Frame rate.** A webcam dropping from 30 to 15 fps in dim light is
 *    normal camera behaviour, not corruption: the file stays perfectly valid
 *    and the render step converts it to constant 30 fps. It is worth telling
 *    the person about, because light fixes it, but it must never raise the
 *    same alarm as resolution drift.
 *
 * An earlier version treated a frame-rate change of more than 2 fps as drift,
 * which would have reported a dim-light webcam as corrupted footage.
 */
export class VideoSettingsWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly drifts: SettingsDrift[] = [];
  private last: VideoSettingsSnapshot;
  private frameRateSum = 0;
  private frameRateSamples = 0;
  private frameRateMin = Number.POSITIVE_INFINITY;
  private frameRateMax = 0;
  private currentFrameRate = 0;
  private logCountdown: number;

  constructor(
    private readonly track: MediaStreamTrack,
    private readonly onDrift: (drift: SettingsDrift) => void,
    private readonly intervalMs = 1_000,
    private readonly onFrameRate?: (stats: FrameRateStats) => void,
  ) {
    this.last = snapshot(track);
    this.currentFrameRate = this.last.frameRate;
    this.logCountdown = this.logEvery;
  }

  /** How many samples between console logs of the live frame rate. */
  private get logEvery(): number {
    return Math.max(1, Math.round(10_000 / this.intervalMs));
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.sample(), this.intervalMs);
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
    this.sample();
  }

  get baseline(): VideoSettingsSnapshot {
    return this.last;
  }

  get observedDrifts(): readonly SettingsDrift[] {
    return this.drifts;
  }

  get stable(): boolean {
    return this.drifts.length === 0;
  }

  get frameRateStats(): FrameRateStats {
    if (this.frameRateSamples === 0) return EMPTY_FRAME_RATE_STATS;
    const average = this.frameRateSum / this.frameRateSamples;
    return {
      current: this.currentFrameRate,
      min: this.frameRateMin === Number.POSITIVE_INFINITY ? 0 : this.frameRateMin,
      max: this.frameRateMax,
      average: Math.round(average * 10) / 10,
      samples: this.frameRateSamples,
      low: average < QUALITY_FLOOR.minFrameRate,
    };
  }

  private sample(): void {
    const next = snapshot(this.track);

    if (next.frameRate > 0) {
      this.currentFrameRate = next.frameRate;
      this.frameRateSum += next.frameRate;
      this.frameRateSamples += 1;
      if (next.frameRate < this.frameRateMin) this.frameRateMin = next.frameRate;
      if (next.frameRate > this.frameRateMax) this.frameRateMax = next.frameRate;

      this.logCountdown -= 1;
      if (this.logCountdown <= 0) {
        this.logCountdown = this.logEvery;
        const stats = this.frameRateStats;
        console.info(
          '[capture] frame rate',
          `current ${stats.current} fps · avg ${stats.average} · min ${stats.min} · max ${stats.max}` +
            (stats.low ? ' · BELOW FLOOR' : ''),
        );
      }
      this.onFrameRate?.(this.frameRateStats);
    }

    // Only a change in pixel dimensions counts as drift.
    if (next.width !== this.last.width || next.height !== this.last.height) {
      const drift: SettingsDrift = { from: this.last, to: next };
      this.drifts.push(drift);
      console.warn(
        '[capture] video track RESOLUTION changed mid-stream',
        `${this.last.width}x${this.last.height}`,
        '->',
        `${next.width}x${next.height}`,
      );
      this.last = next;
      this.onDrift(drift);
      return;
    }

    this.last = next;
  }
}

export interface DeviceList {
  readonly cameras: readonly MediaDeviceInfo[];
  readonly microphones: readonly MediaDeviceInfo[];
  readonly speakers: readonly MediaDeviceInfo[];
}

/** Device labels are only populated after permission has been granted. */
export async function listDevices(): Promise<DeviceList> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return {
    cameras: devices.filter((d) => d.kind === 'videoinput'),
    microphones: devices.filter((d) => d.kind === 'audioinput'),
    speakers: devices.filter((d) => d.kind === 'audiooutput'),
  };
}

export function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((track) => track.stop());
}
