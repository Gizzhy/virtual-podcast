import {
  AbortMultipartUploadCommand,
  DeleteObjectsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { adminDb, ForbiddenError } from '@/lib/firebase/admin';
import { loadSession } from '@/lib/firebase/sessions-admin';
import { listSessionTracks } from '@/lib/firebase/tracks-admin';
import { r2Bucket, r2Client } from '@/lib/r2';
import {
  DELETE_BATCH_LIMIT,
  FIRESTORE_BATCH_LIMIT,
  isLiveState,
  isSessionObjectKey,
  partitionKeys,
  RECORDINGS_PREFIX,
  sessionIdFromKey,
  sessionObjectPrefix,
  type IncompleteUpload,
  type R2ObjectRef,
  type SessionDeletionPlan,
} from './cleanup';

/**
 * Deleting a session, everywhere it exists.
 *
 * One implementation for the cleanup script and for the Delete button, because
 * two would drift and the one that drifted would be the one that leaves 40 GB
 * of recordings in a bucket nobody looks at.
 *
 * Deliberately NOT a single transaction, because it cannot be: R2 and
 * Firestore have no shared commit. The order is chosen so that every
 * intermediate state is recoverable by running it again — storage first, then
 * the documents that point at storage. If it stops halfway the session
 * document is still there, still lists its tracks, and a second run finishes
 * the job. Deleting the documents first would leave objects nothing names.
 */

const SESSIONS = 'sessions';
const ROOMS = 'rooms';

export interface PlanOptions {
  /**
   * Refuse unless the session is hosted by this uid. Checked immediately after
   * the session document is read and before anything is listed, so an
   * unauthorized caller cannot use this to discover how big someone else's
   * session is.
   */
  readonly requireHostUid?: string;
  /**
   * Where `renders/` lives, when this is running from a terminal. Null on a
   * server, which has no render output to delete.
   */
  readonly renderRoot?: string | null;
}

async function listObjects(prefix: string): Promise<R2ObjectRef[]> {
  const client = r2Client();
  const Bucket = r2Bucket();
  const objects: R2ObjectRef[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const object of page.Contents ?? []) {
      if (object.Key) objects.push({ key: object.Key, bytes: object.Size ?? 0 });
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return objects;
}

/**
 * Multipart uploads under a prefix that were never completed or aborted.
 *
 * These are invisible to a normal listing and still cost storage, which is the
 * whole reason they are here: a participant whose browser died mid-upload
 * leaves parts behind, and deleting the objects of a session would not touch
 * them. The bucket lifecycle rule expires them eventually; this is the version
 * that happens now.
 *
 * Note the pagination markers — multipart listings page on two keys, not one.
 */
async function listIncompleteUploads(prefix: string): Promise<IncompleteUpload[]> {
  const client = r2Client();
  const Bucket = r2Bucket();
  const uploads: IncompleteUpload[] = [];
  let keyMarker: string | undefined;
  let uploadIdMarker: string | undefined;
  do {
    const page = await client.send(
      new ListMultipartUploadsCommand({
        Bucket,
        Prefix: prefix,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker,
      }),
    );
    for (const upload of page.Uploads ?? []) {
      if (!upload.Key || !upload.UploadId) continue;
      uploads.push({
        key: upload.Key,
        uploadId: upload.UploadId,
        startedAt: upload.Initiated ? upload.Initiated.getTime() : null,
      });
    }
    if (page.IsTruncated) {
      keyMarker = page.NextKeyMarker;
      uploadIdMarker = page.NextUploadIdMarker;
    } else {
      keyMarker = undefined;
      uploadIdMarker = undefined;
    }
  } while (keyMarker !== undefined || uploadIdMarker !== undefined);
  return uploads;
}

async function measureDirectory(
  directory: string,
): Promise<{ bytes: number; files: number } | null> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return null;
  }
  let bytes = 0;
  let files = 0;
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await measureDirectory(full);
      if (nested) {
        bytes += nested.bytes;
        files += nested.files;
      }
      continue;
    }
    const info = await stat(full).catch(() => null);
    if (info) {
      bytes += info.size;
      files += 1;
    }
  }
  return { bytes, files };
}

