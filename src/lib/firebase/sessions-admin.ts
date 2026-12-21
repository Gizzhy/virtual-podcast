import { FieldValue } from 'firebase-admin/firestore';
import { adminDb, ForbiddenError, NotFoundError } from './admin';
import { CAPTURE } from '@/lib/capture-config';
import { generateSessionId } from '@/lib/ids';
import { parseRenderSettings, type RenderSettings } from '@/lib/render/settings';
import type { Session, SessionState } from '@/types';

const ROOMS = 'rooms';
const SESSIONS = 'sessions';

export interface RoomRecord {
  readonly roomId: string;
  readonly hostUid: string;
  readonly name: string;
  readonly activeSessionId: string | null;
}

export async function loadRoom(roomId: string): Promise<RoomRecord> {
  const snapshot = await adminDb().collection(ROOMS).doc(roomId).get();
  if (!snapshot.exists) throw new NotFoundError('That room does not exist');
  const data = snapshot.data() ?? {};
  return {
    roomId,
    hostUid: typeof data.hostUid === 'string' ? data.hostUid : '',
    name: typeof data.name === 'string' ? data.name : 'Untitled session',
    activeSessionId: typeof data.activeSessionId === 'string' ? data.activeSessionId : null,
  };
}

export async function requireHost(roomId: string, uid: string): Promise<RoomRecord> {
  const room = await loadRoom(roomId);
  if (room.hostUid !== uid) throw new ForbiddenError('Only the host can control recording');
  return room;
}

export async function requireParticipant(roomId: string, uid: string): Promise<RoomRecord> {
  const room = await loadRoom(roomId);
  const participant = await adminDb()
    .collection(ROOMS)
    .doc(roomId)
    .collection('participants')
    .doc(uid)
    .get();
  if (!participant.exists) throw new ForbiddenError('You are not a participant of that room');
  return room;
}

async function participantUids(roomId: string): Promise<string[]> {
  const snapshot = await adminDb()
    .collection(ROOMS)
    .doc(roomId)
    .collection('participants')
    .get();
  return snapshot.docs.map((entry) => entry.id);
}

function asSession(id: string, data: Record<string, unknown>): Session {
  const uids = Array.isArray(data.participantUids)
    ? data.participantUids.filter((value): value is string => typeof value === 'string')
    : [];
  return {
    id,
    roomId: typeof data.roomId === 'string' ? data.roomId : '',
    hostUid: typeof data.hostUid === 'string' ? data.hostUid : '',
    participantUids: uids,
    state: (typeof data.state === 'string' ? data.state : 'idle') as SessionState,
    createdAtServer: typeof data.createdAtServer === 'number' ? data.createdAtServer : 0,
    startedAtServer: typeof data.startedAtServer === 'number' ? data.startedAtServer : null,
    stoppedAtServer: typeof data.stoppedAtServer === 'number' ? data.stoppedAtServer : null,
    renderSettings:
      data.renderSettings === undefined || data.renderSettings === null
        ? null
        : parseRenderSettings(data.renderSettings).settings,
  };
}

export interface LoadedSession {
  readonly session: Session;
  /**
   * Anything in the stored render settings that could not be read.
   *
   * Carried out separately rather than thrown, because a settings document
   * written by an older build must not be able to stop a render. The render
   * script prints these and carries on with the defaults.
   */
  readonly settingsProblems: readonly string[];
}

export async function loadSessionWithSettings(sessionId: string): Promise<LoadedSession> {
  const snapshot = await adminDb().collection(SESSIONS).doc(sessionId).get();
  if (!snapshot.exists) throw new NotFoundError('That session does not exist');
  const data = snapshot.data() ?? {};
  const parsed =
    data.renderSettings === undefined || data.renderSettings === null
      ? null
      : parseRenderSettings(data.renderSettings);
  return {
    session: asSession(sessionId, data),
    settingsProblems: parsed?.problems ?? [],
  };
}

export async function loadSession(sessionId: string): Promise<Session> {
  return (await loadSessionWithSettings(sessionId)).session;
}

/**
 * Open a recording session, or return the one already running.
 *
 * Idempotent on purpose: a double-click, a retried request or a host who
 * reloaded mid-recording must not produce a second session, because that would
 * split the participants' tracks across two sessions and break alignment.
 *
 * The timestamps are taken from the server clock and are the only start times
 * that matter. Phase 4 refines each client's own offset against this clock;
 * nothing downstream ever trusts a client's wall clock.
 */
