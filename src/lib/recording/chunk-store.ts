import {
  openDB,
  type DBSchema,
  type IDBPDatabase,
  type IDBPTransaction,
  type StoreNames,
} from 'idb';
import { CAPTURE } from '@/lib/capture-config';
import type { SettingsDrift } from '@/lib/media/capture';
import type { ParticipantRecordingState, UploadState } from '@/lib/livekit/signals';
import {
  contiguousUploadedBytes,
  partsAreUniform,
  sliceRange,
  type ByteSource,
} from './slicing';

const DB_NAME = 'studio-recordings';
/**
 * v2 added byte offsets to chunks, which is what lets a part be cut at an
 * arbitrary byte rather than a chunk boundary.
 * v3 split "when the session started" from "when this segment started", which
 * a crash made into two different things. See the upgrade functions.
 */
const DB_VERSION = 4;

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
  readonly audioChannelCount: number | null;
  /**
   * Loudest sample the microphone produced during this session, in dBFS.
   *
   * Stored so the render report can say which tracks were recorded too quietly
   * without having to measure every file. A real session came back around
   * -50 LUFS and nothing recorded that it had happened.
   */
  readonly micPeakDb: number | null;
  /** Local wall clock when MediaRecorder.start() returned. */
  readonly startedAtEpoch: number;
  /**
   * The session's zero point in server time — the instant the countdown
   * counted down to, shared by everyone.
   *
   * Distinct from segmentStartedAtServer, and the distinction is the whole
   * point of a segment: after a crash, a participant rejoins and records again
   * against the same session origin but a much later segment start.
   */
  readonly sessionStartedAtServer: number | null;
  /** When THIS segment's recorder started, in server time. */
  readonly segmentStartedAtServer: number | null;
  /** First captured video frame, in server time. Preferred for placement. */
  readonly segmentFirstFrameAtServer: number | null;
  /** When this segment stopped, in server time. */
  readonly segmentEndedAtServer: number | null;
  /** The clock offset used for the three times above, and its error bound. */
  readonly clockOffsetMs: number | null;
  readonly clockUncertaintyMs: number | null;
  /** 0-based position among this participant's segments, assigned by the server. */
  readonly segmentIndex: number | null;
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
  /** Mid-recording resolution changes. A non-empty list means suspect footage. */
  readonly drifts: readonly SettingsDrift[];
  /** Average frame rate actually delivered, measured once per second. */
  readonly measuredFrameRate: number | null;
  /** Worst single reading, which is what dim light shows up as. */
  readonly minFrameRate: number | null;
  readonly error: string | null;
  /** True once the user has saved it to disk by hand. */
  readonly exported: boolean;

  // ─── Upload bookkeeping ───────────────────────────────────────────────────
  /** R2 object key, assigned by the server. Null until the upload is opened. */
  readonly r2Key: string | null;
  readonly uploadId: string | null;
  /**
   * Parts R2 has accepted, in order. This is the crash-recovery record: it
   * says which byte range of the stream is already safely uploaded, so a
   * reloaded tab resumes at the right byte rather than starting again.
   */
  readonly uploadedParts: readonly UploadedPart[];
  /** Contiguous bytes accepted from zero. Never a plain sum — see slicing.ts. */
  readonly uploadedBytes: number;
  readonly uploadState: UploadState;
  readonly uploadError: string | null;
  /** True once CompleteMultipartUpload has succeeded. */
  readonly uploadComplete: boolean;
  /**
   * The open multipart upload cannot be finished and must be abandoned and
   * reopened before anything else is sent.
   *
   * Set by the v2 migration for uploads written by the build that coalesced
   * whole chunks into variable-size parts: R2 rejects those at completion, so
   * resuming one would only reach the same dead end an hour later.
   */
  readonly uploadRestartRequired: boolean;
  /**
   * This recording predates uploading, so there is no upload to resume and no
   * way to know whether its session still exists. The person is asked what to
   * do with it rather than having it pushed at R2 automatically.
   */
  readonly needsUploadChoice: boolean;
}

