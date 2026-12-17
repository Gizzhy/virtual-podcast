import { adminDb, ForbiddenError, NotFoundError } from './admin';
import { loadSession, requireParticipant } from './sessions-admin';
import { sanitizeDisplayName } from '@/lib/ids';
import type { RecordingTrack, TrackState } from '@/types';

const SESSIONS = 'sessions';
const TRACKS = 'tracks';

function trackRef(sessionId: string, trackId: string) {
  return adminDb().collection(SESSIONS).doc(sessionId).collection(TRACKS).doc(trackId);
}

export interface CreateTrackInput {
  readonly roomId: string;
  readonly sessionId: string;
  readonly trackId: string;
  readonly uid: string;
  readonly mimeType: string;
  readonly codecs: string;
  readonly extension: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly audioSampleRate: number | null;
  readonly audioChannelCount: number | null;
  readonly micPeakDb: number | null;
  /** Segment timing, converted client-side from the measured clock offset. */
  readonly startedAtServer: number | null;
  readonly firstFrameAtServer: number | null;
  readonly clockOffsetMs: number | null;
  readonly clockUncertaintyMs: number | null;
}

export interface TrackAuthorization {
  readonly track: RecordingTrack;
}

function asTrack(id: string, data: Record<string, unknown>): RecordingTrack {
  const str = (key: string): string => (typeof data[key] === 'string' ? (data[key] as string) : '');
  const num = (key: string): number => (typeof data[key] === 'number' ? (data[key] as number) : 0);
  const nullableNum = (key: string): number | null =>
    typeof data[key] === 'number' ? (data[key] as number) : null;

  return {
    id,
    sessionId: str('sessionId'),
    roomId: str('roomId'),
    hostUid: str('hostUid'),
    participantUid: str('participantUid'),
    displayName: str('displayName'),
    segmentIndex: num('segmentIndex'),
    mimeType: str('mimeType'),
    codecs: str('codecs'),
    extension: str('extension'),
    width: num('width'),
    height: num('height'),
    frameRate: num('frameRate'),
    audioSampleRate: nullableNum('audioSampleRate'),
    audioChannelCount: nullableNum('audioChannelCount'),
    micPeakDb: nullableNum('micPeakDb'),
    r2Key: str('r2Key'),
    uploadId: typeof data.uploadId === 'string' ? data.uploadId : null,
    partsUploaded: num('partsUploaded'),
    bytesUploaded: num('bytesUploaded'),
    sessionStartedAtServer: nullableNum('sessionStartedAtServer'),
    startedAtServer: nullableNum('startedAtServer'),
    firstFrameAtServer: nullableNum('firstFrameAtServer'),
    endedAtServer: nullableNum('endedAtServer'),
    durationMs: nullableNum('durationMs'),
    clockOffsetMs: nullableNum('clockOffsetMs'),
    clockUncertaintyMs: nullableNum('clockUncertaintyMs'),
    measuredFrameRate: nullableNum('measuredFrameRate'),
    minFrameRate: nullableNum('minFrameRate'),
    resolutionDrifts: num('resolutionDrifts'),
    state: (typeof data.state === 'string' ? data.state : 'recording') as TrackState,
    error: typeof data.error === 'string' ? data.error : null,
  };
}

/**
 * The next segment index for this participant in this session.
 *
 * Counted from the documents that exist rather than held in a counter, so it
 * stays correct however a segment came to be — a crash, a reconnect, or a
 * deliberate restart. Ordering by this index rather than by timestamp means a
 * participant whose clock is badly wrong still gets their segments in the
 * order they were actually recorded.
 */
async function nextSegmentIndex(sessionId: string, uid: string): Promise<number> {
  const existing = await adminDb()
    .collection(SESSIONS)
    .doc(sessionId)
    .collection(TRACKS)
    .where('participantUid', '==', uid)
    .get();
  return existing.size;
}

