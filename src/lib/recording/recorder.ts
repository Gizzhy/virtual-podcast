import { CAPTURE, QUALITY_FLOOR } from '@/lib/capture-config';
import { selectRecordingMime, type SelectedMime } from '@/lib/mime';
import {
  recordingBitratesFor,
  VideoSettingsWatcher,
  type CaptureStream,
  type FrameRateStats,
  type SettingsDrift,
} from '@/lib/media/capture';
import { appendChunk, putTrack, updateTrack, type LocalTrackRecord } from './chunk-store';
import { toServerTime, type ClockOffset } from '@/lib/sync/clock';
import type { ParticipantRecordingState } from '@/lib/livekit/signals';

export interface RecorderIdentity {
  readonly trackId: string;
  readonly sessionId: string;
  readonly roomId: string;
  readonly participantUid: string;
  readonly displayName: string;
  /** The session's zero point in server time: the instant the countdown hit 0. */
  readonly sessionStartedAtServer: number | null;
  /**
   * This machine's clock offset, measured against /api/time.
   *
   * Every server-time stamp on the segment is derived from it, so it is stored
   * alongside them: a reader of the track later needs to know not just when we
   * think the segment started but how confident that estimate was.
   */
  readonly clockOffset: ClockOffset | null;
  /** Loudest sample the microphone produced, in dBFS. Null if unmeasured. */
  readonly micPeakDb: number | null;
}

export interface RecorderEvents {
  readonly onState: (state: ParticipantRecordingState) => void;
  readonly onProgress: (progress: { chunks: number; bytes: number }) => void;
  readonly onDrift: (drift: SettingsDrift) => void;
  readonly onFrameRate: (stats: FrameRateStats) => void;
  readonly onError: (message: string) => void;
}

export class RecorderError extends Error {}

/**
 * One participant's local recording.
 *
 * Shape of the contract, in order of importance:
 *
 * 1. Every chunk is written to IndexedDB before it is acknowledged anywhere
 *    else. Writes are serialized through a single promise chain, so chunk
 *    order on disk always matches encode order — concatenation is only valid
 *    in order, since chunk 0 carries the container header.
 *
 * 2. The recorder reads the *original* capture tracks, never the clones
 *    published to LiveKit. Muting yourself in the call cannot put a hole in
 *    your own recording.
 *
 * 3. A VideoSettingsWatcher runs for the lifetime of the recording. If the
 *    capture source is reconfigured mid-file, the drift is recorded against
 *    the track so the footage can be treated as suspect rather than silently
 *    shipped.
 */
export class TrackRecorder {
  private recorder: MediaRecorder | null = null;
  private watcher: VideoSettingsWatcher | null = null;
  private frameCallbackHandle: number | null = null;
  private frameProbeVideo: HTMLVideoElement | null = null;

  /** Serializes IndexedDB writes so chunk order is preserved. */
  private writeChain: Promise<void> = Promise.resolve();
  private nextIndex = 0;
  private bytes = 0;
  private drifts: SettingsDrift[] = [];
  private frameRate: FrameRateStats | null = null;
  private state: ParticipantRecordingState = 'idle';
  private stopResolve: (() => void) | null = null;

  readonly mime: SelectedMime;

  constructor(
    private readonly capture: CaptureStream,
    private readonly identity: RecorderIdentity,
    private readonly events: RecorderEvents,
  ) {
    const mime = selectRecordingMime();
    if (!mime) {
      throw new RecorderError('This browser cannot record any of the configured formats.');
    }
    this.mime = mime;
  }

  get currentState(): ParticipantRecordingState {
    return this.state;
  }

  get progress(): {
    chunks: number;
    bytes: number;
    drifts: number;
    frameRate: FrameRateStats | null;
  } {
    return {
      chunks: this.nextIndex,
      bytes: this.bytes,
      drifts: this.drifts.length,
      frameRate: this.frameRate,
    };
  }

  private setState(state: ParticipantRecordingState): void {
    this.state = state;
    this.events.onState(state);
  }