export interface UploadedPart {
  /** S3 part number, 1-based and contiguous. */
  readonly partNumber: number;
  /** ETag exactly as R2 returned it, quotes included. */
  readonly etag: string;
  /** Offset of the part's first byte within the track's byte stream. */
  readonly byteOffset: number;
  readonly bytes: number;
}

export interface StoredChunk {
  readonly trackId: string;
  readonly index: number;
  readonly blob: Blob;
  readonly bytes: number;
  /**
   * Offset of this chunk's first byte within the track's byte stream.
   *
   * Assigned when the chunk is appended, from the bytes already written, so
   * the stream's addressing never depends on re-deriving it later. This is
   * what makes a part boundary inside a chunk possible.
   */
  readonly byteOffset: number;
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
    indexes: { 'by-track': string; 'by-track-offset': [string, number] };
  };
}

/**
 * v1 -> v2: give every chunk a byte offset, and quarantine uploads that can
 * never finish.
 *
 * Two things change for data already on disk:
 *
 * 1. Chunks get `byteOffset`, computed by walking each track's chunks in index
 *    order. Without it a part cannot be cut anywhere except a chunk boundary,
 *    which is precisely the bug this version fixes.
 *
 * 2. Any unfinished upload has its parts discarded. They were coalesced whole
 *    chunks, so they vary in size, and R2 refuses to complete an upload whose
 *    non-trailing parts differ in length. Resuming one would upload the rest
 *    of the recording and then fail at the last call. Instead the parts are
 *    dropped and the upload is marked for restart, which re-sends from byte
 *    zero with correct fixed-size parts. The recording itself is untouched:
 *    every chunk stays exactly where it was.
 *
 * Tracks recorded before uploading existed at all (no upload was ever opened)
 * are marked `needsUploadChoice` rather than restarted, because there is no
 * way to tell from here whether their session still exists server-side.
 */
/**
 * v2 -> v3: separate the session's start from the segment's start.
 *
 * Until now a track carried one `startedAtServer`, copied from the session.
 * That conflated two things a crash pulls apart: the moment the session began,
 * which every participant shares, and the moment this particular recorder
 * began, which after a rejoin is minutes later. Phase 5 needs both — the first
 * to place the segment, the second to know where it goes.
 *
 * Existing records keep their session origin and get null segment times. They
 * are pre-crash-handling single segments, so the render step can treat a null
 * segment start as "starts at the session origin", which is what they did.
 */
async function migrateToSegments(
  transaction: IDBPTransaction<StudioDB, ArrayLike<StoreNames<StudioDB>>, 'versionchange'>,
): Promise<void> {
  const trackStore = transaction.objectStore('tracks');
  const tracks = await trackStore.getAll();

  for (const track of tracks) {
    const legacy = track as LocalTrackRecord & { startedAtServer?: number | null };
    const sessionStartedAtServer = legacy.sessionStartedAtServer ?? legacy.startedAtServer ?? null;

    const migrated: LocalTrackRecord & { startedAtServer?: number | null } = {
      ...legacy,
      sessionStartedAtServer,
      segmentStartedAtServer: legacy.segmentStartedAtServer ?? null,
      segmentFirstFrameAtServer: legacy.segmentFirstFrameAtServer ?? null,
      segmentEndedAtServer: legacy.segmentEndedAtServer ?? null,
      clockOffsetMs: legacy.clockOffsetMs ?? null,
      clockUncertaintyMs: legacy.clockUncertaintyMs ?? null,
      segmentIndex: legacy.segmentIndex ?? null,
      audioChannelCount: legacy.audioChannelCount ?? null,
    };
    delete migrated.startedAtServer;
    await trackStore.put(migrated);
  }
}

