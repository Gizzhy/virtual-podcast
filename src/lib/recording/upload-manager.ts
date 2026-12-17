import { findPendingUploads, getTrack, type LocalTrackRecord } from './chunk-store';
import { TrackUploader, type UploadProgress } from './uploader';

/**
 * Owns one uploader per track and handles crash recovery.
 *
 * Recovery is the reason this exists as a separate object from the recorder:
 * on load it scans IndexedDB for tracks whose chunks R2 has not accepted yet,
 * and resumes them without anybody pressing anything. A tab that died during
 * last night's session finishes its upload the next time the page is opened.
 */
export class UploadManager {
  private readonly uploaders = new Map<string, TrackUploader>();
  private readonly progress = new Map<string, UploadProgress>();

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

  /** Begin uploading a track that is recording now. */
  async begin(trackId: string): Promise<void> {
    await this.uploaderFor(trackId).start();
  }

  /** New chunks are on disk for this track. */
  notify(trackId: string): void {
    this.uploaders.get(trackId)?.notify();
  }

  /** The recorder stopped: flush the tail and complete the multipart upload. */
  async finish(trackId: string): Promise<void> {
    const uploader = this.uploaders.get(trackId);
    if (!uploader) return;
    await uploader.finish();
  }

  abort(trackId: string): void {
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
  async resumePending(excludeTrackId?: string): Promise<LocalTrackRecord[]> {
    const pending = (await findPendingUploads()).filter(
      (track) => track.trackId !== excludeTrackId,
    );
    if (pending.length === 0) return [];

    console.info(
      '[uploads] resuming',
      pending.map((track) => ({
        trackId: track.trackId,
        pending: track.bytes - track.uploadedBytes,
      })),
    );

    for (const track of pending) {
      const uploader = this.uploaderFor(track.trackId);
      await uploader.start();
      // Not awaited as a group: a slow resume must not block the UI, and each
      // uploader reports its own progress as it goes.
      void uploader.finish().catch((cause: unknown) => {
        console.warn('[uploads] resume failed', track.trackId, cause);
      });
    }
    return pending;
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