export async function planSessionDeletion(
  sessionId: string,
  options: PlanOptions = {},
): Promise<SessionDeletionPlan> {
  const session = await loadSession(sessionId);
  if (options.requireHostUid !== undefined && session.hostUid !== options.requireHostUid) {
    throw new ForbiddenError('Only the host can delete a session');
  }

  const prefix = sessionObjectPrefix(sessionId);
  const [tracks, objects, incompleteUploads] = await Promise.all([
    listSessionTracks(sessionId),
    listObjects(prefix),
    listIncompleteUploads(prefix),
  ]);

  // Track documents carry the key their upload went to. The server built every
  // one of them, so they are all under this prefix — but this is the one place
  // that would notice if that ever stopped being true, and it reports such a
  // key instead of deleting it.
  const named = tracks.map((track) => track.r2Key).filter((key) => key.length > 0);
  const { foreign } = partitionKeys(named, sessionId);

  const room = session.roomId
    ? await adminDb().collection(ROOMS).doc(session.roomId).get()
    : null;
  const clearsRoomActiveSession = room?.get('activeSessionId') === sessionId;

  let renderDir: string | null = null;
  let renderBytes = 0;
  let renderFiles = 0;
  if (options.renderRoot) {
    const candidate = path.join(options.renderRoot, sessionId);
    const measured = await measureDirectory(candidate);
    if (measured) {
      renderDir = candidate;
      renderBytes = measured.bytes;
      renderFiles = measured.files;
    }
  }

  return {
    sessionId,
    hostUid: session.hostUid,
    roomId: session.roomId,
    state: session.state,
    createdAtServer: session.createdAtServer,
    startedAtServer: session.startedAtServer,
    participants: session.participantUids.length,
    objects,
    bytes: objects.reduce((total, object) => total + object.bytes, 0),
    trackDocs: tracks.length,
    incompleteUploads,
    foreignKeys: [...new Set(foreign)],
    renderDir,
    renderBytes,
    renderFiles,
    clearsRoomActiveSession,
    live: isLiveState(session.state),
  };
}

export interface DeletionResult {
  readonly sessionId: string;
  readonly objectsDeleted: number;
  readonly bytesDeleted: number;
  readonly uploadsAborted: number;
  readonly trackDocsDeleted: number;
  readonly renderDirDeleted: string | null;
  readonly roomCleared: boolean;
  readonly skippedKeys: readonly string[];
}

/**
 * Carry out a plan.
 *
 * Re-checks every key against the session's own prefix immediately before the
 * delete call, rather than trusting that the listing it came from was scoped
 * correctly. That check is the thing standing between this function and a
 * backdrop — `backdrops/<hostUid>/…` is reusable across sessions, so losing one
 * is not recoverable by re-rendering — and it costs a string comparison.
 */
export async function executeSessionDeletion(
  plan: SessionDeletionPlan,
  options: { readonly force?: boolean } = {},
): Promise<DeletionResult> {
  if (plan.live && options.force !== true) {
    throw new ForbiddenError(
      'That session is still recording. Stop it first, or pass --force if you are sure.',
    );
  }

  const client = r2Client();
  const Bucket = r2Bucket();
  const skipped: string[] = [];

  // Abort open uploads BEFORE deleting objects. A part that lands after the
  // objects are gone would resurrect the prefix, and the run would report a
  // clean session that is not clean.
  let uploadsAborted = 0;
  for (const upload of plan.incompleteUploads) {
    if (!isSessionObjectKey(upload.key, plan.sessionId)) {
      skipped.push(upload.key);
      continue;
    }
    await client.send(
      new AbortMultipartUploadCommand({ Bucket, Key: upload.key, UploadId: upload.uploadId }),
    );
    uploadsAborted += 1;
  }

  const deletable: R2ObjectRef[] = [];
  for (const object of plan.objects) {
    if (isSessionObjectKey(object.key, plan.sessionId)) deletable.push(object);
    else skipped.push(object.key);
  }

  for (let index = 0; index < deletable.length; index += DELETE_BATCH_LIMIT) {
    const batch = deletable.slice(index, index + DELETE_BATCH_LIMIT);
    await client.send(
      new DeleteObjectsCommand({
        Bucket,
        Delete: { Objects: batch.map((object) => ({ Key: object.key })) },
      }),
    );
  }

  // Firestore second: while these documents exist, a repeat run finds the
  // session again and can finish anything that failed above.
  const db = adminDb();
  const tracksRef = db.collection(SESSIONS).doc(plan.sessionId).collection('tracks');
  let trackDocsDeleted = 0;
  for (;;) {
    const page = await tracksRef.limit(FIRESTORE_BATCH_LIMIT).get();
    if (page.empty) break;
    const batch = db.batch();
    for (const document of page.docs) batch.delete(document.ref);
    await batch.commit();
    trackDocsDeleted += page.size;
    if (page.size < FIRESTORE_BATCH_LIMIT) break;
  }

  if (plan.clearsRoomActiveSession && plan.roomId) {
    // Only if it still points here. The host may have started another session
    // between the plan and now, and clearing that would strand a live
    // recording's participants.
    await db.runTransaction(async (transaction) => {
      const roomRef = db.collection(ROOMS).doc(plan.roomId);
      const snapshot = await transaction.get(roomRef);
      if (snapshot.exists && snapshot.get('activeSessionId') === plan.sessionId) {
        transaction.update(roomRef, { activeSessionId: null });
      }
    });
  }

  await db.collection(SESSIONS).doc(plan.sessionId).delete();

  let renderDirDeleted: string | null = null;
  if (plan.renderDir) {
    await rm(plan.renderDir, { recursive: true, force: true });
    renderDirDeleted = plan.renderDir;
  }

  return {
    sessionId: plan.sessionId,
    objectsDeleted: deletable.length,
    bytesDeleted: deletable.reduce((total, object) => total + object.bytes, 0),
    uploadsAborted,
    trackDocsDeleted,
    renderDirDeleted,
    roomCleared: plan.clearsRoomActiveSession,
    skippedKeys: skipped,
  };
}

