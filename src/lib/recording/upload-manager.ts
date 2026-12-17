import {
  findPendingUploads,
  findUnclaimedTracks,
  getTrack,
  updateTrack,
  type LocalTrackRecord,
} from './chunk-store';
import { TrackUploader, type UploadProgress } from './uploader';

/**
 * Owns one uploader per track and handles crash recovery.
 *
 * Recovery is the reason this exists as a separate object from the recorder:
 * on load it scans IndexedDB for tracks whose chunks R2 has not accepted yet,
 * and resumes them without anybody pressing anything. A tab that died during
 * last night's session finishes its upload the next time the page is opened.
 *
 * A failed upload counts as pending. The usual cause is a network that went
 * away, and a page load is usually the moment it came back.
 */
export class UploadManager {
  private readonly uploaders = new Map<string, TrackUploader>();
  private readonly progress = new Map<string, UploadProgress>();
  /**
   * The track being recorded right now, if any.
   *
   * Set synchronously when a recording starts — before the track record
   * exists on disk — so the recovery scan can never adopt it. Adopting it
   * would be quietly disastrous: resumePending calls finish() on everything it
   * picks up, which would complete the multipart upload of a recording still
   * being written, and every chunk after that point would have nowhere to go.
   */
  private activeTrackId: string | null = null;

  constructor(private readonly onChange: (progress: readonly UploadProgress[]) => void) {}

  private emit(): void {
    this.onChange([...this.progress.values()]);
  }

  private uploaderFor(trackId: string): TrackUploader {
    const existing = this.uploaders.get(trackId);
    if (existing) return existing;
    const uploader = new TrackUploader(trackId, {
      onProgress: (update) => {
        this.progress.set(trackId, update);
        this.emit();
      },
    });
    this.uploaders.set(trackId, uploader);
    return uploader;
  }

  /**
   * Claim a track as the live recording, before it has been written to disk.
   *
   * Separate from begin() because the recorder needs the claim to land before
   * its first chunk, while begin() can only run once the record exists.
   */
  setActive(trackId: string | null): void {
    this.activeTrackId = trackId;
  }

  /** Begin uploading a track that is recording now. */
  async begin(trackId: string): Promise<void> {
    this.activeTrackId = trackId;
    await this.uploaderFor(trackId).start();
  }

  /** New chunks are on disk for this track. */
  notify(trackId: string): void {
    this.uploaders.get(trackId)?.notify();
  }

  /** The recorder stopped: flush the tail and complete the multipart upload. */
  async finish(trackId: string): Promise<void> {
    if (this.activeTrackId === trackId) this.activeTrackId = null;
    const uploader = this.uploaders.get(trackId);
    if (!uploader) return;
    await uploader.finish();
  }

  /**
   * Push one stopped track to completion, by hand.
   *
   * Used by the Retry button and by the Upload choice on a recording that
   * predates uploading. The uploader decides whether that means resuming from
   * the last accepted byte or abandoning an uncompletable upload and starting
   * again; either way the chunks on disk are untouched.
   */
  async retry(trackId: string): Promise<void> {
    await this.uploaderFor(trackId).retry();
  }

  /** Adopt a recording that was waiting for a decision, then upload it. */
  async claim(trackId: string): Promise<void> {
    await updateTrack(trackId, { needsUploadChoice: false, uploadError: null });
    await this.retry(trackId);
  }

  abort(trackId: string): void {
    if (this.activeTrackId === trackId) this.activeTrackId = null;
    this.uploaders.get(trackId)?.abort();
    this.uploaders.delete(trackId);
    this.progress.delete(trackId);
    this.emit();
  }

  progressFor(trackId: string): UploadProgress | null {
    return this.progress.get(trackId) ?? null;
  }

  /**
   * Resume every track with chunks R2 has not accepted.
   *
   * Each resumed track is finished immediately: its recorder is long gone, so
   * whatever is on disk is the whole track and the tail part can be short.
   */
  async resumePending(): Promise<LocalTrackRecord[]> {
    // The live track is excluded here, after the scan, rather than by the
    // caller before it: a recording can start while the scan is in flight, and
    // the claim is what makes that race safe.
    const pending = (await findPendingUploads()).filter(
      (track) => track.trackId !== this.activeTrackId,
    );
    if (pending.length === 0) return [];

    console.info(
      '[uploads] resuming',
      pending.map((track) => ({
        trackId: track.trackId,
        pending: track.bytes - track.uploadedBytes,
        previousError: track.uploadError,
        restart: track.uploadRestartRequired,
      })),
    );

    for (const track of pending) {
      const uploader = this.uploaderFor(track.trackId);
      // Not awaited as a group: a slow resume must not block the UI, and each
      // uploader reports its own progress as it goes.
      void uploader.retry().catch((cause: unknown) => {
        console.warn('[uploads] resume failed', track.trackId, cause);
      });
    }
    return pending;
  }

  /** Recordings that predate uploading and need an explicit Upload or Discard. */
  async unclaimed(): Promise<LocalTrackRecord[]> {
    return findUnclaimedTracks();
  }

  /** True when nothing is left to upload for any known track. */
  async allSettled(): Promise<boolean> {
    const pending = await findPendingUploads();
    return pending.length === 0;
  }

  async refresh(trackId: string): Promise<LocalTrackRecord | undefined> {
    return getTrack(trackId);
  }

  disposeAll(): void {
    for (const uploader of this.uploaders.values()) uploader.abort();
    this.uploaders.clear();
  }
}
