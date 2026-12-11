'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectionState, Room, RoomEvent } from 'livekit-client';
import { authedFetch } from '@/lib/auth';
import {
  attachRoomDiagnostics,
  createStudioRoom,
  publishCaptureTracks,
  studioConnectOptions,
  unpublishCaptureTracks,
  type PublishedTracks,
} from '@/lib/livekit/room';
import { VideoSettingsWatcher, type CaptureStream, type SettingsDrift } from '@/lib/media/capture';
import type { TokenResponse } from '@/types';

export type StudioStatus = 'idle' | 'connecting' | 'connected' | 'error';

export interface StudioRoomState {
  readonly room: Room | null;
  readonly status: StudioStatus;
  readonly error: string | null;
  readonly connectionState: ConnectionState;
  /** Any mid-stream change to the recording track's video settings. */
  readonly drifts: readonly SettingsDrift[];
  readonly connect: () => Promise<void>;
  readonly disconnect: () => Promise<void>;
  /**
   * Mute state for the *live call only*. These act on the published clones, so
   * muting yourself in the call never puts a hole in your own recording — which
   * is what you want when editing afterwards.
   */
  readonly micMutedInCall: boolean;
  readonly cameraMutedInCall: boolean;
  readonly setMicMutedInCall: (muted: boolean) => Promise<void>;
  readonly setCameraMutedInCall: (muted: boolean) => Promise<void>;
}

/**
 * Owns the LiveKit room lifecycle: token, connect, publish, teardown.
 *
 * The capture stream is passed in rather than opened here, so the camera is
 * opened exactly once per visit (in the green room) and the same tracks flow
 * into both the call and the recorder.
 */
export function useStudioRoom(roomId: string, capture: CaptureStream | null): StudioRoomState {
  const [room, setRoom] = useState<Room | null>(null);
  const [status, setStatus] = useState<StudioStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    ConnectionState.Disconnected,
  );
  const [drifts, setDrifts] = useState<readonly SettingsDrift[]>([]);
  const [micMutedInCall, setMicMutedState] = useState(false);
  const [cameraMutedInCall, setCameraMutedState] = useState(false);

  const publishedRef = useRef<PublishedTracks | null>(null);
  const detachDiagnosticsRef = useRef<(() => void) | null>(null);
  const watcherRef = useRef<VideoSettingsWatcher | null>(null);
  const connectingRef = useRef(false);

  const disconnect = useCallback(async () => {
    watcherRef.current?.stop();
    watcherRef.current = null;
    detachDiagnosticsRef.current?.();
    detachDiagnosticsRef.current = null;

    const current = room;
    if (current) {
      await unpublishCaptureTracks(current, publishedRef.current);
      publishedRef.current = null;
      await current.disconnect();
    }
    setRoom(null);
    setStatus('idle');
    setConnectionState(ConnectionState.Disconnected);
    setMicMutedState(false);
    setCameraMutedState(false);
  }, [room]);

  const connect = useCallback(async () => {
    if (!capture || connectingRef.current) return;
    connectingRef.current = true;
    setStatus('connecting');
    setError(null);

    let next: Room | null = null;
    try {
      const response = await authedFetch('/api/token', {
        method: 'POST',
        body: JSON.stringify({ roomId }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Token request failed (${response.status})`);
      }
      const { token, url } = (await response.json()) as TokenResponse;

      next = createStudioRoom();
      detachDiagnosticsRef.current = attachRoomDiagnostics(next);
      next.on(RoomEvent.ConnectionStateChanged, setConnectionState);

      await next.connect(url, token, studioConnectOptions());
      publishedRef.current = await publishCaptureTracks(
        next,
        capture.videoTrack,
        capture.audioTrack,
      );

      // Guard the *recording* track, not the published clone: this is the one
      // whose settings changing mid-session would corrupt a deliverable.
      const watcher = new VideoSettingsWatcher(capture.videoTrack, (drift) => {
        setDrifts((previous) => [...previous, drift]);
      });
      watcher.start();
      watcherRef.current = watcher;

      console.info(
        '[studio] published',
        `recording source ${capture.report.width}x${capture.report.height}@${capture.report.frameRate}`,
        '| published ladder capped at 360p',
      );

      setRoom(next);
      setStatus('connected');
    } catch (cause) {
      console.error('[studio] connect failed', cause);
      if (next) {
        await unpublishCaptureTracks(next, publishedRef.current);
        publishedRef.current = null;
        await next.disconnect().catch(() => undefined);
      }
      setRoom(null);
      setStatus('error');
      setError(cause instanceof Error ? cause.message : 'Could not join the live call');
    } finally {
      connectingRef.current = false;
    }
  }, [capture, roomId]);

  // Tear down on unmount only; we never want an in-flight session dropped by a
  // re-render.
  useEffect(() => {
    return () => {
      watcherRef.current?.stop();
      detachDiagnosticsRef.current?.();
    };
  }, []);

  const setMicMutedInCall = useCallback(async (muted: boolean) => {
    const track = publishedRef.current?.audioTrack;
    if (!track) return;
    await (muted ? track.mute() : track.unmute());
    setMicMutedState(muted);
  }, []);

  const setCameraMutedInCall = useCallback(async (muted: boolean) => {
    const track = publishedRef.current?.videoTrack;
    if (!track) return;
    await (muted ? track.mute() : track.unmute());
    setCameraMutedState(muted);
  }, []);

  return {
    room,
    status,
    error,
    connectionState,
    drifts,
    connect,
    disconnect,
    micMutedInCall,
    cameraMutedInCall,
    setMicMutedInCall,
    setCameraMutedInCall,
  };
}
