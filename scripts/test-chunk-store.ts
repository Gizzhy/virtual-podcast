#!/usr/bin/env tsx
/**
 * Tests for the local chunk store, against a real IndexedDB implementation.
 *
 * These cover the parts that pure arithmetic tests cannot: the version-2
 * migration, byte offsets assigned inside the append transaction, and the
 * classification that decides which tracks the crash-recovery scan picks up.
 *
 * That classification is tested because it has now been wrong twice. First it
 * excluded failed uploads, so the tracks most in need of resuming were the
 * ones skipped. Then the scan ran before Firebase had restored the session,
 * marked the crashed track failed, and never looked again. Both were invisible
 * until someone force-quit a browser mid-session, which is a terrible way to
 * find out.
 *
 * Usage:  npm run test:store
 */
import 'fake-indexeddb/auto';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`${GREEN}PASS${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  } else {
    failed += 1;
    console.log(`${RED}FAIL${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  }
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Bytes that identify their own position, so a misread is detectable. */
function patternBytes(start: number, length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(length));
  for (let i = 0; i < length; i += 1) out[i] = (start + i) % 251;
  return out;
}

/**
 * Build a version-1 database by hand: the old schema, chunks with no byte
 * offset, and upload parts recorded as chunk ranges. This is what is sitting
 * on the testers' machines.
 */
async function seedVersion1(): Promise<void> {
  const open = indexedDB.open('studio-recordings', 1);
  open.onupgradeneeded = () => {
    const database = open.result;
    const tracks = database.createObjectStore('tracks', { keyPath: 'trackId' });
    tracks.createIndex('by-session', 'sessionId');
    tracks.createIndex('by-state', 'state');
    const chunks = database.createObjectStore('chunks', { keyPath: ['trackId', 'index'] });
    chunks.createIndex('by-track', 'trackId');
  };
  const database = await promisify(open);

  const baseTrack = {
    sessionId: 'session-1',
    roomId: 'room-1',
    participantUid: 'uid-1',
    displayName: 'Alex',
    mimeType: 'video/x-matroska;codecs=avc1,opus',
    codecs: 'avc1,opus',
    extension: 'mkv',
    width: 1280,
    height: 720,
    frameRate: 30,
    audioSampleRate: 48_000,
    startedAtEpoch: 1_700_000_000_000,
    startedAtServer: 1_700_000_000_000,
    firstFrameAtEpoch: null,
    endedAtEpoch: null,
    state: 'ready',
    drifts: [],
    measuredFrameRate: 29.9,
    minFrameRate: 24,
    error: null,
    exported: false,
    uploadState: 'uploading',
    uploadError: null,
  };

  const transaction = database.transaction(['tracks', 'chunks'], 'readwrite');
  const trackStore = transaction.objectStore('tracks');
  const chunkStore = transaction.objectStore('chunks');

  // 1. A crashed Phase 3 upload: variable-size parts, which R2 cannot complete.
  const unevenSizes = [300, 500, 400, 700];
  trackStore.put({
    ...baseTrack,
    trackId: 'uneven',
    startedAtEpoch: 1_700_000_000_001,
    chunkCount: unevenSizes.length,
    bytes: unevenSizes.reduce((a, b) => a + b, 0),
    r2Key: 'sessions/session-1/alex-uneven.mkv',
    uploadId: 'upload-uneven',
    uploadedParts: [
      { partNumber: 1, etag: '"a"', firstChunkIndex: 0, lastChunkIndex: 1, bytes: 800 },
      { partNumber: 2, etag: '"b"', firstChunkIndex: 2, lastChunkIndex: 2, bytes: 400 },
    ],
    uploadedBytes: 1_200,
    uploadComplete: false,
  });
  let offset = 0;
  for (const [index, size] of unevenSizes.entries()) {
    chunkStore.put({
      trackId: 'uneven',
      index,
      blob: new Blob([patternBytes(offset, size)]),
      bytes: size,
      atEpoch: 1,
      uploaded: false,
    });
    offset += size;
  }

  // 2. A Phase 2 recording: no upload was ever opened.
  trackStore.put({
    ...baseTrack,
    trackId: 'phase2',
    startedAtEpoch: 1_700_000_000_002,
    chunkCount: 2,
    bytes: 1_000,
    r2Key: null,
    uploadId: null,
    uploadedParts: [],
    uploadedBytes: 0,
    uploadState: 'idle',
    uploadComplete: false,
  });
  chunkStore.put({
    trackId: 'phase2',
    index: 0,
    blob: new Blob([patternBytes(0, 600)]),
    bytes: 600,
    atEpoch: 1,
    uploaded: false,
  });
  chunkStore.put({
    trackId: 'phase2',
    index: 1,
    blob: new Blob([patternBytes(600, 400)]),
    bytes: 400,
    atEpoch: 1,
    uploaded: false,
  });

  // 3. A finished upload, which must survive the migration untouched.
  trackStore.put({
    ...baseTrack,
    trackId: 'done',
    startedAtEpoch: 1_700_000_000_003,
    chunkCount: 1,
    bytes: 500,
    r2Key: 'sessions/session-1/alex-done.mkv',
    uploadId: 'upload-done',
    uploadedParts: [
      { partNumber: 1, etag: '"c"', firstChunkIndex: 0, lastChunkIndex: 0, bytes: 500 },
    ],
    uploadedBytes: 500,
    uploadState: 'complete',
    uploadComplete: true,
    exported: true,
  });
  chunkStore.put({
    trackId: 'done',
    index: 0,
    blob: new Blob([patternBytes(0, 500)]),
    bytes: 500,
    atEpoch: 1,
    uploaded: true,
  });

  await new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  database.close();
}