/**
 * Create (or return) the Firestore record for one participant's track.
 *
 * This document is the authorization record for every later upload call: it
 * binds a trackId to one uid, one session and one object key. Nothing after
 * this point takes a key from the client.
 *
 * Idempotent, because a resumed upload after a crash calls it again with the
 * same trackId and must get the same key and uploadId back rather than a
 * second multipart upload.
 */
export async function createOrGetTrack(
  input: CreateTrackInput,
  makeKey: (displayName: string) => string,
  beginUpload: (key: string) => Promise<string>,
  options: { restart?: boolean; abortUpload?: (key: string, uploadId: string) => Promise<void> } = {},
): Promise<RecordingTrack> {
  const room = await requireParticipant(input.roomId, input.uid);
  const session = await loadSession(input.sessionId);
  if (session.roomId !== input.roomId) {
    throw new ForbiddenError('That session does not belong to this room');
  }

  const reference = trackRef(input.sessionId, input.trackId);
  const existing = await reference.get();
  if (existing.exists) {
    const track = asTrack(existing.id, existing.data() ?? {});
    if (track.participantUid !== input.uid) {
      throw new ForbiddenError('That track belongs to another participant');
    }
    if (track.state === 'complete') {
      throw new ForbiddenError('That track has already been uploaded');
    }
    if (track.uploadId && !options.restart) return track;

    // A restart abandons the open upload before opening another, so its parts
    // stop costing storage immediately rather than waiting a week for the
    // bucket lifecycle rule. A failure here is not fatal: the lifecycle rule
    // is the backstop, and refusing to restart would leave the participant
    // with no way forward at all.
    if (track.uploadId && options.abortUpload) {
      await options
        .abortUpload(track.r2Key, track.uploadId)
        .catch((cause: unknown) =>
          console.warn('[tracks] could not abort the previous upload', input.trackId, cause),
        );
    }
  }

  const participant = await adminDb()
    .collection('rooms')
    .doc(input.roomId)
    .collection('participants')
    .doc(input.uid)
    .get();
  const displayName = sanitizeDisplayName(
    typeof participant.get('displayName') === 'string'
      ? (participant.get('displayName') as string)
      : 'Guest',
  );

  const r2Key = makeKey(displayName);
  // The segment index is fixed on first creation and kept across a restart: a
  // restarted upload is the same segment of the same recording, re-sent.
  const segmentIndex = existing.exists
    ? asTrack(existing.id, existing.data() ?? {}).segmentIndex
    : await nextSegmentIndex(input.sessionId, input.uid);
  const uploadId = await beginUpload(r2Key);

  const track: Omit<RecordingTrack, 'id'> = {
    sessionId: input.sessionId,
    roomId: input.roomId,
    hostUid: room.hostUid,
    participantUid: input.uid,
    displayName,
    segmentIndex,
    mimeType: input.mimeType,
    codecs: input.codecs,
    extension: input.extension,
    width: input.width,
    height: input.height,
    frameRate: input.frameRate,
    audioSampleRate: input.audioSampleRate,
    audioChannelCount: input.audioChannelCount,
    micPeakDb: input.micPeakDb,
    r2Key,
    uploadId,
    partsUploaded: 0,
    bytesUploaded: 0,
    sessionStartedAtServer: session.startedAtServer,
    startedAtServer: input.startedAtServer,
    firstFrameAtServer: input.firstFrameAtServer,
    endedAtServer: null,
    durationMs: null,
    clockOffsetMs: input.clockOffsetMs,
    clockUncertaintyMs: input.clockUncertaintyMs,
    measuredFrameRate: null,
    minFrameRate: null,
    resolutionDrifts: 0,
    state: 'recording',
    error: null,
  };

  await reference.set(track, { merge: true });
  console.info('[tracks] segment opened', {
    sessionId: input.sessionId,
    trackId: input.trackId,
    participantUid: input.uid,
    segmentIndex,
    startedAtServer: input.startedAtServer,
    offsetIntoSessionMs:
      input.startedAtServer !== null && session.startedAtServer !== null
        ? input.startedAtServer - session.startedAtServer
        : null,
  });
  return { id: input.trackId, ...track };
}

