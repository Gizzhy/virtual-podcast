import type { Timestamp } from 'firebase/firestore';
import type { RenderSettings } from '@/lib/render/settings';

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
  /** The microphone's own name, for spotting a Bluetooth headset. */
  readonly audioDeviceLabel: string | null;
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
  /**
   * The session's zero point in server time, and the timeline origin every
   * segment is placed against.
   *
   * Set a few seconds in the FUTURE when the session starts, which is what the
   * countdown counts down to. Everyone aims their recorder at this instant, so
   * it is a shared target rather than a report of when any one machine
   * happened to begin.
   */
  readonly startedAtServer: number | null;
  readonly stoppedAtServer: number | null;
  /**
   * How this session should be rendered, chosen on the settings page.
   *
   * Null for every session recorded before the page existed, and for one
   * nobody has opened it for. The render falls back to its own defaults, so
   * null is "nothing said" rather than "render nothing".
   */
  readonly renderSettings: RenderSettings | null;
}

/**
 * A backdrop image the host uploaded, kept for reuse across sessions.
 *
 * Owned by the host account rather than by a session: the point of uploading
 * your own backdrop is that you only do it once. The bytes live in R2 under
 * `backdrops/<hostUid>/`, which is outside the `sessions/` prefix the render's
 * --purge walks, so purging a session's recordings never takes the artwork
 * with it.
 */
export interface BackdropAsset {
  readonly id: string;
  readonly hostUid: string;
  readonly name: string;
  readonly r2Key: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly createdAtServer: number;
  /** `pending` until the upload is confirmed against R2. */
  readonly state: 'pending' | 'ready';
}

export type TrackState = 'recording' | 'uploading' | 'complete' | 'failed';

/**
 * One continuous recording from one participant: a SEGMENT, not a person.
 *
 * A participant whose browser crashes, or who reconnects, records again as a
 * new segment in the same session. Two segments from the same person are not
 * two people and must never become two tiles in the grid — they are one
 * person's track with a hole in the middle, and the render step reassembles
 * them that way.
 *
 * What that requires from this document, and why each field is here:
 *
 *   participantUid + segmentIndex   group and order a person's segments
 *   startedAtServer                 where the segment sits on the timeline
 *   endedAtServer                   where it stops, hence where a gap begins
 *   sessionStartedAtServer          the origin those are measured from
 *   clockOffsetMs / clockUncertaintyMs
 *                                   how much to trust the two above
 *
 * All times are server-time milliseconds, converted from the participant's
 * local clock using their measured offset. They are estimates with a stated
 * error bar, not exact instants — see lib/sync/clock.ts.
 */
export interface RecordingTrack {
  readonly id: string;
  readonly sessionId: string;
  readonly roomId: string;
  /** Denormalized from the session, so rules can authorize without a lookup. */
  readonly hostUid: string;
  readonly participantUid: string;
  readonly displayName: string;
  /**
   * 0-based position among this participant's segments in this session,
   * assigned server-side. Ordering by this rather than by timestamp means a
   * participant with a badly wrong clock still gets their segments in the
   * right order.
   */
  readonly segmentIndex: number;
  readonly mimeType: string;
  readonly codecs: string;
  readonly extension: string;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly audioSampleRate: number | null;
  readonly audioChannelCount: number | null;
  /**
   * Loudest sample this participant's microphone produced, in dBFS.
   *
   * Measured in the browser across the whole session. Null means nobody
   * measured it, which must not read the same as "measured and silent".
   */
  readonly micPeakDb: number | null;
  readonly r2Key: string;
  readonly uploadId: string | null;
  readonly partsUploaded: number;
  readonly bytesUploaded: number;
  /** The session's zero point, copied here so one read places the segment. */
  readonly sessionStartedAtServer: number | null;
  /** Server-time ms when this segment's MediaRecorder actually started. */
  readonly startedAtServer: number | null;
  /**
   * Server-time ms of the first captured video frame.
   *
   * Preferred over startedAtServer for placement when present: start() returns
   * before the encoder has seen a frame, and on a cold camera the gap between
   * them can be a couple of hundred milliseconds.
   */
  readonly firstFrameAtServer: number | null;
  /** Server-time ms when this segment stopped recording. */
  readonly endedAtServer: number | null;
  /** Recorded duration in ms, from the segment's own timestamps. */
  readonly durationMs: number | null;
  /** The clock offset used to convert this segment's times. */
  readonly clockOffsetMs: number | null;
  /** Half the fastest round trip when that offset was measured. */
  readonly clockUncertaintyMs: number | null;
  /** Average frame rate actually delivered, for the render step. */
  readonly measuredFrameRate: number | null;
  readonly minFrameRate: number | null;
  readonly resolutionDrifts: number;
  readonly state: TrackState;
  readonly error: string | null;
}

/** One participant's segments in one session, in order. */
export interface ParticipantSegments {
  readonly participantUid: string;
  readonly displayName: string;
  readonly segments: readonly RecordingTrack[];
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