async function migrateToByteOffsets(
  transaction: IDBPTransaction<StudioDB, ArrayLike<StoreNames<StudioDB>>, 'versionchange'>,
): Promise<void> {
  const chunkStore = transaction.objectStore('chunks');
  if (!chunkStore.indexNames.contains('by-track-offset')) {
    chunkStore.createIndex('by-track-offset', ['trackId', 'byteOffset']);
  }

  const trackStore = transaction.objectStore('tracks');
  const tracks = await trackStore.getAll();

  for (const track of tracks) {
    const chunks = await chunkStore.index('by-track').getAll(track.trackId);
    chunks.sort((a, b) => a.index - b.index);

    let offset = 0;
    let expectedIndex = 0;
    const missing: number[] = [];
    for (const chunk of chunks) {
      // Offsets are assigned densely over what is actually on disk, so the
      // byte stream is exactly what we hold. A gap in chunk indexes means a
      // write failed back when this was recorded: the file will have a seam in
      // the middle wherever that chunk should have been. Nothing here can fix
      // that, but it should not pass silently.
      while (expectedIndex < chunk.index) {
        missing.push(expectedIndex);
        expectedIndex += 1;
      }
      expectedIndex = chunk.index + 1;

      await chunkStore.put({ ...chunk, byteOffset: offset });
      offset += chunk.bytes;
    }
    if (missing.length > 0) {
      console.warn('[chunk-store] migrated a track with missing chunks', {
        trackId: track.trackId,
        missing,
      });
    }

    const hadUpload = typeof track.uploadId === 'string' && track.uploadId.length > 0;
    const finished = track.uploadComplete === true;

    const migrated: LocalTrackRecord = {
      ...track,
      // The walked total is authoritative: it is the byte stream we will now
      // address, so any earlier drift in the counter is corrected here.
      bytes: offset,
      uploadedParts: finished ? track.uploadedParts : [],
      uploadedBytes: finished ? track.uploadedBytes : 0,
      uploadState: finished ? track.uploadState : hadUpload ? 'idle' : track.uploadState,
      uploadRestartRequired: !finished && hadUpload,
      needsUploadChoice: !finished && !hadUpload && chunks.length > 0,
      uploadComplete: finished,
    };
    await trackStore.put(migrated);

    if (!finished && hadUpload) {
      console.info('[chunk-store] upload marked for restart by migration', {
        trackId: track.trackId,
        bytes: offset,
      });
    }
  }
}

/**
 * v4: tracks remember how loud their microphone was.
 *
 * Nothing measured it before, so existing tracks get null rather than a
 * guessed number — "not measured" and "measured as silent" must not look the
 * same to the render report.
 */
async function migrateToMicLevels(
  transaction: IDBPTransaction<StudioDB, ArrayLike<StoreNames<StudioDB>>, 'versionchange'>,
): Promise<void> {
  const trackStore = transaction.objectStore('tracks');
  const tracks = await trackStore.getAll();
  for (const track of tracks) {
    if (track.micPeakDb === undefined) {
      await trackStore.put({ ...track, micPeakDb: null });
    }
  }
}

let dbPromise: Promise<IDBPDatabase<StudioDB>> | null = null;

