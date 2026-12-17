import { CAPTURE } from '@/lib/capture-config';
import { authedFetch } from '@/lib/auth';
import type { UploadState } from '@/lib/livekit/signals';
import {
  getTrack,
  readByteRange,
  recordUploadedPart,
  resetUploadProgress,
  updateTrack,
  uploadCanResume,
  uploadOffset,
  type LocalTrackRecord,
} from './chunk-store';
import { nextPart } from './slicing';

export interface UploadProgress {
  readonly trackId: string;
  readonly state: UploadState;
  readonly uploadedBytes: number;
  readonly recordedBytes: number;
  readonly partsUploaded: number;
  /**
   * Bytes of the part currently on the wire, sent but not yet confirmed.
   *
   * Kept separate from uploadedBytes because that number is the resume point
   * and must only ever count bytes R2 has acknowledged. This one exists so a
   * progress bar can move during the minute or two an 8 MiB part takes on a
   * slow uplink, instead of sitting still and looking broken.
   */
  readonly inFlightBytes: number;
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

/** A fault worth no retries: retrying cannot change the outcome. */
class PermanentUploadError extends Error {}

interface PartResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly etag: string | null;
}

/**
 * PUT one part, reporting bytes as they leave the machine.
 *
 * XMLHttpRequest rather than fetch, for the one thing it still does better:
 * upload progress events. fetch() in Chrome cannot report how much of a
 * request body has been sent, so an 8 MiB part is all-or-nothing — the UI
 * learns nothing for however long the part takes. On a home uplink shared with
 * a live LiveKit publish that is often a minute or more per part, which is
 * indistinguishable from a stalled upload.
 */
function putPartWithProgress(
  url: string,
  body: Blob,
  onSent: (bytes: number) => void,
  isAborted: () => boolean,
): Promise<PartResponse> {
  return new Promise<PartResponse>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', url, true);

    request.upload.onprogress = (event) => {
      if (isAborted()) {
        request.abort();
        return;
      }
      onSent(event.loaded);
    };
    request.onload = () => {
      resolve({
        status: request.status,
        ok: request.status >= 200 && request.status < 300,
        // Cross-origin, so this is null unless the bucket CORS policy exposes
        // it. The caller turns that into an actionable message.
        etag: request.getResponseHeader('etag'),
      });
    };
    // No MIME type is set on the request: the presigned URL did not sign a
    // Content-Type header, and sending one would invalidate the signature.
    request.onerror = () => reject(new Error('Network error while uploading the part'));
    request.ontimeout = () => reject(new Error('The part upload timed out'));
    request.onabort = () => reject(new UploadAbortedError());
    request.send(body);
  });
}

