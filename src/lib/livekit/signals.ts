import { DataPacket_Kind, type Room, RoomEvent } from 'livekit-client';

/** Data-channel topic, so we never collide with chat or anything else. */
export const SIGNAL_TOPIC = 'studio-rec';

const PROTOCOL_VERSION = 1;

/** Where a single participant's local recording currently stands. */
export type ParticipantRecordingState =
  | 'idle'
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'ready'
  | 'error';

interface SignalBase {
  readonly v: typeof PROTOCOL_VERSION;
  /** Sender's wall clock at send time. Diagnostics only — never used for sync. */
  readonly sentAt: number;
}

export interface RecStartSignal extends SignalBase {
  readonly type: 'rec-start';
  readonly sessionId: string;
  /** Server time the session started, from the host's start response. */
  readonly startedAtServer: number;
}

export interface RecStopSignal extends SignalBase {
  readonly type: 'rec-stop';
  readonly sessionId: string;
}

export interface TrackStatusSignal extends SignalBase {
  readonly type: 'track-status';
  readonly sessionId: string;
  readonly trackId: string;
  readonly displayName: string;
  readonly state: ParticipantRecordingState;
  readonly chunks: number;
  readonly bytes: number;
  /** Mid-recording video settings changes seen by this participant. */
  readonly drifts: number;
  readonly error: string | null;
}

export type StudioSignal = RecStartSignal | RecStopSignal | TrackStatusSignal;

/**
 * Recording start and stop travel over the LiveKit data channel because it is
 * the fastest path we have — everyone reacts within a round trip instead of a
 * Firestore propagation delay.
 *
 * It is not, however, the authority. A participant who was reconnecting, or
 * who joined late, never sees the packet. Firestore holds the real session
 * state and the client reconciles against it; see use-recording.ts.
 */
export async function sendSignal(room: Room, signal: StudioSignal): Promise<void> {
  const payload = new TextEncoder().encode(JSON.stringify(signal));
  await room.localParticipant.publishData(payload, { reliable: true, topic: SIGNAL_TOPIC });
}

function isRecordingState(value: unknown): value is ParticipantRecordingState {
  return (
    value === 'idle' ||
    value === 'starting' ||
    value === 'recording' ||
    value === 'stopping' ||
    value === 'ready' ||
    value === 'error'
  );
}

/** Parse and validate an inbound packet. Returns null for anything unexpected. */
export function decodeSignal(payload: Uint8Array): StudioSignal | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;

  const record = parsed as Record<string, unknown>;
  if (record.v !== PROTOCOL_VERSION) return null;
  if (typeof record.sentAt !== 'number') return null;

  switch (record.type) {
    case 'rec-start':
      if (typeof record.sessionId !== 'string') return null;
      if (typeof record.startedAtServer !== 'number') return null;
      return {
        v: PROTOCOL_VERSION,
        type: 'rec-start',
        sentAt: record.sentAt,
        sessionId: record.sessionId,
        startedAtServer: record.startedAtServer,
      };
    case 'rec-stop':
      if (typeof record.sessionId !== 'string') return null;
      return {
        v: PROTOCOL_VERSION,
        type: 'rec-stop',
        sentAt: record.sentAt,
        sessionId: record.sessionId,
      };
    case 'track-status':
      if (typeof record.sessionId !== 'string') return null;
      if (typeof record.trackId !== 'string') return null;
      if (typeof record.displayName !== 'string') return null;
      if (!isRecordingState(record.state)) return null;
      return {
        v: PROTOCOL_VERSION,
        type: 'track-status',
        sentAt: record.sentAt,
        sessionId: record.sessionId,
        trackId: record.trackId,
        displayName: record.displayName,
        state: record.state,
        chunks: typeof record.chunks === 'number' ? record.chunks : 0,
        bytes: typeof record.bytes === 'number' ? record.bytes : 0,
        drifts: typeof record.drifts === 'number' ? record.drifts : 0,
        error: typeof record.error === 'string' ? record.error : null,
      };
    default:
      return null;
  }
}

export interface SignalEnvelope {
  readonly signal: StudioSignal;
  readonly fromIdentity: string;
  readonly fromName: string;
}

/** Subscribe to validated studio signals. Returns an unsubscribe function. */
export function onSignal(room: Room, handler: (envelope: SignalEnvelope) => void): () => void {
  const listener = (
    payload: Uint8Array,
    participant?: { identity: string; name?: string },
    _kind?: DataPacket_Kind,
    topic?: string,
  ) => {
    if (topic !== undefined && topic !== SIGNAL_TOPIC) return;
    const signal = decodeSignal(payload);
    if (!signal) {
      console.warn('[signals] dropped an undecodable packet');
      return;
    }
    handler({
      signal,
      fromIdentity: participant?.identity ?? 'unknown',
      fromName: participant?.name ?? participant?.identity ?? 'unknown',
    });
  };

  room.on(RoomEvent.DataReceived, listener);
  return () => {
    room.off(RoomEvent.DataReceived, listener);
  };
}
