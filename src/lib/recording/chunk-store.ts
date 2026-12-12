import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { SettingsDrift } from '@/lib/media/capture';
import type { ParticipantRecordingState } from '@/lib/livekit/signals';

const DB_NAME = 'studio-recordings';
const DB_VERSION = 1;

/**
 * A recording as this browser knows it.
 *
 * Every chunk is written here before anything else happens to it, so the disk
 * — not memory and not the network — is the first place a recording exists.
 * A tab that crashes mid-session leaves a complete, replayable record behind.
 */
export interface LocalTrackRecord {
  readonly trackId: string;
  readonly sessionId: string;
  readonly roomId: string;
  readonly participantUid: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly codecs: string;
  readonly extension: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly audioSampleRate: number | null;
  /** Local wall clock when MediaRecorder.start() returned. */
  readonly startedAtEpoch: number;
  /** Server time the session started, as broadcast by the host. */
  readonly startedAtServer: number | null;
  /**
   * Local wall clock of the first captured video frame, via
   * requestVideoFrameCallback. More precise than startedAtEpoch, because
   * start() returns before the encoder has seen a frame.
   */
  readonly firstFrameAtEpoch: number | null;
  readonly endedAtEpoch: number | null;
  readonly chunkCount: number;
  readonly bytes: number;
  readonly state: ParticipantRecordingState;
  /** Mid-recording capture changes. A non-empty list means suspect footage. */
  readonly drifts: readonly SettingsDrift[];
  readonly error: string | null;
  /** True once the user has saved it to disk (Phase 2) or uploaded it (Phase 3). */
  readonly exported: boolean;
}

export interface StoredChunk {
  readonly trackId: string;
  readonly index: number;
  readonly blob: Blob;
  readonly bytes: number;
  /** Local wall clock when ondataavailable fired. */
  readonly atEpoch: number;
  readonly uploaded: boolean;
}

interface StudioDB extends DBSchema {
  tracks: {
    key: string;
    value: LocalTrackRecord;
    indexes: { 'by-session': string; 'by-state': string };
  };
  chunks: {
    key: [string, number];
    value: StoredChunk;
    indexes: { 'by-track': string };
  };
}

let dbPromise: Promise<IDBPDatabase<StudioDB>> | null = null;

function db(): Promise<IDBPDatabase<StudioDB>> {
  dbPromise ??= openDB<StudioDB>(DB_NAME, DB_VERSION, {
    upgrade(database) {
      const tracks = database.createObjectStore('tracks', { keyPath: 'trackId' });
      tracks.createIndex('by-session', 'sessionId');
      tracks.createIndex('by-state', 'state');

      const chunks = database.createObjectStore('chunks', { keyPath: ['trackId', 'index'] });
      chunks.createIndex('by-track', 'trackId');
    },
    blocked() {
      console.warn('[chunk-store] another tab is holding an older database version open');
    },
    terminated() {
      console.error('[chunk-store] the database connection was terminated unexpectedly');
      dbPromise = null;
    },
  });
  return dbPromise;
}

/**
 * Ask the browser to treat our storage as persistent.
 *
 * Without this, IndexedDB lives in the "best effort" bucket, which Chrome may
 * evict under storage pressure — and the one moment we need the chunks is
 * after something went wrong. Chrome grants this silently for installed or
 * frequently-visited sites and may refuse otherwise; the return value tells us
 * which happened so the UI can warn.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  if (!navigator.storage?.persist) return false;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export interface StorageEstimate {
  readonly usageBytes: number;
  readonly quotaBytes: number;
  readonly persistent: boolean;
}

export async function storageEstimate(): Promise<StorageEstimate | null> {
  if (!navigator.storage?.estimate) return null;
  try {
    const estimate = await navigator.storage.estimate();
    const persistent = (await navigator.storage.persisted?.()) ?? false;
    return {
      usageBytes: estimate.usage ?? 0,
      quotaBytes: estimate.quota ?? 0,
      persistent,
    };
  } catch {
    return null;
  }
}

export async function putTrack(record: LocalTrackRecord): Promise<void> {
  await (await db()).put('tracks', record);
}

export async function getTrack(trackId: string): Promise<LocalTrackRecord | undefined> {
  return (await db()).get('tracks', trackId);
}

export async function updateTrack(
  trackId: string,
  patch: Partial<Omit<LocalTrackRecord, 'trackId'>>,
): Promise<LocalTrackRecord | null> {
  const database = await db();
  const transaction = database.transaction('tracks', 'readwrite');
  const existing = await transaction.store.get(trackId);
  if (!existing) {
    await transaction.done;
    return null;
  }
  const next: LocalTrackRecord = { ...existing, ...patch };
  await transaction.store.put(next);
  await transaction.done;
  return next;
}

export async function listTracks(): Promise<LocalTrackRecord[]> {
  const all = await (await db()).getAll('tracks');
  return all.sort((a, b) => b.startedAtEpoch - a.startedAtEpoch);
}

export async function listTracksBySession(sessionId: string): Promise<LocalTrackRecord[]> {
  return (await db()).getAllFromIndex('tracks', 'by-session', sessionId);
}

/**
 * Append one chunk. This is the write that must land before we do anything
 * else with the data, so it is deliberately a single awaited transaction.
 */
