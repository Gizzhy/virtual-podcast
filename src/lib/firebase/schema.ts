import {
  collection,
  doc,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
} from 'firebase/firestore';
import type { RecordingTrack, RoomParticipant, Room, Session, SessionState, TrackState } from '@/types';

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
} as const;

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
