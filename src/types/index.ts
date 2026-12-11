import type { Timestamp } from 'firebase/firestore';

export type ParticipantRole = 'host' | 'guest';

export interface Room {
  readonly id: string;
  readonly hostUid: string;
  readonly name: string;
  readonly createdAt: Timestamp | null;
  readonly activeSessionId: string | null;
}

export interface RoomParticipant {
  readonly uid: string;
  readonly displayName: string;
  readonly role: ParticipantRole;
  readonly joinedAt: Timestamp | null;
  readonly lastSeenAt: Timestamp | null;
  /** Reported once on join, for the host's diagnostics. */
  readonly capture: CaptureReport | null;
}

/** What a client actually got from getUserMedia, versus what we asked for. */
export interface CaptureReport {
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly audioSampleRate: number | null;
  readonly audioChannelCount: number | null;
  readonly echoCancellation: boolean | null;
  readonly noiseSuppression: boolean | null;
  readonly autoGainControl: boolean | null;
  readonly recordingMimeType: string | null;
  readonly browser: string;
  readonly meetsTarget: boolean;
}

/** Recording session lifecycle. Written server-side only. */
export type SessionState = 'idle' | 'countdown' | 'recording' | 'finalizing' | 'done';

export interface Session {
  readonly id: string;
  readonly roomId: string;
  readonly hostUid: string;
  /**
   * Everyone who was in the room when recording started. Denormalized so the
   * security rules can authorize a read without a document lookup.
   */
  readonly participantUids: readonly string[];
  readonly state: SessionState;
  readonly createdAtServer: number;
  readonly startedAtServer: number | null;
  readonly stoppedAtServer: number | null;
}

export type TrackState = 'recording' | 'uploading' | 'complete' | 'failed';

export interface RecordingTrack {
  readonly id: string;
  readonly sessionId: string;
  readonly roomId: string;
  /** Denormalized from the session, so rules can authorize without a lookup. */
  readonly hostUid: string;
  readonly participantUid: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly codecs: string;
  readonly extension: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly audioSampleRate: number | null;
  readonly r2Key: string;
  readonly uploadId: string | null;
  readonly partsUploaded: number;
  readonly bytesUploaded: number;
  /** Server-time ms when MediaRecorder.start() returned. */
  readonly startedAtServer: number | null;
  /** Server-time ms of the first captured video frame, when available. */
  readonly firstFrameAtServer: number | null;
  readonly endedAtServer: number | null;
  readonly state: TrackState;
  readonly error: string | null;
}

export interface TokenRequest {
  readonly roomId: string;
  readonly displayName: string;
}

export interface TokenResponse {
  readonly token: string;
  readonly url: string;
  readonly identity: string;
}

export interface ApiError {
  readonly error: string;
}
