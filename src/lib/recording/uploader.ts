import { CAPTURE } from '@/lib/capture-config';
import { authedFetch } from '@/lib/auth';
import type { UploadState } from '@/lib/livekit/signals';
import {
  getTrack,
  pendingBytes,
  readPendingChunks,
  recordUploadedPart,
  updateTrack,
  uploadWatermark,
  type LocalTrackRecord,
} from './chunk-store';

export interface UploadProgress {
  readonly trackId: string;
  readonly state: UploadState;
  readonly uploadedBytes: number;
  readonly recordedBytes: number;
  readonly partsUploaded: number;
  readonly error: string | null;
  /** True when the recorder has stopped and everything on disk is in R2. */
  readonly complete: boolean;
}

export interface UploaderEvents {
  readonly onProgress: (progress: UploadProgress) => void;
}

const RETRYABLE_STATUS = new Set([0, 408, 429, 500, 502, 503, 504]);

function backoffDelay(attempt: number): number {
  const { retryBaseDelayMs, retryMaxDelayMs } = CAPTURE.upload;
  const exponential = Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** attempt);
  // Full jitter: with six participants retrying in lockstep after a shared
  // network blip, synchronized retries would hammer R2 in waves.
  return Math.random() * exponential;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class UploadAbortedError extends Error {}

/**
 * Uploads one track to R2 while it is still being recorded.
 *
 * The shape of it:
 *
 * - Chunks land in IndexedDB first (the recorder's job). This class only ever
 *   reads from there, so the network is never in the capture path and a failed
 *   upload cannot cost a frame.
 *
 * - Chunks are coalesced into parts of at least `minPartBytes` because S3 and
 *   R2 reject multipart parts under 5 MiB, except the last one. A 2 s chunk at
 *   5 Mbps is about 1.25 MB, so roughly six chunks make a part.
 *
 * - Every accepted part is recorded in IndexedDB with the chunk range it
 *   covers *before* the next part is attempted. That record is the resume
 *   point: a tab that dies mid-session comes back, reads the watermark, and
 *   continues from the next chunk.
 *
 * - The final part is allowed to be short, which is why `finish()` exists
 *   separately from the drain loop: only once the recorder has stopped do we
 *   know a short tail is the end rather than a pause.
 */
export class TrackUploader {
  private running = false;
  private finishing = false;
  private aborted = false;
  private wake: (() => void) | null = null;
  private loop: Promise<void> | null = null;
  private state: UploadState = 'idle';
  private error: string | null = null;
  private record: LocalTrackRecord | null = null;

  constructor(
    private readonly trackId: string,
    private readonly events: UploaderEvents,
  ) {}

  get currentState(): UploadState {
    return this.state;
  }

  /** Open (or resume) the multipart upload and start draining. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.aborted = false;
    this.setState('uploading');

    try {
      await this.ensureUploadOpen();
    } catch (cause) {
      this.fail(cause);
      this.running = false;
      return;
    }

    this.loop = this.drain();
  }

  /** New chunks are available. */
  notify(): void {
    this.wake?.();
  }

  /**
   * The recorder has stopped: flush whatever is left, including a final part
   * below the 5 MiB floor, then complete the upload.
   */
  async finish(): Promise<void> {
    this.finishing = true;
    this.notify();
    if (this.loop) await this.loop;
    if (this.aborted || this.state === 'failed') return;

    try {
      await this.complete();
    } catch (cause) {
      this.fail(cause);
    }
  }

  /** Stop without completing; used when a track is discarded. */
  abort(): void {
    this.aborted = true;
    this.notify();
  }

  private setState(state: UploadState): void {
    this.state = state;
    this.emit();
  }

  private fail(cause: unknown): void {
    const message = cause instanceof Error ? cause.message : 'Upload failed';
    console.error('[uploader] failed', this.trackId, cause);
    this.error = message;
    this.state = 'failed';
    void updateTrack(this.trackId, { uploadState: 'failed', uploadError: message });
    this.emit();
  }

  private emit(): void {
    const record = this.record;
    this.events.onProgress({
      trackId: this.trackId,
      state: this.state,
      uploadedBytes: record?.uploadedBytes ?? 0,
      recordedBytes: record?.bytes ?? 0,
      partsUploaded: record?.uploadedParts.length ?? 0,
      error: this.error,
      complete: this.state === 'complete',
    });
  }

  private async load(): Promise<LocalTrackRecord> {
    const record = await getTrack(this.trackId);
    if (!record) throw new Error(`No local record for track ${this.trackId}`);
    this.record = record;
    return record;
  }