export async function startSession(roomId: string, hostUid: string): Promise<Session> {
  const room = await requireHost(roomId, hostUid);

  if (room.activeSessionId) {
    const existing = await adminDb().collection(SESSIONS).doc(room.activeSessionId).get();
    if (existing.exists) {
      const session = asSession(existing.id, existing.data() ?? {});
      if (session.state === 'recording' || session.state === 'countdown') return session;
    }
  }

  const sessionId = generateSessionId();
  const now = Date.now();
  // The zero point is set a few seconds AHEAD, and that is the countdown.
  //
  // Set on the server rather than by the host's browser, because the server's
  // clock is the reference every participant has already measured themselves
  // against. A host with a 400 ms clock error would otherwise shift the whole
  // session's origin by 400 ms, and nothing downstream could tell.
  //
  // It also gives everyone a shared target instead of each starting whenever
  // their own packet arrived, which is what keeps the segments close together
  // before any alignment work is done at all.
  const startedAtServer = now + CAPTURE.sync.countdownSeconds * 1_000;
  const session: Omit<Session, 'id'> = {
    roomId,
    hostUid,
    participantUids: await participantUids(roomId),
    state: 'recording',
    createdAtServer: now,
    startedAtServer,
    stoppedAtServer: null,
    // Nothing chosen yet. The settings page fills this in afterwards; before
    // then the render uses its own defaults.
    renderSettings: null,
  };

  const db = adminDb();
  const batch = db.batch();
  batch.set(db.collection(SESSIONS).doc(sessionId), session);
  batch.update(db.collection(ROOMS).doc(roomId), { activeSessionId: sessionId });
  await batch.commit();

  return { id: sessionId, ...session };
}

export async function stopSession(
  roomId: string,
  sessionId: string,
  hostUid: string,
): Promise<Session> {
  await requireHost(roomId, hostUid);
  const session = await loadSession(sessionId);
  if (session.roomId !== roomId) {
    throw new ForbiddenError('That session does not belong to this room');
  }

  const stoppedAtServer = session.stoppedAtServer ?? Date.now();
  const db = adminDb();
  const batch = db.batch();
  batch.update(db.collection(SESSIONS).doc(sessionId), {
    state: 'done' satisfies SessionState,
    stoppedAtServer,
  });
  batch.update(db.collection(ROOMS).doc(roomId), { activeSessionId: null });
  await batch.commit();

  return { ...session, state: 'done', stoppedAtServer };
}

/**
 * Add a participant to a running session.
 *
 * Called by anyone who starts recording, including guests who joined after the
 * session began. The security rules let a room participant read the session
 * without being listed, so this is bookkeeping rather than the thing that
 * unblocks them — but it keeps participantUids accurate for the sessions page
 * and the render script.
 */
export async function registerParticipant(
  roomId: string,
  sessionId: string,
  uid: string,
): Promise<Session> {
  await requireParticipant(roomId, uid);
  const session = await loadSession(sessionId);
  if (session.roomId !== roomId) {
    throw new ForbiddenError('That session does not belong to this room');
  }
  if (session.participantUids.includes(uid)) return session;

  await adminDb()
    .collection(SESSIONS)
    .doc(sessionId)
    .update({ participantUids: FieldValue.arrayUnion(uid) });

  return { ...session, participantUids: [...session.participantUids, uid] };
}

/**
 * Save the render settings for one session.
 *
 * Host only, and server only — sessions carry the server-time stamps alignment
 * depends on and are not client-writable. The caller has already validated the
 * settings; this stores them and stamps when, so the settings page can say
 * whether what you are looking at is what the last render used.
 */
export async function saveRenderSettings(
  sessionId: string,
  hostUid: string,
  settings: RenderSettings,
): Promise<Session> {
  const session = await loadSession(sessionId);
  if (session.hostUid !== hostUid) {
    throw new ForbiddenError('Only the host can change how a session is rendered');
  }
  await adminDb()
    .collection(SESSIONS)
    .doc(sessionId)
    .update({ renderSettings: settings, renderSettingsUpdatedAtServer: Date.now() });
  return { ...session, renderSettings: settings };
}