/**
 * Uploads one track to R2 while it is still being recorded.
 *
 * The shape of it:
 *
 * - Chunks land in IndexedDB first (the recorder's job). This class only ever
 *   reads from there, so the network is never in the capture path and a failed
 *   upload cannot cost a frame.
 *
 * - The track is treated as one byte stream and cut into parts of exactly
 *   `partBytes`, splitting chunks wherever the arithmetic lands. R2 rejects a
 *   completion whose non-trailing parts differ in length, and it only says so
 *   at the very end — so part sizes are decided by offset arithmetic, never by
 *   how the chunks happened to fall. See slicing.ts.
 *
 * - Every accepted part is recorded in IndexedDB with its byte offset *before*
 *   the next part is attempted. That record is the resume point: a tab that
 *   dies mid-session comes back, reads the contiguous accepted offset, and
 *   continues from that exact byte.
 *
 * - The final part is the only one allowed to be short, which is why
 *   `finish()` exists separately from the drain loop: only once the recorder
 *   has stopped do we know a short tail is the end rather than a pause.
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
  private inFlight = 0;

  constructor(
    private readonly trackId: string,
    private readonly events: UploaderEvents,
  ) {}

  get currentState(): UploadState {
    return this.state;
  }

  get lastError(): string | null {
    return this.error;
  }

  /**
   * Open (or resume) the multipart upload and start draining.
   *
   * Safe to call on an uploader that previously failed: that is what a retry
   * is. Only a drain already in flight makes this a no-op.
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.aborted = false;
    this.finishing = false;
    this.error = null;
    this.setState('uploading');
    this.loop = this.run();
  }

  private async run(): Promise<void> {
    try {
      await this.ensureUploadOpen();
      await this.drain();
    } catch (cause) {
      if (!(cause instanceof UploadAbortedError)) this.fail(cause);
    } finally {
      this.running = false;
    }
  }

  /** New chunks are available. */
  notify(): void {
    this.wake?.();
  }

  /**
   * The recorder has stopped: flush whatever is left, including a final part
   * below the part size, then complete the upload.
   */
  async finish(): Promise<void> {
    this.finishing = true;
    this.notify();
    const loop = this.loop;
    if (loop) await loop;
    if (this.aborted || this.state === 'failed') return;

    try {
      await this.complete();
    } catch (cause) {
      this.fail(cause);
    }
  }

  /** Resume (or restart) a stopped track's upload and carry it to completion. */
  async retry(): Promise<void> {
    await this.start();
    await this.finish();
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
      uploadedBytes: record ? uploadOffset(record) : 0,
      recordedBytes: record?.bytes ?? 0,
      partsUploaded: record?.uploadedParts.length ?? 0,
      inFlightBytes: this.inFlight,
      error: this.error,
      complete: this.state === 'complete',
    });
  }

  private async load(): Promise<LocalTrackRecord> {
    const record = await getTrack(this.trackId);
    if (!record) throw new PermanentUploadError(`No local record for track ${this.trackId}`);
    this.record = record;
    return record;
  }

  /**
   * Ask the server to open a multipart upload, or return the existing one.
   *
   * The route is idempotent per trackId, so calling it again after a reload
   * hands back the same uploadId and key rather than orphaning the parts
   * already uploaded.
   *
   * Two cases force a fresh upload instead. An upload flagged by the migration
   * was built from variable-size parts and R2 will refuse to complete it; and
   * an upload whose recorded parts are not uniformly sized is the same problem
   * caught defensively. Both abandon the old upload server-side and start
   * again from byte zero, which costs bandwidth but is the only way to end
   * with a valid object.
   */
  private async ensureUploadOpen(): Promise<LocalTrackRecord> {
    let record = await this.load();

    const mustRestart = record.uploadRestartRequired || !uploadCanResume(record);
    if (mustRestart && record.uploadedParts.length > 0) {
      console.warn('[uploader] restarting upload: recorded parts cannot be completed', {
        trackId: this.trackId,
        parts: record.uploadedParts.length,
      });
    }
    if (mustRestart) {
      const reset = await resetUploadProgress(this.trackId);
      if (reset) {
        record = reset;
        this.record = reset;
      }
    } else if (record.uploadId && record.r2Key) {
      return record;
    }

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
        audioChannelCount: record.audioChannelCount,
        micPeakDb: record.micPeakDb,
        startedAtServer: record.segmentStartedAtServer,
        firstFrameAtServer: record.segmentFirstFrameAtServer,
        clockOffsetMs: record.clockOffsetMs,
        clockUncertaintyMs: record.clockUncertaintyMs,
        // Abandon whatever is open server-side and give us a clean uploadId.
        restart: mustRestart,
      }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      const message = payload.error ?? `Could not open the upload (${response.status})`;
      // A 4xx here is a judgement from the server — the session is gone, or
      // this track is not ours. Retrying it on a loop helps nobody.
      if (response.status >= 400 && response.status < 500) {
        throw new PermanentUploadError(message);
      }
      throw new Error(message);
    }
    const opened = (await response.json()) as { r2Key: string; uploadId: string };

    const updated = await updateTrack(this.trackId, {
      r2Key: opened.r2Key,
      uploadId: opened.uploadId,
      uploadState: 'uploading',
      uploadError: null,
      uploadRestartRequired: false,
      needsUploadChoice: false,
      ...(mustRestart ? { uploadedParts: [], uploadedBytes: 0 } : {}),
    });
    if (!updated) throw new Error('Local track record vanished while opening the upload');
    this.record = updated;
    console.info('[uploader] upload open', {
      trackId: this.trackId,
      key: opened.r2Key,
      restarted: mustRestart,
    });
    return updated;
  }

  private async drain(): Promise<void> {
    const { partBytes } = CAPTURE.upload;

    while (!this.aborted) {
      const record = await this.load();

      const plan = nextPart({
        totalBytes: record.bytes,
        uploadedBytes: uploadOffset(record),
        partBytes,
        finished: this.finishing,
      });

      if (!plan) {
        // Either more bytes are still coming, or the stream is fully uploaded
        // and finish() will complete it.
        if (this.finishing) return;
        await this.waitForWork();
        continue;
      }

      await this.uploadPart(record, plan.partNumber, plan.byteOffset, plan.bytes);
    }

    throw new UploadAbortedError();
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
    byteOffset: number,
    bytes: number,
  ): Promise<void> {
    const slice = await readByteRange(record.trackId, byteOffset, bytes);
    if (slice.bytes !== bytes) {
      // Chunks are missing from the middle of the stream. Uploading a short
      // part here would put a hole in the finished file and R2 would accept it
      // without complaint, so this stops instead.
      throw new PermanentUploadError(
        `Could not read bytes ${byteOffset}–${byteOffset + bytes} of the recording ` +
          `(found ${slice.bytes} of ${bytes}). Some chunks are missing from local storage.`,
      );
    }

    // No MIME type on the part blob: fetch would otherwise send a Content-Type
    // header the presigned URL did not sign.
    const body = slice.blob;
    const { maxPartRetries } = CAPTURE.upload;

    for (let attempt = 0; attempt <= maxPartRetries; attempt += 1) {
      if (this.aborted) throw new UploadAbortedError();

      try {
        const url = await this.presignPart(record, partNumber);
        this.inFlight = 0;
        const response = await putPartWithProgress(
          url,
          body,
          (sent) => {
            this.inFlight = sent;
            this.emit();
          },
          () => this.aborted,
        );

        if (!response.ok) {
          const retryable = RETRYABLE_STATUS.has(response.status) || response.status === 403;
          const detail = `R2 returned ${response.status} for part ${partNumber}`;
          if (!retryable || attempt === maxPartRetries) throw new Error(detail);
          console.warn(`[uploader] ${detail}, retrying`);
          await sleep(backoffDelay(attempt));
          continue;
        }

        const etag = response.etag;
        if (!etag) {
          // Almost always a CORS misconfiguration rather than a transient fault.
          throw new PermanentUploadError(
            'R2 did not expose an ETag header. Add "ExposeHeaders": ["ETag"] to the bucket CORS policy.',
          );
        }

        const updated = await recordUploadedPart(record.trackId, {
          partNumber,
          etag,
          byteOffset,
          bytes,
        });
        if (updated) this.record = updated;
        this.inFlight = 0;
        console.info('[uploader] part accepted', {
          trackId: record.trackId,
          partNumber,
          byteOffset,
          bytes,
        });
        this.emit();
        return;
      } catch (cause) {
        this.inFlight = 0;
        if (cause instanceof UploadAbortedError) throw cause;
        if (cause instanceof PermanentUploadError) throw cause;
        if (attempt === maxPartRetries) throw cause;
        const message = cause instanceof Error ? cause.message : String(cause);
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
          partsUploaded: this.record?.uploadedParts.length ?? 0,
          bytesUploaded: this.record ? uploadOffset(this.record) : 0,
        },
      }),
    });
    if (!response.ok) {
      const payload = (await response.json().catch(() => ({}))) as { error?: string };
      const message =
        payload.error ?? `Could not presign part ${partNumber} (${response.status})`;
      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        throw new PermanentUploadError(message);
      }
      throw new Error(message);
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

    const uploaded = uploadOffset(record);
    if (uploaded !== record.bytes) {
      // Completing now would publish a truncated recording.
      throw new Error(
        `Only ${uploaded} of ${record.bytes} bytes are in R2, so the upload is not finished.`,
      );
    }

    const response = await authedFetch('/api/upload/complete', {
      method: 'POST',
      body: JSON.stringify({
        sessionId: record.sessionId,
        trackId: record.trackId,
        parts: record.uploadedParts.map((part) => ({
          partNumber: part.partNumber,
          etag: part.etag,
          bytes: part.bytes,
        })),
        bytesUploaded: uploaded,
        // Recording times, carried from the local record rather than taken at
        // the server: a resumed crash completes hours later.
        startedAtServer: record.segmentStartedAtServer,
        firstFrameAtServer: record.segmentFirstFrameAtServer,
        endedAtServer: record.segmentEndedAtServer,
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
      uploadRestartRequired: false,
      needsUploadChoice: false,
    });
    if (updated) this.record = updated;
    console.info('[uploader] complete', { trackId: this.trackId, key: record.r2Key });
    this.setState('complete');
  }
}