export async function appendChunk(chunk: StoredChunk): Promise<void> {
  const database = await db();
  const transaction = database.transaction(['chunks', 'tracks'], 'readwrite');
  await transaction.objectStore('chunks').put(chunk);

  const trackStore = transaction.objectStore('tracks');
  const track = await trackStore.get(chunk.trackId);
  if (track) {
    await trackStore.put({
      ...track,
      chunkCount: Math.max(track.chunkCount, chunk.index + 1),
      bytes: track.bytes + chunk.bytes,
    });
  }
  await transaction.done;
}

export async function chunkCount(trackId: string): Promise<number> {
  return (await db()).countFromIndex('chunks', 'by-track', trackId);
}

/** Chunk metadata without the blobs, for progress and recovery scans. */
export async function listChunkMeta(
  trackId: string,
): Promise<Array<Omit<StoredChunk, 'blob'>>> {
  const all = await (await db()).getAllFromIndex('chunks', 'by-track', trackId);
  return all
    .sort((a, b) => a.index - b.index)
    .map(({ trackId: id, index, bytes, atEpoch, uploaded }) => ({
      trackId: id,
      index,
      bytes,
      atEpoch,
      uploaded,
    }));
}

/**
 * Reassemble a track into one Blob, in chunk order.
 *
 * Concatenating MediaRecorder chunks is exactly how the format is meant to be
 * reassembled: the first chunk carries the container header and the rest are
 * clusters appended to it. Order matters absolutely, which is why chunks are
 * keyed by index rather than insertion time.
 */
export async function assembleTrack(trackId: string): Promise<Blob | null> {
  const database = await db();
  const track = await database.get('tracks', trackId);
  if (!track) return null;

  const chunks = await database.getAllFromIndex('chunks', 'by-track', trackId);
  if (chunks.length === 0) return null;

  chunks.sort((a, b) => a.index - b.index);

  const missing: number[] = [];
  for (let i = 0; i < chunks.length; i += 1) {
    if (chunks[i]?.index !== i) missing.push(i);
  }
  if (missing.length > 0) {
    console.warn('[chunk-store] chunk indexes are not contiguous', { trackId, missing });
  }

  return new Blob(
    chunks.map((chunk) => chunk.blob),
    { type: track.mimeType },
  );
}

export async function deleteTrack(trackId: string): Promise<void> {
  const database = await db();
  const transaction = database.transaction(['chunks', 'tracks'], 'readwrite');
  const chunkStore = transaction.objectStore('chunks');
  let cursor = await chunkStore.index('by-track').openCursor(trackId);
  while (cursor) {
    await cursor.delete();
    cursor = await cursor.continue();
  }
  await transaction.objectStore('tracks').delete(trackId);
  await transaction.done;
}

/** Tracks left behind by a crash or reload: never exported, not currently live. */
export async function findRecoverableTracks(
  excludeTrackId?: string,
): Promise<LocalTrackRecord[]> {
  const all = await listTracks();
  return all.filter(
    (track) =>
      track.trackId !== excludeTrackId && !track.exported && track.chunkCount > 0,
  );
}