function db(): Promise<IDBPDatabase<StudioDB>> {
  dbPromise ??= openDB<StudioDB>(DB_NAME, DB_VERSION, {
    async upgrade(database, oldVersion, _newVersion, transaction) {
      if (oldVersion < 1) {
        const tracks = database.createObjectStore('tracks', { keyPath: 'trackId' });
        tracks.createIndex('by-session', 'sessionId');
        tracks.createIndex('by-state', 'state');

        const chunks = database.createObjectStore('chunks', { keyPath: ['trackId', 'index'] });
        chunks.createIndex('by-track', 'trackId');
      }

      if (oldVersion < 2) {
        await migrateToByteOffsets(transaction);
      }

      if (oldVersion < 3) {
        await migrateToSegments(transaction);
      }

      if (oldVersion < 4) {
        await migrateToMicLevels(transaction);
      }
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
 *
 * The chunk's byte offset is assigned here, inside the transaction, from the
 * track's current size. Doing it anywhere else would race: two chunks landing
 * concurrently could be handed the same offset, and the upload would then cut
 * a part out of the wrong place.
 */
export async function appendChunk(
  chunk: Omit<StoredChunk, 'byteOffset'>,
): Promise<void> {
  const database = await db();
  const transaction = database.transaction(['chunks', 'tracks'], 'readwrite');
  const trackStore = transaction.objectStore('tracks');
  const track = await trackStore.get(chunk.trackId);
  if (!track) {
    await transaction.done;
    throw new Error(`Cannot append a chunk to unknown track ${chunk.trackId}`);
  }

  await transaction.objectStore('chunks').put({ ...chunk, byteOffset: track.bytes });
  await trackStore.put({
    ...track,
    chunkCount: Math.max(track.chunkCount, chunk.index + 1),
    bytes: track.bytes + chunk.bytes,
  });
  await transaction.done;
}

/**
 * Read an arbitrary byte range of a track's stream.
 *
 * The range is addressed in bytes, not chunks, because part boundaries fall
 * wherever the fixed part size puts them — usually mid-chunk. The index on
 * [trackId, byteOffset] finds the chunk containing the first byte without
 * scanning the track, which matters once a long session holds thousands.
 *
 * A short result means chunks are missing. The caller must treat that as fatal
 * rather than upload a part with a hole in it: R2 would accept the bytes
 * happily and the finished file would be corrupt.
 */
export async function readByteRange(
  trackId: string,
  start: number,
  length: number,
): Promise<{ blob: Blob; bytes: number }> {
  if (length <= 0) return { blob: new Blob([]), bytes: 0 };

  const database = await db();
  const index = database.transaction('chunks').store.index('by-track-offset');

  // The chunk holding `start` is the last one beginning at or before it.
  const anchor = await index.openCursor(
    IDBKeyRange.bound([trackId, -1], [trackId, start]),
    'prev',
  );
  const origin = anchor?.value.byteOffset ?? 0;

  const end = start + length;
  const sources: ByteSource[] = [];
  let cursor = await index.openCursor(
    IDBKeyRange.bound([trackId, origin], [trackId, Number.MAX_SAFE_INTEGER]),
  );
  while (cursor) {
    const chunk = cursor.value;
    if (chunk.byteOffset >= end) break;
    sources.push({ byteOffset: chunk.byteOffset, bytes: chunk.bytes, blob: chunk.blob });
    cursor = await cursor.continue();
  }

  return sliceRange(sources, start, length);
}

/** Record an accepted part and advance the upload watermark atomically. */
export async function recordUploadedPart(
  trackId: string,
  part: UploadedPart,
): Promise<LocalTrackRecord | null> {
  const database = await db();
  const transaction = database.transaction('tracks', 'readwrite');
  const existing = await transaction.store.get(trackId);
  if (!existing) {
    await transaction.done;
    return null;
  }

  // Replacing by part number keeps this idempotent: a part that was PUT
  // successfully but whose bookkeeping did not land before a crash gets
  // re-uploaded under the same number, and the later write simply wins.
  const others = existing.uploadedParts.filter((entry) => entry.partNumber !== part.partNumber);
  const uploadedParts = [...others, part].sort((a, b) => a.partNumber - b.partNumber);

  const next: LocalTrackRecord = {
    ...existing,
    uploadedParts,
    // Contiguous from zero, not a sum: the resume point has to be a byte
    // offset we can genuinely continue from.
    uploadedBytes: contiguousUploadedBytes(uploadedParts),
    uploadState: 'uploading',
    uploadError: null,
  };
  await transaction.store.put(next);
  await transaction.done;
  return next;
}

/** The byte offset an upload should resume from: contiguous bytes accepted. */
export function uploadOffset(record: LocalTrackRecord): number {
  return contiguousUploadedBytes(record.uploadedParts);
}

/**
 * Whether this track's recorded parts could ever be completed.
 *
 * False means the upload has to be abandoned and restarted rather than
 * resumed. Two ways that happens:
 *
 * - The parts are not uniformly sized, which is what an older build wrote.
 *   R2 refuses to complete such an upload.
 *
 * - A short part was accepted somewhere other than the end of the stream, so
 *   the next part cannot start on a part boundary. Nothing can be appended to
 *   that upload without producing the uneven part list again, so it is a dead
 *   end even though every part in it is individually fine.
 */
export function uploadCanResume(record: LocalTrackRecord): boolean {
  const { partBytes } = CAPTURE.upload;
  if (!partsAreUniform(record.uploadedParts, partBytes)) return false;
  const offset = contiguousUploadedBytes(record.uploadedParts);
  return offset % partBytes === 0 || offset === record.bytes;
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
    .map(({ trackId: id, index, bytes, byteOffset, atEpoch, uploaded }) => ({
      trackId: id,
      index,
      bytes,
      byteOffset,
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

/**
 * Tracks worth showing in the UI: anything with chunks that is not fully dealt
 * with. Recordings awaiting an Upload-or-Discard decision are left out, since
 * they get their own list with their own buttons.
 */
export async function findRecoverableTracks(
  excludeTrackId?: string,
): Promise<LocalTrackRecord[]> {
  const all = await listTracks();
  return all.filter(
    (track) =>
      track.trackId !== excludeTrackId &&
      track.chunkCount > 0 &&
      !track.needsUploadChoice &&
      !(track.exported && track.uploadComplete),
  );
}

/**
 * Tracks with an unfinished upload, oldest first.
 *
 * This is the crash-recovery scan: anything here has chunks on disk that R2
 * has not accepted yet, whether because the tab died mid-session, because the
 * upload was still draining when it was closed, or because it failed.
 *
 * Failed uploads are included deliberately. Nearly every upload failure is a
 * network that went away, and a reload is exactly when it has usually come
 * back — leaving those out meant a failed track sat there forever while the
 * UI claimed it would resume.
 *
 * Tracks awaiting an explicit decision are excluded: see findUnclaimedTracks.
 */
export async function findPendingUploads(): Promise<LocalTrackRecord[]> {
  const all = await listTracks();
  return all
    .filter(
      (track) =>
        track.chunkCount > 0 && !track.uploadComplete && !track.needsUploadChoice,
    )
    .sort((a, b) => a.startedAtEpoch - b.startedAtEpoch);
}

/**
 * Recordings that predate uploading and have never had an upload opened.
 *
 * These cannot simply be resumed: their session may be long closed, in which
 * case the server will refuse to open an upload for them, and retrying that
 * on every page load would be noise. The person is offered Upload or Discard
 * instead, and until they choose, these are kept out of the resume scan so
 * they cannot make a healthy session look broken.
 */
export async function findUnclaimedTracks(): Promise<LocalTrackRecord[]> {
  const all = await listTracks();
  return all
    .filter((track) => track.needsUploadChoice && !track.uploadComplete && track.chunkCount > 0)
    .sort((a, b) => a.startedAtEpoch - b.startedAtEpoch);
}

/** Bytes still waiting to be uploaded for a track. */
export function pendingBytes(record: LocalTrackRecord): number {
  return Math.max(0, record.bytes - uploadOffset(record));
}

/**
 * Throw away an upload's bookkeeping so it restarts from byte zero.
 *
 * The chunks are left completely alone — this only forgets what R2 was told,
 * which is the whole point: the recording is good, the upload's framing was
 * not.
 */
export async function resetUploadProgress(
  trackId: string,
): Promise<LocalTrackRecord | null> {
  return updateTrack(trackId, {
    uploadedParts: [],
    uploadedBytes: 0,
    uploadId: null,
    uploadState: 'idle',
    uploadError: null,
    uploadRestartRequired: true,
  });
}
