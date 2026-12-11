import {
  collection,
  doc,
  type CollectionReference,
  type DocumentReference,
  type Firestore,
} from 'firebase/firestore';
import type { RoomParticipant, Room } from '@/types';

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
