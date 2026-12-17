'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { doc, getDoc, onSnapshot } from 'firebase/firestore';
import type { Room } from 'livekit-client';
import { authedFetch } from '@/lib/auth';
import { CAPTURE } from '@/lib/capture-config';
import { firestore } from '@/lib/firebase/client';
import { paths } from '@/lib/firebase/schema';
import { generateTrackId, slugify } from '@/lib/ids';
import {
  onSignal,
  sendSignal,
  type ParticipantRecordingState,
  type UploadState,
} from '@/lib/livekit/signals';
import { playBeep, playTick, unlockAudio } from '@/lib/audio/beep';
import { toLocalTime, type ClockOffset } from '@/lib/sync/clock';
import type { CaptureStream, FrameRateStats, SettingsDrift } from '@/lib/media/capture';
import { TrackRecorder } from '@/lib/recording/recorder';
import { UploadManager } from '@/lib/recording/upload-manager';
import type { UploadProgress } from '@/lib/recording/uploader';
import {
  assembleTrack,
  deleteTrack,
  getTrack,
  findRecoverableTracks,
  findUnclaimedTracks,
  requestPersistentStorage,
  storageEstimate,
  updateTrack,
  type LocalTrackRecord,
  type StorageEstimate,
} from '@/lib/recording/chunk-store';
import type { Session } from '@/types';

const STATUS_BROADCAST_MS = 3_000;

export interface PeerStatus {
  readonly identity: string;
  readonly displayName: string;
  readonly state: ParticipantRecordingState;
  readonly chunks: number;
  readonly bytes: number;
  readonly drifts: number;
  readonly frameRate: number | null;
  readonly lowFrameRate: boolean;
  readonly uploadedBytes: number;
  readonly uploadState: UploadState;
  readonly error: string | null;
  readonly updatedAt: number;
}

export interface RecordingController {
  readonly sessionId: string | null;
  readonly startedAtServer: number | null;
  readonly localStartedAtEpoch: number | null;
  readonly localState: ParticipantRecordingState;
  readonly chunks: number;
  readonly bytes: number;
  readonly drifts: readonly SettingsDrift[];
  readonly frameRate: FrameRateStats | null;
  /** Seconds left before T0, or null when no countdown is running. */
  readonly countdown: number | null;
  readonly error: string | null;
  readonly busy: boolean;
  /** Upload progress for this participant's current and recovered tracks. */
  readonly uploads: readonly UploadProgress[];
  readonly uploadedBytes: number;
  readonly uploadInFlightBytes: number;
  readonly uploadState: UploadState;
  /** True when nothing is recording and every byte on disk is in R2. */
  readonly safeToLeave: boolean;
  readonly resumedTrackCount: number;
  /**
   * Recordings made before uploading existed, which need an explicit decision
   * rather than being pushed at R2 on every page load.
   */
  readonly unclaimedTracks: readonly LocalTrackRecord[];
  /** Status reported by everyone else over the data channel. */
  readonly peers: readonly PeerStatus[];
  readonly completedTracks: readonly LocalTrackRecord[];
  readonly storage: StorageEstimate | null;
  readonly persistentStorage: boolean;
  readonly startRecording: () => Promise<void>;
  readonly stopRecording: () => Promise<void>;
  readonly downloadTrack: (trackId: string) => Promise<void>;
  readonly discardTrack: (trackId: string) => Promise<void>;
  /** Re-run a stopped track's upload by hand, resuming or restarting as needed. */
  readonly retryUpload: (trackId: string) => Promise<void>;
  /** Adopt a pre-upload recording and send it to R2. */
  readonly claimTrack: (trackId: string) => Promise<void>;
  readonly busyTrackId: string | null;
  readonly refreshTracks: () => Promise<void>;
}

interface Params {
  readonly room: Room | null;
  readonly capture: CaptureStream | null;
  readonly roomId: string;
  readonly participantUid: string;
  readonly displayName: string;
  readonly isHost: boolean;
  /** Measured offset against /api/time; null until the first measurement lands. */
  readonly clockOffset: ClockOffset | null;
  /** Loudest sample the microphone has produced so far, in dBFS. */
  readonly micPeakDb: number;
}