  async start(): Promise<void> {
    if (this.recorder) throw new RecorderError('This recorder has already been started.');
    this.setState('starting');

    // A dedicated MediaStream over the original tracks. Building a fresh
    // stream (rather than reusing capture.stream) means nothing the preview or
    // LiveKit does to their stream object can reach the recorder.
    const stream = new MediaStream([this.capture.videoTrack, this.capture.audioTrack]);

    // Bitrates come from what the camera and microphone actually produced, not
    // from the configured ceiling: 8 Mbps on a 720p capture is wasted upload.
    const bitrates = recordingBitratesFor(this.capture.report);
    const recorder = new MediaRecorder(stream, {
      mimeType: this.mime.mimeType,
      videoBitsPerSecond: bitrates.video,
      audioBitsPerSecond: bitrates.audio,
    });
    this.recorder = recorder;

    const record: LocalTrackRecord = {
      trackId: this.identity.trackId,
      sessionId: this.identity.sessionId,
      roomId: this.identity.roomId,
      participantUid: this.identity.participantUid,
      displayName: this.identity.displayName,
      mimeType: this.mime.mimeType,
      codecs: this.mime.codecs,
      extension: this.mime.extension,
      width: this.capture.report.width,
      height: this.capture.report.height,
      frameRate: this.capture.report.frameRate,
      audioSampleRate: this.capture.report.audioSampleRate,
      audioChannelCount: this.capture.report.audioChannelCount,
      micPeakDb: this.identity.micPeakDb,
      startedAtEpoch: Date.now(),
      sessionStartedAtServer: this.identity.sessionStartedAtServer,
      segmentStartedAtServer: null,
      segmentFirstFrameAtServer: null,
      segmentEndedAtServer: null,
      clockOffsetMs: this.identity.clockOffset?.offsetMs ?? null,
      clockUncertaintyMs: this.identity.clockOffset?.uncertaintyMs ?? null,
      segmentIndex: null,
      firstFrameAtEpoch: null,
      endedAtEpoch: null,
      chunkCount: 0,
      bytes: 0,
      state: 'recording',
      drifts: [],
      measuredFrameRate: null,
      minFrameRate: null,
      error: null,
      exported: false,
      r2Key: null,
      uploadId: null,
      uploadedParts: [],
      uploadedBytes: 0,
      uploadState: 'idle',
      uploadError: null,
      uploadComplete: false,
      uploadRestartRequired: false,
      needsUploadChoice: false,
    };
    await putTrack(record);

    recorder.ondataavailable = (event) => this.handleChunk(event.data);
    recorder.onerror = (event) => {
      const cause = (event as Event & { error?: DOMException }).error;
      const message = cause?.message ?? 'MediaRecorder failed';
      console.error('[recorder] error', cause ?? event);
      this.events.onError(message);
      this.setState('error');
      void updateTrack(this.identity.trackId, { state: 'error', error: message });
    };
    recorder.onstop = () => {
      this.stopResolve?.();
      this.stopResolve = null;
    };

    this.watcher = new VideoSettingsWatcher(
      this.capture.videoTrack,
      (drift) => {
        this.drifts = [...this.drifts, drift];
        void updateTrack(this.identity.trackId, { drifts: this.drifts });
        this.events.onDrift(drift);
      },
      1_000,
      (stats) => {
        this.frameRate = stats;
        this.events.onFrameRate(stats);
      },
    );
    this.watcher.start();

    this.observeFirstFrame();

    recorder.start(CAPTURE.recorder.timesliceMs);
    const startedAtEpoch = Date.now();
    const segmentStartedAtServer = toServerTime(startedAtEpoch, this.identity.clockOffset);
    await updateTrack(this.identity.trackId, { startedAtEpoch, segmentStartedAtServer });

    console.info('[recorder] started', {
      trackId: this.identity.trackId,
      segmentStartedAtServer,
      sessionStartedAtServer: this.identity.sessionStartedAtServer,
      /** How late this segment is relative to the session's zero point. */
      offsetIntoSessionMs:
        this.identity.sessionStartedAtServer === null
          ? null
          : segmentStartedAtServer - this.identity.sessionStartedAtServer,
      clockOffsetMs: this.identity.clockOffset?.offsetMs ?? null,
      mimeType: this.mime.mimeType,
      codecs: this.mime.codecs,
      resolution: `${this.capture.report.width}x${this.capture.report.height}`,
      frameRate: this.capture.report.frameRate,
      audioChannels: this.capture.report.audioChannelCount,
      videoBitsPerSecond: bitrates.video,
      audioBitsPerSecond: bitrates.audio,
      timesliceMs: CAPTURE.recorder.timesliceMs,
    });

    this.setState('recording');
  }