async function main(): Promise<void> {
  await seedVersion1();

  // Imported only now, so the module's first DB open triggers the migration.
  const store = await import('../src/lib/recording/chunk-store');
  const { CAPTURE } = await import('../src/lib/capture-config');
  const partBytes = CAPTURE.upload.partBytes;

  // ── Migration ────────────────────────────────────────────────────────────
  {
    const uneven = await store.getTrack('uneven');
    check(
      'migration: an uncompletable upload is marked for restart',
      uneven?.uploadRestartRequired === true && uneven.uploadedParts.length === 0,
      `restart=${uneven?.uploadRestartRequired} parts=${uneven?.uploadedParts.length}`,
    );
    check(
      'migration: its progress is reset to zero',
      uneven?.uploadedBytes === 0 && uneven.uploadState === 'idle',
    );
    check(
      'migration: it is not sent for an Upload-or-Discard decision',
      uneven?.needsUploadChoice === false,
    );
    check('migration: its byte total matches the chunks', uneven?.bytes === 1_900);
    // v4. "Never measured" must stay distinguishable from "measured as
    // silent", or the render report would accuse every old track of being
    // quiet.
    check(
      'migration: a track from before mic levels gets null, not a guessed number',
      uneven?.micPeakDb === null,
      String(uneven?.micPeakDb),
    );

    const phase2 = await store.getTrack('phase2');
    check(
      'migration: a pre-upload recording awaits a decision',
      phase2?.needsUploadChoice === true && phase2.uploadRestartRequired === false,
    );

    const done = await store.getTrack('done');
    check(
      'migration: a finished upload keeps its parts',
      done?.uploadComplete === true &&
        done.uploadedParts.length === 1 &&
        done.uploadedBytes === 500,
      `parts=${done?.uploadedParts.length} bytes=${done?.uploadedBytes}`,
    );
  }

  // ── Byte offsets were backfilled correctly ───────────────────────────────
  {
    const meta = await store.listChunkMeta('uneven');
    check(
      'migration: chunk byte offsets are the running total',
      meta.map((chunk) => chunk.byteOffset).join(',') === '0,300,800,1200',
      meta.map((chunk) => chunk.byteOffset).join(','),
    );

    // The real test of the backfill: read across the seams.
    const range = await store.readByteRange('uneven', 250, 700);
    const bytes = new Uint8Array(await range.blob.arrayBuffer());
    check(
      'migration: a range spanning three chunks reads the right bytes',
      range.bytes === 700 && bytes.every((value, i) => value === (250 + i) % 251),
      `read ${range.bytes} bytes`,
    );
  }

  // ── Classification: what the recovery scan picks up ──────────────────────
  {
    const pending = (await store.findPendingUploads()).map((track) => track.trackId);
    check(
      'scan: picks up the restartable track only',
      pending.join(',') === 'uneven',
      `[${pending.join(', ')}]`,
    );

    const unclaimed = (await store.findUnclaimedTracks()).map((track) => track.trackId);
    check('scan: the pre-upload recording is offered separately', unclaimed.join(',') === 'phase2');

    // A failed upload must be included: that regression is why this file exists.
    await store.updateTrack('uneven', { uploadState: 'failed', uploadError: 'Not signed in' });
    const afterFailure = (await store.findPendingUploads()).map((track) => track.trackId);
    check(
      'scan: a FAILED upload is still picked up',
      afterFailure.includes('uneven'),
      `[${afterFailure.join(', ')}]`,
    );

    await store.updateTrack('uneven', { uploadState: 'uploading', uploadError: null });
  }

  // ── Appending assigns offsets, and refuses an unknown track ─────────────
  {
    const live: Parameters<typeof store.putTrack>[0] = {
      trackId: 'live',
      sessionId: 'session-2',
      roomId: 'room-1',
      participantUid: 'uid-1',
      displayName: 'Alex',
      mimeType: 'video/x-matroska;codecs=avc1,opus',
      codecs: 'avc1,opus',
      extension: 'mkv',
      width: 1280,
      height: 720,
      frameRate: 30,
      audioSampleRate: 48_000,
      startedAtEpoch: 1_700_000_001_000,
      sessionStartedAtServer: null,
      segmentStartedAtServer: null,
      segmentFirstFrameAtServer: null,
      segmentEndedAtServer: null,
      clockOffsetMs: null,
      clockUncertaintyMs: null,
      micPeakDb: -12.5,
      segmentIndex: null,
      audioChannelCount: 1,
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
    await store.putTrack(live);

    const sizes = [1_111, 2_222, 3_333];
    let written = 0;
    for (const [index, size] of sizes.entries()) {
      await store.appendChunk({
        trackId: 'live',
        index,
        blob: new Blob([patternBytes(written, size)]),
        bytes: size,
        atEpoch: Date.now(),
        uploaded: false,
      });
      written += size;
    }

    const meta = await store.listChunkMeta('live');
    check(
      'append: offsets follow the bytes already written',
      meta.map((chunk) => chunk.byteOffset).join(',') === '0,1111,3333',
      meta.map((chunk) => chunk.byteOffset).join(','),
    );
    const record = await store.getTrack('live');
    check('append: the track total is the sum of its chunks', record?.bytes === written);

    // Read a range that starts and ends mid-chunk.
    const range = await store.readByteRange('live', 1_000, 2_500);
    const bytes = new Uint8Array(await range.blob.arrayBuffer());
    check(
      'append: a mid-chunk range reads the right bytes',
      range.bytes === 2_500 && bytes.every((value, i) => value === (1_000 + i) % 251),
    );

    let refused = false;
    try {
      await store.appendChunk({
        trackId: 'no-such-track',
        index: 0,
        blob: new Blob([patternBytes(0, 10)]),
        bytes: 10,
        atEpoch: Date.now(),
        uploaded: false,
      });
    } catch {
      refused = true;
    }
    check('append: a chunk for an unknown track is refused', refused);
  }

  // ── Part bookkeeping ─────────────────────────────────────────────────────
  {
    const etag = '"x"';
    await store.recordUploadedPart('live', { partNumber: 1, etag, byteOffset: 0, bytes: partBytes });
    let record = await store.getTrack('live');
    check(
      'parts: one part advances the offset',
      record !== undefined && store.uploadOffset(record) === partBytes,
    );

    // Out of order: part 3 cannot count while part 2 is missing.
    await store.recordUploadedPart('live', {
      partNumber: 3,
      etag,
      byteOffset: partBytes * 2,
      bytes: partBytes,
    });
    record = await store.getTrack('live');
    check(
      'parts: a gap stops the offset advancing',
      record !== undefined && store.uploadOffset(record) === partBytes,
      `offset=${record ? store.uploadOffset(record) : '?'}`,
    );

    await store.recordUploadedPart('live', {
      partNumber: 2,
      etag,
      byteOffset: partBytes,
      bytes: partBytes,
    });
    record = await store.getTrack('live');
    check(
      'parts: filling the gap advances past all three',
      record !== undefined && store.uploadOffset(record) === partBytes * 3,
    );

    // Re-recording the same part number must replace, not duplicate.
    await store.recordUploadedPart('live', {
      partNumber: 2,
      etag: '"y"',
      byteOffset: partBytes,
      bytes: partBytes,
    });
    record = await store.getTrack('live');
    check(
      'parts: re-uploading a part replaces it rather than duplicating',
      record?.uploadedParts.length === 3 &&
        record.uploadedParts.find((part) => part.partNumber === 2)?.etag === '"y"',
      `${record?.uploadedParts.length} parts`,
    );

    check(
      'parts: uniform parts can be resumed',
      record !== undefined && store.uploadCanResume(record),
    );
  }

  // ── A short part before the end is a dead end ────────────────────────────
  {
    await store.updateTrack('live', {
      uploadedParts: [
        { partNumber: 1, etag: '"a"', byteOffset: 0, bytes: partBytes },
        { partNumber: 2, etag: '"b"', byteOffset: partBytes, bytes: 1_000 },
      ],
      bytes: partBytes * 3,
    });
    const record = await store.getTrack('live');
    check(
      'resume: a short part before the end cannot be continued',
      record !== undefined && !store.uploadCanResume(record),
    );
  }

  // ── Discarding removes the chunks too ────────────────────────────────────
  {
    await store.deleteTrack('live');
    check('discard: the track is gone', (await store.getTrack('live')) === undefined);
    check('discard: its chunks are gone', (await store.listChunkMeta('live')).length === 0);
  }

  console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
  if (failed > 0) process.exit(1);
}

void main();