/**
 * Recording prefixes in the bucket with no session document behind them.
 *
 * These are what is left when a session document was deleted without its
 * objects — by an earlier, cruder cleanup, or by hand in the Firebase console.
 * Nothing records who hosted them any more, which is why the script reports
 * them separately and only deletes them when asked outright.
 */
export async function findOrphanPrefixes(
  knownSessionIds: ReadonlySet<string>,
): Promise<{ readonly sessionId: string; readonly objects: number; readonly bytes: number }[]> {
  const client = r2Client();
  const Bucket = r2Bucket();
  const sizes = new Map<string, { objects: number; bytes: number }>();
  let token: string | undefined;

  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket,
        Prefix: RECORDINGS_PREFIX,
        ContinuationToken: token,
      }),
    );
    for (const object of page.Contents ?? []) {
      if (!object.Key) continue;
      const sessionId = sessionIdFromKey(object.Key);
      if (!sessionId || knownSessionIds.has(sessionId)) continue;
      const current = sizes.get(sessionId) ?? { objects: 0, bytes: 0 };
      sizes.set(sessionId, {
        objects: current.objects + 1,
        bytes: current.bytes + (object.Size ?? 0),
      });
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);

  return [...sizes.entries()]
    .map(([sessionId, counts]) => ({ sessionId, ...counts }))
    .sort((left, right) => right.bytes - left.bytes);
}

/** Delete one orphaned prefix, objects and leftover uploads and nothing else. */
export async function deleteOrphanPrefix(sessionId: string): Promise<{
  readonly objects: number;
  readonly bytes: number;
  readonly uploadsAborted: number;
}> {
  const prefix = sessionObjectPrefix(sessionId);
  const client = r2Client();
  const Bucket = r2Bucket();

  const uploads = await listIncompleteUploads(prefix);
  let uploadsAborted = 0;
  for (const upload of uploads) {
    if (!isSessionObjectKey(upload.key, sessionId)) continue;
    await client.send(
      new AbortMultipartUploadCommand({ Bucket, Key: upload.key, UploadId: upload.uploadId }),
    );
    uploadsAborted += 1;
  }

  const objects = (await listObjects(prefix)).filter((object) =>
    isSessionObjectKey(object.key, sessionId),
  );
  for (let index = 0; index < objects.length; index += DELETE_BATCH_LIMIT) {
    const batch = objects.slice(index, index + DELETE_BATCH_LIMIT);
    await client.send(
      new DeleteObjectsCommand({
        Bucket,
        Delete: { Objects: batch.map((object) => ({ Key: object.key })) },
      }),
    );
  }

  return {
    objects: objects.length,
    bytes: objects.reduce((total, object) => total + object.bytes, 0),
    uploadsAborted,
  };
}