/**
 * Every segment of a session, for the render script.
 *
 * Server-side and unauthenticated by design: this runs from a terminal with
 * service-account credentials, not on behalf of a browser, so there is no uid
 * to authorize against. The routes that serve browsers all go through
 * requireOwnedTrack or requireReadableTrack instead.
 */
export async function listSessionTracks(sessionId: string): Promise<RecordingTrack[]> {
  const snapshot = await adminDb()
    .collection(SESSIONS)
    .doc(sessionId)
    .collection(TRACKS)
    .get();
  return snapshot.docs.map((document) => asTrack(document.id, document.data() ?? {}));
}

/**
 * Load a track and prove the caller owns it.
 *
 * Every upload route goes through here, which is what stops a participant from
 * presigning parts against someone else's object key.
 */
export async function requireOwnedTrack(
  sessionId: string,
  trackId: string,
  uid: string,
): Promise<RecordingTrack> {
  const snapshot = await trackRef(sessionId, trackId).get();
  if (!snapshot.exists) throw new NotFoundError('That track does not exist');
  const track = asTrack(snapshot.id, snapshot.data() ?? {});
  if (track.participantUid !== uid) {
    throw new ForbiddenError('That track belongs to another participant');
  }
  return track;
}

/**
 * Load a track that the caller is allowed to READ.
 *
 * Wider than requireOwnedTrack deliberately: the host assembles the finished
 * video, so they must be able to fetch everyone's segments, while a
 * participant may only ever reach their own. Writing is still owner-only —
 * nothing here grants the host the ability to alter someone else's upload.
 */
export async function requireReadableTrack(
  sessionId: string,
  trackId: string,
  uid: string,
): Promise<RecordingTrack> {
  const snapshot = await trackRef(sessionId, trackId).get();
  if (!snapshot.exists) throw new NotFoundError('That track does not exist');
  const track = asTrack(snapshot.id, snapshot.data() ?? {});
  if (track.participantUid !== uid && track.hostUid !== uid) {
    throw new ForbiddenError('That track belongs to another session');
  }
  return track;
}

export async function updateTrackProgress(
  sessionId: string,
  trackId: string,
  progress: { partsUploaded: number; bytesUploaded: number },
): Promise<void> {
  await trackRef(sessionId, trackId).update({
    partsUploaded: progress.partsUploaded,
    bytesUploaded: progress.bytesUploaded,
    state: 'uploading' satisfies TrackState,
  });
}

/**
 * Finish a segment: the object is in R2 and these are its final facts.
 *
 * `endedAtServer` is when RECORDING stopped, not when the upload finished.
 * Those can be minutes apart — a backlog draining after a Wi-Fi drop, or a
 * crashed track resumed the next day — and using the upload time would put the
 * segment's end far beyond where the picture actually stops, which the render
 * step would faithfully reproduce as a long freeze.
 */
export async function markTrackComplete(
  sessionId: string,
  trackId: string,
  final: {
    bytesUploaded: number;
    partsUploaded: number;
    startedAtServer: number | null;
    firstFrameAtServer: number | null;
    endedAtServer: number | null;
    measuredFrameRate: number | null;
    minFrameRate: number | null;
    resolutionDrifts: number;
  },
): Promise<void> {
  const startedAtServer = final.firstFrameAtServer ?? final.startedAtServer;
  const durationMs =
    startedAtServer !== null && final.endedAtServer !== null
      ? Math.max(0, final.endedAtServer - startedAtServer)
      : null;

  await trackRef(sessionId, trackId).update({
    ...final,
    durationMs,
    uploadedAtServer: Date.now(),
    state: 'complete' satisfies TrackState,
    error: null,
  });
}

export async function markTrackFailed(
  sessionId: string,
  trackId: string,
  message: string,
): Promise<void> {
  await trackRef(sessionId, trackId).update({
    state: 'failed' satisfies TrackState,
    error: message.slice(0, 500),
  });
}
