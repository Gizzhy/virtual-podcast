import { buildMediaConstraints, CAPTURE, QUALITY_TOLERANCE } from '@/lib/capture-config';
import { checkCapabilities } from '@/lib/capability';
import { selectRecordingMime } from '@/lib/mime';
import type { CaptureReport } from '@/types';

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
    echoCancellation: audio.echoCancellation ?? null,
    noiseSuppression: audio.noiseSuppression ?? null,
    autoGainControl: audio.autoGainControl ?? null,
    recordingMimeType: selectRecordingMime()?.mimeType ?? null,
    browser: capability.brand.label,
    meetsTarget:
      height >= QUALITY_TOLERANCE.minHeight && frameRate >= QUALITY_TOLERANCE.minFrameRate,
  };
}

export function describeCaptureShortfall(report: CaptureReport): string[] {
  const notes: string[] = [];
  const { video, audio } = CAPTURE;
  if (report.height < video.height || report.width < video.width) {
    notes.push(
      `Capturing ${report.width}×${report.height} instead of ${video.width}×${video.height}.`,
    );
  }
  if (report.frameRate > 0 && report.frameRate < video.frameRate - 1) {
    notes.push(`Capturing ${report.frameRate} fps instead of ${video.frameRate} fps.`);
  }
  if (report.audioSampleRate !== null && report.audioSampleRate !== audio.sampleRate) {
    notes.push(`Microphone is running at ${report.audioSampleRate} Hz, not ${audio.sampleRate} Hz.`);
  }
  if (report.echoCancellation) {
    notes.push('Echo cancellation is still on, which will degrade your recorded audio.');
  }
  if (report.noiseSuppression) notes.push('Noise suppression is still on.');
  if (report.autoGainControl) notes.push('Automatic gain control is still on.');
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

/**
 * Watches a video track's live settings and reports any change.
 *
 * This exists because of the one failure mode that would silently ruin a whole
 * session: something (LiveKit degradation logic, an OS-level camera
 * reconfiguration, another tab grabbing the device) calls applyConstraints on
 * the shared source mid-recording. MediaRecorder does not restart on a
 * resolution change — it writes a stream whose dimensions change partway
 * through, which ffmpeg then mangles. We cannot always prevent it, so we
 * detect it, surface it, and record it against the track metadata.
 */
export class VideoSettingsWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly history: VideoSettingsSnapshot[] = [];
  private readonly drifts: SettingsDrift[] = [];

  constructor(
    private readonly track: MediaStreamTrack,
    private readonly onDrift: (drift: SettingsDrift) => void,
    private readonly intervalMs = 1_000,
  ) {
    this.history.push(snapshot(track));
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
    const first = this.history[0];
    if (!first) throw new Error('VideoSettingsWatcher has no baseline');
    return first;
  }

  get latest(): VideoSettingsSnapshot {
    const last = this.history[this.history.length - 1];
    return last ?? this.baseline;
  }

  get observedDrifts(): readonly SettingsDrift[] {
    return this.drifts;
  }

  get stable(): boolean {
    return this.drifts.length === 0;
  }

  private sample(): void {
    const next = snapshot(this.track);
    const previous = this.latest;
    if (
      next.width !== previous.width ||
      next.height !== previous.height ||
      Math.abs(next.frameRate - previous.frameRate) > 2
    ) {
      const drift: SettingsDrift = { from: previous, to: next };
      this.drifts.push(drift);
      this.history.push(next);
      console.warn(
        '[capture] video track settings changed mid-stream',
        `${previous.width}x${previous.height}@${previous.frameRate}`,
        '->',
        `${next.width}x${next.height}@${next.frameRate}`,
      );
      this.onDrift(drift);
      return;
    }
    // Keep the history bounded; only transitions matter.
    if (this.history.length === 1) this.history.push(next);
    else this.history[this.history.length - 1] = next;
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