  /**
   * Capture the wall-clock time of the first video frame.
   *
   * MediaRecorder.start() returns before the encoder has seen anything, and
   * the gap is hardware-dependent and easily over 100 ms. The metadata from
   * requestVideoFrameCallback gives the frame's own capture time, which is a
   * far better anchor for alignment than "when we asked it to begin".
   */
  private observeFirstFrame(): void {
    if (!('requestVideoFrameCallback' in HTMLVideoElement.prototype)) return;

    const probe = document.createElement('video');
    probe.muted = true;
    probe.playsInline = true;
    probe.srcObject = new MediaStream([this.capture.videoTrack]);
    this.frameProbeVideo = probe;

    void probe.play().catch(() => undefined);

    this.frameCallbackHandle = probe.requestVideoFrameCallback((now) => {
      // `now` is a DOMHighResTimeStamp on the performance timeline.
      const firstFrameAtEpoch = Math.round(performance.timeOrigin + now);
      void updateTrack(this.identity.trackId, {
        firstFrameAtEpoch,
        segmentFirstFrameAtServer: toServerTime(firstFrameAtEpoch, this.identity.clockOffset),
      });
      console.info('[recorder] first frame at', new Date(firstFrameAtEpoch).toISOString());
      this.teardownFrameProbe();
    });
  }

  private teardownFrameProbe(): void {
    if (this.frameProbeVideo) {
      if (this.frameCallbackHandle !== null) {
        this.frameProbeVideo.cancelVideoFrameCallback?.(this.frameCallbackHandle);
      }
      this.frameProbeVideo.srcObject = null;
      this.frameProbeVideo = null;
      this.frameCallbackHandle = null;
    }
  }

  private handleChunk(blob: Blob): void {
    if (blob.size === 0) return;
    const index = this.nextIndex;
    this.nextIndex += 1;
    this.bytes += blob.size;

    // Chain the write rather than firing it off: order on disk must match
    // encode order, and an unawaited put() does not guarantee that.
    this.writeChain = this.writeChain
      .then(() =>
        appendChunk({
          trackId: this.identity.trackId,
          index,
          blob,
          bytes: blob.size,
          atEpoch: Date.now(),
          uploaded: false,
        }),
      )
      .then(() => {
        this.events.onProgress({ chunks: index + 1, bytes: this.bytes });
      })
      .catch((cause: unknown) => {
        const message =
          cause instanceof Error ? cause.message : 'Could not write a chunk to local storage';
        console.error('[recorder] chunk write failed', cause);
        this.events.onError(message);
        this.setState('error');
        void updateTrack(this.identity.trackId, { state: 'error', error: message });
      });
  }

  /** Stop, flush the final chunk and wait for every pending write to land. */
  async stop(): Promise<LocalTrackRecord | null> {
    const recorder = this.recorder;
    if (!recorder || recorder.state === 'inactive') {
      return updateTrack(this.identity.trackId, { state: 'ready' });
    }

    this.setState('stopping');

    const stopped = new Promise<void>((resolve) => {
      this.stopResolve = resolve;
    });
    // requestData() forces out the partial slice, so we do not lose the up-to-
    // two seconds recorded since the last timeslice fired.
    if (recorder.state === 'recording') recorder.requestData();
    recorder.stop();
    await stopped;

    // Every ondataavailable (including the final one) has now been queued onto
    // the write chain, so awaiting it means everything is on disk.
    await this.writeChain;

    this.watcher?.stop();
    this.teardownFrameProbe();
    this.recorder = null;

    const endedAtEpoch = Date.now();
    const finalState: ParticipantRecordingState = this.state === 'error' ? 'error' : 'ready';
    const measured = this.watcher?.frameRateStats ?? this.frameRate;
    const updated = await updateTrack(this.identity.trackId, {
      endedAtEpoch,
      segmentEndedAtServer: toServerTime(endedAtEpoch, this.identity.clockOffset),
      chunkCount: this.nextIndex,
      bytes: this.bytes,
      drifts: this.drifts,
      measuredFrameRate: measured?.average ?? null,
      minFrameRate: measured?.min ?? null,
      state: finalState,
    });

    console.info('[recorder] stopped', {
      trackId: this.identity.trackId,
      chunks: this.nextIndex,
      bytes: this.bytes,
      drifts: this.drifts.length,
      measuredFrameRate: measured?.average ?? null,
      minFrameRate: measured?.min ?? null,
      belowFloor: measured ? measured.average < QUALITY_FLOOR.minFrameRate : null,
      durationMs: endedAtEpoch - (updated?.startedAtEpoch ?? endedAtEpoch),
    });

    this.setState(finalState);
    return updated;
  }

  /** Last-resort teardown for unmount; does not wait for writes. */
  dispose(): void {
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    } catch {
      // nothing useful to do here
    }
    this.watcher?.stop();
    this.teardownFrameProbe();
    this.recorder = null;
  }
}
