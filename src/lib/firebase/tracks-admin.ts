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
    mimeType: str('mimeType'),
    codecs: str('codecs'),
    extension: str('extension'),
    width: num('width'),
    height: num('height'),
    frameRate: num('frameRate'),
    audioSampleRate: nullableNum('audioSampleRate'),
    r2Key: str('r2Key'),
    uploadId: typeof data.uploadId === 'string' ? data.uploadId : null,
    partsUploaded: num('partsUploaded'),
    bytesUploaded: num('bytesUploaded'),
    startedAtServer: nullableNum('startedAtServer'),
    firstFrameAtServer: nullableNum('firstFrameAtServer'),
    endedAtServer: nullableNum('endedAtServer'),
    state: (typeof data.state === 'string' ? data.state : 'recording') as TrackState,
    error: typeof data.error === 'string' ? data.error : null,
  };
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
  const uploadId = await beginUpload(r2Key);

  const track: Omit<RecordingTrack, 'id'> = {
    sessionId: input.sessionId,
    roomId: input.roomId,
    hostUid: room.hostUid,
    participantUid: input.uid,
    displayName,
    mimeType: input.mimeType,
    codecs: input.codecs,
    extension: input.extension,
    width: input.width,
    height: input.height,
    frameRate: input.frameRate,
    audioSampleRate: input.audioSampleRate,
    r2Key,
    uploadId,
    partsUploaded: 0,
    bytesUploaded: 0,
    startedAtServer: session.startedAtServer,
    firstFrameAtServer: null,
    endedAtServer: null,
    state: 'recording',
    error: null,
  };

  await reference.set(
    { ...track, audioChannelCount: input.audioChannelCount },
    { merge: true },
  );
  return { id: input.trackId, ...track };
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

export async function markTrackComplete(
  sessionId: string,
  trackId: string,
  final: {
    bytesUploaded: number;
    partsUploaded: number;
    endedAtServer: number;
    measuredFrameRate: number | null;
    minFrameRate: number | null;
    resolutionDrifts: number;
  },
): Promise<void> {
  await trackRef(sessionId, trackId).update({
    ...final,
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
