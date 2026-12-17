'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { signInAsGuest } from '@/lib/auth';
import { firestore } from '@/lib/firebase/client';
import { asRoom, participantDoc, paths } from '@/lib/firebase/schema';
import { isValidRoomId, sanitizeDisplayName } from '@/lib/ids';
import {
  acquireCaptureStream,
  CaptureError,
  stopStream,
  type CaptureStream,
} from '@/lib/media/capture';
import { useAuth } from '@/hooks/use-auth';
import { useDevices } from '@/hooks/use-devices';
import { useRecording } from '@/hooks/use-recording';
import { useMicLevel } from '@/hooks/use-mic-level';
import { unlockAudio } from '@/lib/audio/beep';
import { useClockOffset } from '@/hooks/use-clock-offset';
import { useStudioRoom } from '@/hooks/use-studio-room';
import { GreenRoom } from '@/components/green-room';
import { Studio } from '@/components/studio';
import { Notice, Panel, Spinner } from '@/components/ui';
import type { Room as StudioRoomDoc } from '@/types';

const HEARTBEAT_MS = 60_000;

type Stage = 'loading' | 'green' | 'studio';

export function RoomClient({ roomId }: { roomId: string }) {
  const auth = useAuth();
  const [stage, setStage] = useState<Stage>('loading');
  const [roomDoc, setRoomDoc] = useState<StudioRoomDoc | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [displayName, setDisplayName] = useState('');
  const [headphonesConfirmed, setHeadphonesConfirmed] = useState(false);
  const [micCheckSkipped, setMicCheckSkipped] = useState(false);

  const [capture, setCapture] = useState<CaptureStream | null>(null);
  const [captureError, setCaptureError] = useState<CaptureError | null>(null);
  const [acquiring, setAcquiring] = useState(false);
  const [videoDeviceId, setVideoDeviceId] = useState<string | undefined>(undefined);
  const [audioDeviceId, setAudioDeviceId] = useState<string | undefined>(undefined);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const { devices, refresh: refreshDevices } = useDevices(true);
  const studio = useStudioRoom(roomId, capture);

  const isHost = Boolean(roomDoc && auth.user && roomDoc.hostUid === auth.user.uid);

  const clock = useClockOffset();

  // Measured here rather than inside the meter, so one AnalyserNode covers the
  // green room AND the whole session. The peak it ends up with is what gets
  // stored on the track, which is only worth anything if it kept listening
  // after the person stopped looking at the meter.
  const micLevel = useMicLevel(capture?.audioTrack ?? null);

  const recording = useRecording({
    room: studio.room,
    capture,
    roomId,
    participantUid: auth.user?.uid ?? '',
    displayName: sanitizeDisplayName(displayName) || 'Guest',
    isHost,
    clockOffset: clock.offset,
    micPeakDb: micLevel.sessionPeakDb,
  });

  const captureRef = useRef<CaptureStream | null>(null);
  captureRef.current = capture;

  // Anyone holding the link gets an identity: hosts keep their Google account,
  // guests are signed in anonymously so the server can authorize them.
  useEffect(() => {
    if (auth.status !== 'signed-out') return;
    void signInAsGuest('Guest').catch((error: unknown) => {
      setLoadError(error instanceof Error ? error.message : 'Could not sign in');
    });
  }, [auth.status]);

  // Load the room document once we have an identity.
  useEffect(() => {
    if (auth.status !== 'signed-in' || !auth.user) return;
    if (!isValidRoomId(roomId)) {
      setLoadError('That room link is not valid.');
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const snapshot = await getDoc(doc(firestore(), paths.rooms, roomId));
        if (cancelled) return;
        if (!snapshot.exists()) {
          setLoadError('That room does not exist. Ask the host for a fresh link.');
          return;
        }
        setRoomDoc(asRoom(snapshot.id, snapshot.data() as Record<string, unknown>));
        setStage('green');
      } catch (error) {
        if (cancelled) return;
        setLoadError(
          error instanceof Error ? error.message : 'Could not load that room from Firestore.',
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [auth.status, auth.user, roomId]);

  // Seed the name field from the signed-in account, once.
  const nameSeeded = useRef(false);
  useEffect(() => {
    if (nameSeeded.current || !auth.user) return;
    const fromAccount = auth.user.isAnonymous ? '' : (auth.user.displayName ?? '');
    if (fromAccount) {
      setDisplayName(fromAccount);
      nameSeeded.current = true;
    }
  }, [auth.user]);

  const acquire = useCallback(
    async (nextVideoId?: string, nextAudioId?: string) => {
      setAcquiring(true);
      setCaptureError(null);
      // Release the previous devices first: Chrome will not hand us a second
      // 1080p stream from the same camera while the first one is live.
      stopStream(captureRef.current?.stream ?? null);
      setCapture(null);
      try {
        const next = await acquireCaptureStream(nextVideoId, nextAudioId);
        setCapture(next);
        setVideoDeviceId(next.videoTrack.getSettings().deviceId ?? nextVideoId);
        setAudioDeviceId(next.audioTrack.getSettings().deviceId ?? nextAudioId);
        // Labels only become readable once permission has been granted.
        await refreshDevices();
        console.info('[capture]', next.report);
      } catch (error) {
        setCaptureError(
          error instanceof CaptureError
            ? error
            : new CaptureError('Could not open the camera or microphone.', 'unknown'),
        );
      } finally {
        setAcquiring(false);
      }
    },
    [refreshDevices],
  );

  // Open devices once we are in the green room.
  const acquireStarted = useRef(false);
  useEffect(() => {
    if (stage !== 'green' || acquireStarted.current) return;
    acquireStarted.current = true;
    void acquire();
  }, [stage, acquire]);

  // Release devices when the page goes away.
  useEffect(() => {
    return () => {
      stopStream(captureRef.current?.stream ?? null);
    };
  }, []);

  const handleJoin = useCallback(async () => {
    if (!auth.user || !capture || !roomDoc) return;
    const cleanName = sanitizeDisplayName(displayName);
    if (cleanName.length < 2) {
      setJoinError('Please enter your name.');
      return;
    }

    setJoining(true);
    setJoinError(null);
    try {
      // Create and resume the audio context while we are still inside the
      // click. Chrome suspends a context created outside a user gesture, and a
      // suspended context schedules nothing — so the countdown beep, which is
      // scheduled minutes later with no gesture in sight, would simply never
      // sound.
      await unlockAudio();

      if (auth.user.isAnonymous) await signInAsGuest(cleanName);

      // The participant document is what the server checks before it will mint
      // a LiveKit token or a presigned upload URL, so it has to exist first.
      await setDoc(
        participantDoc(firestore(), roomId, auth.user.uid),
        {
          displayName: cleanName,
          role: isHost ? 'host' : 'guest',
          joinedAt: serverTimestamp(),
          lastSeenAt: serverTimestamp(),
          capture: capture.report,
        },
        { merge: true },
      );

      await studio.connect();
      setStage('studio');
    } catch (error) {
      setJoinError(error instanceof Error ? error.message : 'Could not enter the studio.');
    } finally {
      setJoining(false);
    }
  }, [auth.user, capture, displayName, isHost, roomDoc, roomId, studio]);

  const handleLeave = useCallback(async () => {
    // Stop and flush before dropping the connection: the final chunk is worth
    // more than a fast exit.
    if (recording.localState === 'recording' || recording.localState === 'starting') {
      const confirmed = window.confirm(
        'You are still recording. Leaving stops your recording. Continue?',
      );
      if (!confirmed) return;
    } else if (!recording.safeToLeave && recording.uploadState === 'uploading') {
      // Leaving the studio keeps the page open, so the upload continues — but
      // people read "Leave" as "done", so say it out loud.
      const confirmed = window.confirm(
        'Your recording is still uploading. It will keep uploading as long as this tab stays ' +
          'open, but closing the tab now would leave it unfinished. Leave the studio anyway?',
      );
      if (!confirmed) return;
    }
    await studio.disconnect();
    setStage('green');
  }, [studio, recording.localState, recording.safeToLeave, recording.uploadState]);

  // Presence heartbeat, so the host's participant list does not go stale.
  useEffect(() => {
    if (stage !== 'studio' || !auth.user) return;
    const uid = auth.user.uid;
    const beat = () =>
      void setDoc(
        participantDoc(firestore(), roomId, uid),
        { lastSeenAt: serverTimestamp() },
        { merge: true },
      ).catch(() => undefined);
    const timer = setInterval(beat, HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [stage, auth.user, roomId]);

  if (loadError) {
    return (
      <div className="mx-auto flex min-h-screen max-w-xl items-center px-6">
        <Panel className="w-full">
          <Notice tone="error" title="Cannot open this room">
            <p>{loadError}</p>
          </Notice>
        </Panel>
      </div>
    );
  }

  if (stage === 'loading' || !roomDoc) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner label="Opening the room…" />
      </div>
    );
  }

  if (stage === 'studio' && studio.room && capture) {
    return (
      <Studio
        room={studio.room}
        roomName={roomDoc.name}
        isHost={isHost}
        capture={capture}
        drifts={studio.drifts}
        micMutedInCall={studio.micMutedInCall}
        cameraMutedInCall={studio.cameraMutedInCall}
        onToggleMic={() => void studio.setMicMutedInCall(!studio.micMutedInCall)}
        onToggleCamera={() => void studio.setCameraMutedInCall(!studio.cameraMutedInCall)}
        onLeave={() => void handleLeave()}
        recording={recording}
        clock={clock}
        micLevel={micLevel}
      />
    );
  }

  return (
    <GreenRoom
      roomName={roomDoc.name}
      isHost={isHost}
      displayName={displayName}
      onDisplayNameChange={setDisplayName}
      capture={capture}
      micLevel={micLevel}
      captureError={captureError}
      acquiring={acquiring}
      devices={devices}
      videoDeviceId={videoDeviceId}
      audioDeviceId={audioDeviceId}
      onSelectVideo={(id) => void acquire(id, audioDeviceId)}
      onSelectAudio={(id) => void acquire(videoDeviceId, id)}
      headphonesConfirmed={headphonesConfirmed}
      onHeadphonesConfirmedChange={setHeadphonesConfirmed}
      micCheckSkipped={micCheckSkipped}
      onSkipMicCheck={() => setMicCheckSkipped(true)}
      onRetry={() => void acquire(videoDeviceId, audioDeviceId)}
      onJoin={() => void handleJoin()}
      joining={joining || studio.status === 'connecting'}
      joinError={joinError ?? studio.error}
    />
  );
}