  /**
   * Ask the server to open a multipart upload, or return the existing one.
   *
   * The route is idempotent per trackId, so calling it again after a reload
   * hands back the same uploadId and key rather than orphaning the parts
   * already uploaded.
   */
  private async ensureUploadOpen(): Promise<LocalTrackRecord> {
    const record = await this.load();
    if (record.uploadId && record.r2Key) return record;

    const response = await authedFetch('/api/upload/create', {
      method: 'POST',
      body: JSON.stringify({
        roomId: record.roomId,
        sessionId: record.sessionId,
        trackId: record.trackId,
        mimeType: record.mimeType,
        codecs: record.codecs,
        extension: record.extension,
        width: record.width,
        height: record.height,
        frameRate: record.frameRate,
        audioSampleRate: record.audioSampleRate,
        audioChannelCount: null,
      }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(payload.error ?? `Could not open the upload (${response.status})`);
    }
    const opened = (await response.json()) as { r2Key: string; uploadId: string };

    const updated = await updateTrack(this.trackId, {
      r2Key: opened.r2Key,
      uploadId: opened.uploadId,
      uploadState: 'uploading',
    });
    if (!updated) throw new Error('Local track record vanished while opening the upload');
    this.record = updated;
    console.info('[uploader] upload open', { trackId: this.trackId, key: opened.r2Key });
    return updated;
  }

  private async drain(): Promise<void> {
    const { minPartBytes } = CAPTURE.upload;

    while (!this.aborted) {
      let record: LocalTrackRecord;
      try {
        record = await this.load();
      } catch (cause) {
        this.fail(cause);
        return;
      }

      const watermark = uploadWatermark(record);
      const outstanding = pendingBytes(record);
      const readyForPart = outstanding >= minPartBytes;
      const flushingTail = this.finishing && outstanding > 0;

      if (!readyForPart && !flushingTail) {
        if (this.finishing) return; // nothing left and the recorder has stopped
        await this.waitForWork();
        continue;
      }

      const next = await readPendingChunks(record.trackId, watermark, minPartBytes * 2);
      if (next.blobs.length === 0) {
        if (this.finishing) return;
        await this.waitForWork();
        continue;
      }

      // Part numbers are 1-based and must be contiguous for completion.
      const partNumber = record.uploadedParts.length + 1;
      try {
        await this.uploadPart(record, partNumber, next);
      } catch (cause) {
        if (cause instanceof UploadAbortedError) return;
        this.fail(cause);
        return;
      }
    }
  }

  private waitForWork(): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const finishWait = () => {
        if (settled) return;
        settled = true;
        this.wake = null;
        clearTimeout(timer);
        resolve();
      };
      // The timeout is a safety net: if a notify is ever missed, the loop still
      // comes back rather than parking forever on a half-uploaded track.
      const timer = setTimeout(finishWait, 2_000);
      this.wake = finishWait;
    });
  }

  private async uploadPart(
    record: LocalTrackRecord,
    partNumber: number,
    payload: { blobs: Blob[]; bytes: number; firstIndex: number; lastIndex: number },
  ): Promise<void> {
    // No MIME type on the part blob: fetch would otherwise send a Content-Type
    // header the presigned URL did not sign.
    const body = new Blob(payload.blobs);
    const { maxPartRetries } = CAPTURE.upload;

    for (let attempt = 0; attempt <= maxPartRetries; attempt += 1) {
      if (this.aborted) throw new UploadAbortedError();

      try {
        const url = await this.presignPart(record, partNumber);
        const response = await fetch(url, { method: 'PUT', body });

        if (!response.ok) {
          const retryable = RETRYABLE_STATUS.has(response.status) || response.status === 403;
          const detail = `R2 returned ${response.status} for part ${partNumber}`;
          if (!retryable || attempt === maxPartRetries) throw new Error(detail);
          console.warn(`[uploader] ${detail}, retrying`);
          await sleep(backoffDelay(attempt));
          continue;
        }

        const etag = response.headers.get('etag');
        if (!etag) {
          // Almost always a CORS misconfiguration rather than a transient fault.
          throw new Error(
            'R2 did not expose an ETag header. Add "ExposeHeaders": ["ETag"] to the bucket CORS policy.',
          );
        }

        const updated = await recordUploadedPart(record.trackId, {
          partNumber,
          etag,
          firstChunkIndex: payload.firstIndex,
          lastChunkIndex: payload.lastIndex,
          bytes: payload.bytes,
        });
        if (updated) this.record = updated;
        console.info('[uploader] part accepted', {
          trackId: record.trackId,
          partNumber,
          bytes: payload.bytes,
          chunks: `${payload.firstIndex}-${payload.lastIndex}`,
        });
        this.emit();
        return;
      } catch (cause) {
        if (cause instanceof UploadAbortedError) throw cause;
        const message = cause instanceof Error ? cause.message : String(cause);
        if (message.includes('ExposeHeaders') || attempt === maxPartRetries) throw cause;
        console.warn(`[uploader] part ${partNumber} attempt ${attempt + 1} failed: ${message}`);
        await sleep(backoffDelay(attempt));
      }
    }

    throw new Error(`Part ${partNumber} failed after ${maxPartRetries + 1} attempts`);
  }

  private async presignPart(record: LocalTrackRecord, partNumber: number): Promise<string> {
    const response = await authedFetch('/api/upload/part', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: record.sessionId,
        trackId: record.trackId,
        partNumber,
        // Piggyback progress for the host's view instead of a separate call.
        completedPart: {
          partsUploaded: record.uploadedParts.length,
          bytesUploaded: record.uploadedBytes,
        },
      }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(payload.error ?? `Could not presign part ${partNumber} (${response.status})`);
    }
    const { url } = (await response.json()) as { url: string };
    return url;
  }

  private async complete(): Promise<void> {
    const record = await this.load();
    if (record.uploadComplete) {
      this.setState('complete');
      return;
    }
    if (record.uploadedParts.length === 0) {
      throw new Error('Nothing was uploaded, so there is no multipart upload to complete');
    }

    const response = await authedFetch('/api/upload/complete', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: record.sessionId,
        trackId: record.trackId,
        parts: record.uploadedParts.map((part) => ({
          partNumber: part.partNumber,
          etag: part.etag,
        })),
        bytesUploaded: record.uploadedBytes,
        measuredFrameRate: record.measuredFrameRate,
        minFrameRate: record.minFrameRate,
        resolutionDrifts: record.drifts.length,
      }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(payload.error ?? `Could not complete the upload (${response.status})`);
    }

    const updated = await updateTrack(this.trackId, {
      uploadState: 'complete',
      uploadComplete: true,
      uploadError: null,
    });
    if (updated) this.record = updated;
    console.info('[uploader] complete', { trackId: this.trackId, key: record.r2Key });
    this.setState('complete');
  }
}