/**
 * Keeps this participant's local recording in step with the session.
 *
 * Two inputs drive it, and the split is deliberate:
 *
 *   data channel  — fast. A rec-start packet reaches everyone in one round
 *                   trip, which is what keeps the tracks close together.
 *   Firestore     — authoritative. A participant who was reconnecting, or who
 *                   joined after recording began, never saw the packet. The
 *                   room document's activeSessionId is watched continuously
 *                   and reconciled against local state, so a missed packet
 *                   costs a few seconds of track, not the whole track.
 *
 * Both paths funnel into ensureRecording/ensureStopped, which are idempotent
 * and serialized, so arriving by both routes at once is harmless.
 */
export function useRecording(params: Params): RecordingController {
  const { room, capture, roomId, participantUid, displayName, isHost, clockOffset } = params;
  // In a ref because the meter updates every animation frame; reading it only
  // when a recording starts keeps that out of the render path entirely.
  const micPeakDbRef = useRef(params.micPeakDb);
  micPeakDbRef.current = params.micPeakDb;

  const [sessionId, setSessionId] = useState<string | null>(null);
  const [startedAtServer, setStartedAtServer] = useState<number | null>(null);
  const [localStartedAtEpoch, setLocalStartedAtEpoch] = useState<number | null>(null);
  const [localState, setLocalState] = useState<ParticipantRecordingState>('idle');
  const [progress, setProgress] = useState({ chunks: 0, bytes: 0 });
  const [drifts, setDrifts] = useState<readonly SettingsDrift[]>([]);
  const [frameRate, setFrameRate] = useState<FrameRateStats | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [uploads, setUploads] = useState<readonly UploadProgress[]>([]);
  const [resumedTrackCount, setResumedTrackCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [peerMap, setPeerMap] = useState<Record<string, PeerStatus>>({});
  const [completedTracks, setCompletedTracks] = useState<readonly LocalTrackRecord[]>([]);
  const [unclaimedTracks, setUnclaimedTracks] = useState<readonly LocalTrackRecord[]>([]);
  const [busyTrackId, setBusyTrackId] = useState<string | null>(null);
  const [storage, setStorage] = useState<StorageEstimate | null>(null);
  const [persistentStorage, setPersistentStorage] = useState(false);

  const recorderRef = useRef<TrackRecorder | null>(null);
  const uploadsRef = useRef<UploadManager | null>(null);
  if (uploadsRef.current === null && typeof window !== 'undefined') {
    uploadsRef.current = new UploadManager(setUploads);
  }
  const trackIdRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const localStateRef = useRef<ParticipantRecordingState>('idle');
  const sessionIdRef = useRef<string | null>(null);
  const captureRef = useRef<CaptureStream | null>(null);
  const clockOffsetRef = useRef<ClockOffset | null>(null);

  localStateRef.current = localState;
  sessionIdRef.current = sessionId;
  captureRef.current = capture;
  clockOffsetRef.current = clockOffset;

  const refreshTracks = useCallback(async () => {
    const [tracks, unclaimed, estimate] = await Promise.all([
      findRecoverableTracks(recorderRef.current ? (trackIdRef.current ?? undefined) : undefined),
      findUnclaimedTracks(),
      storageEstimate(),
    ]);
    setCompletedTracks(tracks);
    setUnclaimedTracks(unclaimed);
    setStorage(estimate);
  }, []);

  // Local bookkeeping, which needs no identity and no network.
  useEffect(() => {
    void (async () => {
      setPersistentStorage(await requestPersistentStorage());
      await refreshTracks();
    })();
  }, [refreshTracks]);

  /**
   * Crash recovery: anything with chunks R2 has not accepted resumes here,
   * with nobody pressing anything.
   *
   * Gated on having an identity, and that gate is the whole point. Every
   * upload route authorizes against a Firebase ID token, and on a cold load
   * the SDK restores the session asynchronously — this hook mounts with an
   * empty uid while auth is still 'loading'. Running the scan then failed with
   * "Not signed in", marked the crashed track failed, and left it there,
   * because nothing re-ran the scan. Which is exactly the one case it exists
   * for: the track from a tab that died is the track most in need of resuming.
   *
   * Keyed by uid rather than a plain once-flag, so an identity arriving late
   * — or changing — triggers the attempt it was waiting for.
   */
  const resumedForUidRef = useRef<string | null>(null);
  const resumePending = useCallback(
    async (reason: string) => {
      const manager = uploadsRef.current;
      if (!manager) return;
      try {
        const resumed = await manager.resumePending();
        if (resumed.length > 0) {
          console.info(`[recording] resuming ${resumed.length} upload(s) (${reason})`);
          setResumedTrackCount(resumed.length);
          await refreshTracks();
        }
      } catch (cause) {
        console.warn('[recording] resume scan failed', cause);
      }
    },
    [refreshTracks],
  );

  useEffect(() => {
    if (!participantUid) return;
    if (resumedForUidRef.current === participantUid) return;
    resumedForUidRef.current = participantUid;
    void resumePending('page load');
  }, [participantUid, resumePending]);

  /**
   * Try again when the network comes back.
   *
   * A track that exhausted its retries while the Wi-Fi was down would
   * otherwise sit failed until someone pressed a button, and the moment it can
   * succeed is precisely the moment the browser tells us it is online again.
   */
  useEffect(() => {
    if (!participantUid) return;
    const onOnline = () => void resumePending('network returned');
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [participantUid, resumePending]);

  /**
   * Keep the stored-track list honest while anything is uploading.
   *
   * The rows under "Saved on this machine" render from the IndexedDB record,
   * and that snapshot was only re-read on mount, on stop, and on an explicit
   * action. So a track resuming in the background showed whatever percentage
   * it had when the page loaded, held it for the whole recording, and then
   * jumped to 100% the moment stop() called refreshTracks — which read exactly
   * like an upload that had been frozen and was released by stopping. It was
   * not: the bytes were going up the whole time, the number on screen was old.
   */
  const anyUploadActive = uploads.some(
    (upload) => upload.state === 'uploading' || upload.state === 'failed',
  );
  useEffect(() => {
    if (!anyUploadActive) return;
    const timer = setInterval(() => void refreshTracks(), 1_500);
    return () => clearInterval(timer);
  }, [anyUploadActive, refreshTracks]);

  /**
   * Hold until the session's zero point, counting down.
   *
   * The beep is scheduled on the audio clock rather than fired from the timer
   * that ends the wait: a `setTimeout` fires when the main thread next gets
   * round to it, and the main thread is at its busiest in the moment a
   * MediaRecorder spins up. Scheduling it ahead means it sounds on time
   * however loaded the page is.
   *
   * Worth being clear about what the beep is for. Headphones are mandatory, so
   * no microphone hears it — it is not a marker in the audio. It tells
   * everyone simultaneously that recording has begun, and it gives the segment
   * a precisely known instant to be checked against later.
   */
  const waitForZero = useCallback(async (zeroAtServer: number | null) => {
    if (zeroAtServer === null) return;
    const offset = clockOffsetRef.current;
    const zeroAtLocal = toLocalTime(zeroAtServer, offset);
    const waitMs = zeroAtLocal - Date.now();

    if (waitMs <= 0) {
      // Already past T0: a late joiner or a rejoin. No countdown, no beep —
      // a beep after the fact would say the opposite of the truth.
      if (waitMs < -1_000) {
        console.info(`[recording] joining ${Math.round(-waitMs)}ms after T0; starting now`);
      }
      return;
    }

    // A wait longer than the countdown itself means the local clock is wrong
    // and the offset did not correct it — most likely it could not be measured
    // at all. Waiting it out would hold the recorder for however many minutes
    // this machine's clock happens to be behind, which is the one failure here
    // that loses footage rather than merely misplacing it. Start now and let
    // the segment be placed by its own timestamps.
    const maxWaitMs = CAPTURE.sync.countdownSeconds * 1_000 + 2_000;
    if (waitMs > maxWaitMs) {
      console.warn(
        `[recording] T0 appears to be ${Math.round(waitMs)}ms away, which is too far ` +
          `(clock offset ${offset ? `${offset.offsetMs}ms` : 'unmeasured'}). Starting now.`,
      );
      return;
    }

    await unlockAudio();
    playBeep(zeroAtLocal);
    for (let second = Math.ceil(waitMs / 1_000) - 1; second >= 1; second -= 1) {
      playTick(zeroAtLocal - second * 1_000);
    }

    await new Promise<void>((resolve) => {
      const tick = () => {
        const remaining = zeroAtLocal - Date.now();
        if (remaining <= 0) {
          setCountdown(null);
          clearInterval(timer);
          resolve();
          return;
        }
        setCountdown(Math.ceil(remaining / 1_000));
      };
      tick();
      const timer = setInterval(tick, 100);
    });
  }, []);

  const ensureRecording = useCallback(
    async (nextSessionId: string, nextStartedAtServer: number | null) => {
      if (recorderRef.current || busyRef.current) return;
      const currentCapture = captureRef.current;
      if (!currentCapture) {
        setError('Cannot record: the camera and microphone are not open.');
        return;
      }

      busyRef.current = true;
      setBusy(true);
      setError(null);
      setSessionId(nextSessionId);
      setStartedAtServer(nextStartedAtServer);
      setProgress({ chunks: 0, bytes: 0 });
      setDrifts([]);

      const trackId = generateTrackId();
      trackIdRef.current = trackId;
      // Claim it before the recorder writes anything: a recovery scan already
      // in flight must not adopt the recording that is about to start.
      uploadsRef.current?.setActive(trackId);

      // The session's zero point is a few seconds in the FUTURE when a session
      // starts, which is what the countdown counts down to. Everyone aims at
      // the same instant instead of each starting when their own packet
      // happened to arrive.
      //
      // Arriving after T0 — a late joiner, or a rejoin after a crash — skips
      // the wait entirely and starts now. Their segment simply begins further
      // along the timeline, which is exactly what a segment is for.
      await waitForZero(nextStartedAtServer);

      try {
        // Bookkeeping, not a gate: the security rules already let any room
        // participant read the session, so a late joiner is recording within
        // milliseconds whether or not this call succeeds.
        void authedFetch('/api/sessions/register', {
          method: 'POST',
          body: JSON.stringify({ roomId, sessionId: nextSessionId }),
        }).catch((cause: unknown) => console.warn('[recording] register failed', cause));

        const recorder = new TrackRecorder(
          currentCapture,
          {
            trackId,
            sessionId: nextSessionId,
            roomId,
            participantUid,
            displayName,
            sessionStartedAtServer: nextStartedAtServer,
            clockOffset: clockOffsetRef.current,
            micPeakDb: Number.isFinite(micPeakDbRef.current) ? micPeakDbRef.current : null,
          },
          {
            onState: setLocalState,
            onProgress: (next) => {
              setProgress(next);
              // Chunks are on disk; let the uploader drain them.
              uploadsRef.current?.notify(trackId);
            },
            onDrift: (drift) => setDrifts((previous) => [...previous, drift]),
            onFrameRate: setFrameRate,
            onError: setError,
          },
        );
        recorderRef.current = recorder;
        await recorder.start();
        setLocalStartedAtEpoch(Date.now());

        // Start uploading immediately: waiting until stop would leave the whole
        // session's bytes to push at the end, which is exactly the wait this
        // design exists to avoid.
        await uploadsRef.current?.begin(trackId);
      } catch (cause) {
        console.error('[recording] could not start', cause);
        recorderRef.current?.dispose();
        recorderRef.current = null;
        trackIdRef.current = null;
        setError(cause instanceof Error ? cause.message : 'Could not start recording');
        setLocalState('error');
      } finally {
        setCountdown(null);
        busyRef.current = false;
        setBusy(false);
      }
    },
    [displayName, participantUid, roomId, waitForZero],
  );

  const ensureStopped = useCallback(async () => {
    const recorder = recorderRef.current;
    if (!recorder || busyRef.current) return;

    busyRef.current = true;
    setBusy(true);
    const stoppingTrackId = trackIdRef.current;
    try {
      const record = await recorder.stop();
      recorderRef.current = null;
      trackIdRef.current = null;

      // Flush the tail (which may be under the 5 MiB part floor) and complete
      // the multipart upload. Only then is the track genuinely safe.
      if (stoppingTrackId) {
        await uploadsRef.current?.finish(stoppingTrackId);
      }
      setLocalStartedAtEpoch(null);
      if (record) setCompletedTracks((previous) => [record, ...previous.filter((t) => t.trackId !== record.trackId)]);
      await refreshTracks();
    } catch (cause) {
      console.error('[recording] could not stop cleanly', cause);
      setError(cause instanceof Error ? cause.message : 'Could not stop recording cleanly');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [refreshTracks]);

  // Fast path: start/stop packets over the data channel.
  useEffect(() => {
    if (!room) return;
    return onSignal(room, ({ signal, fromIdentity, fromName }) => {
      switch (signal.type) {
        case 'rec-start':
          void ensureRecording(signal.sessionId, signal.startedAtServer);
          break;
        case 'rec-stop':
          if (sessionIdRef.current === null || sessionIdRef.current === signal.sessionId) {
            void ensureStopped();
          }
          break;
        case 'track-status':
          setPeerMap((previous) => ({
            ...previous,
            [fromIdentity]: {
              identity: fromIdentity,
              displayName: signal.displayName || fromName,
              state: signal.state,
              chunks: signal.chunks,
              bytes: signal.bytes,
              drifts: signal.drifts,
              frameRate: signal.frameRate,
              lowFrameRate: signal.lowFrameRate,
              uploadedBytes: signal.uploadedBytes,
              uploadState: signal.uploadState,
              error: signal.error,
              updatedAt: Date.now(),
            },
          }));
          break;
      }
    });
  }, [room, ensureRecording, ensureStopped]);

  // Authoritative path: the room document says whether a session is live.
  useEffect(() => {
    if (!room) return;
    const unsubscribe = onSnapshot(
      doc(firestore(), paths.rooms, roomId),
      (snapshot) => {
        const activeSessionId = snapshot.get('activeSessionId');

        if (typeof activeSessionId === 'string' && activeSessionId.length > 0) {
          if (recorderRef.current || busyRef.current) return;
          void (async () => {
            try {
              const sessionSnap = await getDoc(doc(firestore(), paths.sessions, activeSessionId));
              if (!sessionSnap.exists()) return;
              const session = sessionSnap.data() as Partial<Session>;
              if (session.state !== 'recording' && session.state !== 'countdown') return;
              console.info('[recording] reconciling: session is live, starting locally');
              await ensureRecording(activeSessionId, session.startedAtServer ?? null);
            } catch (cause) {
              console.warn('[recording] reconcile read failed', cause);
            }
          })();
          return;
        }

        // No active session. Anything still running locally is stale.
        if (recorderRef.current) {
          console.info('[recording] reconciling: session ended, stopping locally');
          void ensureStopped();
        }
      },
      (cause) => console.warn('[recording] room listener failed', cause),
    );
    return unsubscribe;
  }, [room, roomId, ensureRecording, ensureStopped]);

  // Tell everyone else where we stand, so the host sees real per-person state.
  useEffect(() => {
    if (!room) return;
    const broadcast = () => {
      const activeSessionId = sessionIdRef.current;
      const trackId = trackIdRef.current;
      if (!activeSessionId || !trackId) return;
      const snapshot = recorderRef.current?.progress ?? {
        chunks: 0,
        bytes: 0,
        drifts: 0,
        frameRate: null,
      };
      const upload = uploadsRef.current?.progressFor(trackId);
      void sendSignal(room, {
        v: 1,
        type: 'track-status',
        sentAt: Date.now(),
        sessionId: activeSessionId,
        trackId,
        displayName,
        state: localStateRef.current,
        chunks: snapshot.chunks,
        bytes: snapshot.bytes,
        drifts: snapshot.drifts,
        frameRate: snapshot.frameRate?.average ?? null,
        lowFrameRate: snapshot.frameRate?.low ?? false,
        uploadedBytes: upload?.uploadedBytes ?? 0,
        uploadState: upload?.state ?? 'idle',
        error: null,
      }).catch((cause: unknown) => console.warn('[recording] status broadcast failed', cause));
    };

    broadcast();
    const timer = setInterval(broadcast, STATUS_BROADCAST_MS);
    return () => clearInterval(timer);
  }, [room, displayName, localState]);

  const startRecording = useCallback(async () => {
    if (!room || !isHost || busyRef.current) return;
    setBusy(true);
    setError(null);
    try {
      const response = await authedFetch('/api/sessions/start', {
        method: 'POST',
        body: JSON.stringify({ roomId }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Could not start the session (${response.status})`);
      }
      const { session } = (await response.json()) as { session: Session };

      // Broadcast before starting our own recorder: everyone else should not
      // wait on our MediaRecorder spinning up.
      await sendSignal(room, {
        v: 1,
        type: 'rec-start',
        sentAt: Date.now(),
        sessionId: session.id,
        startedAtServer: session.startedAtServer ?? Date.now(),
      });
      setBusy(false);
      await ensureRecording(session.id, session.startedAtServer ?? null);
    } catch (cause) {
      console.error('[recording] host start failed', cause);
      setError(cause instanceof Error ? cause.message : 'Could not start recording');
      setBusy(false);
    }
  }, [room, isHost, roomId, ensureRecording]);

  const stopRecording = useCallback(async () => {
    if (!room || !isHost) return;
    const activeSessionId = sessionIdRef.current;
    try {
      if (activeSessionId) {
        await sendSignal(room, {
          v: 1,
          type: 'rec-stop',
          sentAt: Date.now(),
          sessionId: activeSessionId,
        });
      }
      await ensureStopped();
      if (activeSessionId) {
        const response = await authedFetch('/api/sessions/stop', {
          method: 'POST',
          body: JSON.stringify({ roomId, sessionId: activeSessionId }),
        });
        if (!response.ok) {
          const payload = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(payload.error ?? `Could not close the session (${response.status})`);
        }
      }
      setSessionId(null);
      setStartedAtServer(null);
    } catch (cause) {
      console.error('[recording] host stop failed', cause);
      setError(cause instanceof Error ? cause.message : 'Could not stop recording');
    }
  }, [room, isHost, roomId, ensureStopped]);

  const downloadTrack = useCallback(
    async (trackId: string) => {
      const blob = await assembleTrack(trackId);
      if (!blob) {
        setError('There are no chunks stored for that recording.');
        return;
      }
      const record = completedTracks.find((track) => track.trackId === trackId);
      const name = record ? slugify(record.displayName) : 'track';
      const extension = record?.extension ?? 'bin';
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${name}-${record?.sessionId ?? 'session'}-${trackId}.${extension}`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Give the download a moment to start before revoking the URL.
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      await updateTrack(trackId, { exported: true });
      await refreshTracks();
    },
    [completedTracks, refreshTracks],
  );

  const discardTrack = useCallback(
    async (trackId: string) => {
      const record = await getTrack(trackId);
      uploadsRef.current?.abort(trackId);
      // Release the parts R2 is holding, or they bill until the lifecycle rule
      // sweeps them a week later.
      if (record?.uploadId && !record.uploadComplete) {
        await authedFetch('/api/upload/abort', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: record.sessionId,
            trackId,
            reason: 'Discarded by the participant',
          }),
        }).catch((cause: unknown) => console.warn('[recording] abort failed', cause));
      }
      await deleteTrack(trackId);
      await refreshTracks();
    },
    [refreshTracks],
  );

  /**
   * Run a stopped track's upload again, by hand.
   *
   * The uploader works out whether that means continuing from the last byte R2
   * accepted or abandoning an upload that can never be completed and sending
   * the recording again from the start. Either way the chunks on disk are
   * untouched, so pressing this cannot lose anything.
   */
  const retryUpload = useCallback(
    async (trackId: string) => {
      setBusyTrackId(trackId);
      try {
        await uploadsRef.current?.retry(trackId);
      } catch (cause) {
        console.error('[recording] retry failed', cause);
        setError(cause instanceof Error ? cause.message : 'Could not retry the upload');
      } finally {
        setBusyTrackId(null);
        await refreshTracks();
      }
    },
    [refreshTracks],
  );

  const claimTrack = useCallback(
    async (trackId: string) => {
      setBusyTrackId(trackId);
      try {
        await uploadsRef.current?.claim(trackId);
      } catch (cause) {
        console.error('[recording] upload of an older recording failed', cause);
        setError(cause instanceof Error ? cause.message : 'Could not upload that recording');
      } finally {
        setBusyTrackId(null);
        await refreshTracks();
      }
    },
    [refreshTracks],
  );

  // Never let someone close the tab on top of a live recording, or on chunks
  // they have not saved yet.
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      const recording = localStateRef.current === 'recording' || recorderRef.current !== null;
      const uploadPending = uploads.some(
        (upload) => upload.state === 'uploading' || upload.state === 'failed',
      );
      const notInR2 = completedTracks.some((track) => !track.uploadComplete);
      if (!recording && !uploadPending && !notInR2) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [completedTracks, uploads]);

  // Stop the recorder if the component goes away, so the final chunk is not lost.
  useEffect(() => {
    return () => {
      recorderRef.current?.dispose();
      recorderRef.current = null;
    };
  }, []);

  const peers = useMemo(
    () =>
      Object.values(peerMap).sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [peerMap],
  );

  const uploadedBytes = useMemo(
    () => uploads.reduce((total, upload) => total + upload.uploadedBytes, 0),
    [uploads],
  );

  /** Bytes on the wire but not yet acknowledged. For progress bars only. */
  const uploadInFlightBytes = useMemo(
    () => uploads.reduce((total, upload) => total + upload.inFlightBytes, 0),
    [uploads],
  );

  /**
   * One upload state for the whole participant, worst-first.
   *
   * A failure anywhere matters more than progress elsewhere, and "uploading"
   * matters more than "complete", because the point of this value is to answer
   * "is it safe to close the tab".
   */
  const uploadState: UploadState = useMemo(() => {
    if (uploads.some((upload) => upload.state === 'failed')) return 'failed';
    if (uploads.some((upload) => upload.state === 'uploading')) return 'uploading';
    if (uploads.length > 0 && uploads.every((upload) => upload.state === 'complete')) {
      return 'complete';
    }
    return 'idle';
  }, [uploads]);

  const safeToLeave = useMemo(() => {
    const recording = localState === 'recording' || localState === 'starting';
    if (recording || busy) return false;
    if (uploadState === 'uploading' || uploadState === 'failed') return false;
    // Any track still holding bytes R2 has not accepted keeps the door shut.
    return !completedTracks.some((track) => !track.uploadComplete);
  }, [localState, busy, uploadState, completedTracks]);

  return {
    sessionId,
    startedAtServer,
    localStartedAtEpoch,
    localState,
    chunks: progress.chunks,
    bytes: progress.bytes,
    drifts,
    frameRate,
    countdown,
    error,
    busy,
    uploads,
    uploadedBytes,
    uploadInFlightBytes,
    uploadState,
    safeToLeave,
    resumedTrackCount,
    unclaimedTracks,
    peers,
    completedTracks,
    storage,
    persistentStorage,
    startRecording,
    stopRecording,
    downloadTrack,
    discardTrack,
    retryUpload,
    claimTrack,
    busyTrackId,
    refreshTracks,
  };
}
