import {
  collection,
  doc,
  query,
  where,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
  type Query,
} from 'firebase/firestore';
import { parseRenderSettings } from '@/lib/render/settings';
import type {
  BackdropAsset,
  RecordingTrack,
  RoomParticipant,
  Room,
  Session,
  SessionState,
  TrackState,
} from '@/types';

/**
 * Firestore paths in one place. Session and track documents are written only by
 * the server (Admin SDK), so the client-side helpers here cover rooms and
 * participants; later phases read sessions through typed converters in this
 * same module.
 */
export const paths = {
  rooms: 'rooms',
  participants: (roomId: string) => `rooms/${roomId}/participants`,
  sessions: 'sessions',
  tracks: (sessionId: string) => `sessions/${sessionId}/tracks`,
  transcript: (sessionId: string) => `sessions/${sessionId}/transcript`,
  backdrops: 'backdrops',
} as const;

/**
 * The editable transcript: one document at a known id, so the page reads it
 * with `get` and no `list` rule is involved. See transcripts-admin.ts.
 */
export function transcriptDoc(db: Firestore, sessionId: string): DocumentReference {
  return doc(db, paths.transcript(sessionId), 'current');
}

export function roomsCollection(db: Firestore): CollectionReference {
  return collection(db, paths.rooms);
}

export function roomDoc(db: Firestore, roomId: string): DocumentReference {
  return doc(db, paths.rooms, roomId);
}

export function participantsCollection(db: Firestore, roomId: string): CollectionReference {
  return collection(db, paths.participants(roomId));
}

export function participantDoc(
  db: Firestore,
  roomId: string,
  uid: string,
): DocumentReference {
  return doc(db, paths.participants(roomId), uid);
}

/** Runtime narrowing for the loosely-typed Firestore payloads we read back. */
export function asRoom(id: string, data: Record<string, unknown>): Room {
  return {
    id,
    hostUid: typeof data.hostUid === 'string' ? data.hostUid : '',
    name: typeof data.name === 'string' ? data.name : 'Untitled room',
    createdAt: (data.createdAt ?? null) as Room['createdAt'],
    activeSessionId: typeof data.activeSessionId === 'string' ? data.activeSessionId : null,
  };
}

export function asParticipant(uid: string, data: Record<string, unknown>): RoomParticipant {
  return {
    uid,
    displayName: typeof data.displayName === 'string' ? data.displayName : 'Guest',
    role: data.role === 'host' ? 'host' : 'guest',
    joinedAt: (data.joinedAt ?? null) as RoomParticipant['joinedAt'],
    lastSeenAt: (data.lastSeenAt ?? null) as RoomParticipant['lastSeenAt'],
    capture: (data.capture ?? null) as RoomParticipant['capture'],
  };
}

/** Runtime narrowing for a session document read on the client. */
export function asSession(id: string, data: Record<string, unknown>): Session {
  const num = (key: string): number | null =>
    typeof data[key] === 'number' ? (data[key] as number) : null;
  return {
    id,
    roomId: typeof data.roomId === 'string' ? data.roomId : '',
    hostUid: typeof data.hostUid === 'string' ? data.hostUid : '',
    participantUids: Array.isArray(data.participantUids)
      ? (data.participantUids as unknown[]).filter((v): v is string => typeof v === 'string')
      : [],
    state: (typeof data.state === 'string' ? data.state : 'idle') as SessionState,
    createdAtServer: num('createdAtServer') ?? 0,
    startedAtServer: num('startedAtServer'),
    stoppedAtServer: num('stoppedAtServer'),
    // Lenient on purpose: a settings document the client cannot read should
    // cost the defaults, not a sessions page that fails to load.
    renderSettings:
      data.renderSettings === undefined || data.renderSettings === null
        ? null
        : parseRenderSettings(data.renderSettings).settings,
  };
}

/**
 * Every track in one session, as the HOST may query them.
 *
 * The `where` is not a filter, it is the authorization.
 *
 * The rule is `allow list: if resource.data.hostUid == request.auth.uid`, and
 * Firestore refuses a list whose query does not *guarantee* that condition —
 * it will not run the query and filter afterwards, because doing so would
 * leak the existence of documents you may not read. A bare
 * `getDocs(collection(db, 'sessions/<id>/tracks'))` is therefore denied
 * outright, even for the host, and even when the collection is empty. That is
 * exactly what broke the sessions page: the query had been written as if the
 * rules filtered, and it failed as a whole the moment the strict rules went
 * live.
 *
 * So the query lives here, once, instead of being spelled out at each call
 * site. Two pages need it and a third will; the next one must not have to
 * rediscover why the filter is there.
 *
 * Every track document carries `hostUid`, denormalized by the server when the
 * upload is created, so this filter never hides a segment — a track without it
 * could not be read by anybody and would be invisible either way.
 */
export function sessionTracksQuery(
  db: Firestore,
  sessionId: string,
  hostUid: string,
): Query {
  return query(collection(db, paths.tracks(sessionId)), where('hostUid', '==', hostUid));
}

export function backdropsCollection(db: Firestore): CollectionReference {
  return collection(db, paths.backdrops);
}

export function asBackdropAsset(id: string, data: Record<string, unknown>): BackdropAsset {
  const str = (key: string): string => (typeof data[key] === 'string' ? (data[key] as string) : '');
  const nullableNum = (key: string): number | null =>
    typeof data[key] === 'number' ? (data[key] as number) : null;
  return {
    id,
    hostUid: str('hostUid'),
    name: str('name') || 'Backdrop',
    r2Key: str('r2Key'),
    contentType: str('contentType'),
    bytes: typeof data.bytes === 'number' ? data.bytes : 0,
    width: nullableNum('width'),
    height: nullableNum('height'),
    createdAtServer: typeof data.createdAtServer === 'number' ? data.createdAtServer : 0,
    state: data.state === 'ready' ? 'ready' : 'pending',
  };
}

/**
 * Runtime narrowing for a track document read on the client.
 *
 * Fields added in later phases default rather than throw, so a session
 * recorded before segments existed still renders — as one segment starting at
 * the session origin, which is what it was.
 */
export function asRecordingTrack(id: string, data: Record<string, unknown>): RecordingTrack {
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
    displayName: str('displayName') || 'Guest',
    segmentIndex: num('segmentIndex'),
    mimeType: str('mimeType'),
    codecs: str('codecs'),
    extension: str('extension') || 'bin',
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
