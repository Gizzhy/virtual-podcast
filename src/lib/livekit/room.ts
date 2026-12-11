import {
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  Track,
  VideoPresets,
  type RoomConnectOptions,
  type RoomOptions,
  type TrackPublishOptions,
} from 'livekit-client';
import { CAPTURE } from '@/lib/capture-config';

/**
 * Room options tuned for "the live call is a monitor, the recording is the
 * product".
 *
 * - adaptiveStream is ON: it only affects *subscriptions*, downgrading the
 *   layers we receive to match the size we render. With six people in a grid
 *   that is a large CPU saving on the decode side, and it never touches our
 *   local capture.
 *
 * - dynacast is OFF. It would save some upstream bandwidth by pausing simulcast
 *   layers nobody subscribes to, but it is publisher-side machinery that
 *   reaches into our sender while MediaRecorder is reading the same source.
 *   The bandwidth it saves is not worth any risk to the recording.
 *
 * - videoCaptureDefaults / audioCaptureDefaults are deliberately absent: we
 *   never let LiveKit open a device. We hand it tracks we opened ourselves.
 *
 * - stopLocalTrackOnUnpublish is OFF so that unpublishing (or a reconnect that
 *   republishes) can never stop a track that MediaRecorder is still reading.
 */
export function studioRoomOptions(): RoomOptions {
  return {
    adaptiveStream: true,
    dynacast: false,
    stopLocalTrackOnUnpublish: false,
    disconnectOnPageLeave: false,
    publishDefaults: {
      simulcast: true,
      videoCodec: 'vp8',
      videoEncoding: {
        maxBitrate: CAPTURE.livekit.maxBitrate,
        maxFramerate: CAPTURE.livekit.maxFramerate,
      },
      videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
      // Scale the *encode* down under congestion rather than asking the camera
      // for fewer pixels. This is the setting that keeps WebRTC's congestion
      // response away from our 1080p source track.
      degradationPreference: 'maintain-framerate',
      dtx: true,
      red: true,
      stopMicTrackOnMute: false,
      audioPreset: {
        maxBitrate: CAPTURE.recorder.audioBitsPerSecond,
      },
    },
  };
}

export function studioConnectOptions(): RoomConnectOptions {
  return { autoSubscribe: true };
}

export function createStudioRoom(): Room {
  return new Room(studioRoomOptions());
}

export interface PublishedTracks {
  readonly videoTrack: LocalVideoTrack;
  readonly audioTrack: LocalAudioTrack;
  /** The MediaStreamTrack clones handed to LiveKit, for diagnostics. */
  readonly publishedVideoSource: MediaStreamTrack;
  readonly publishedAudioSource: MediaStreamTrack;
}

/**
 * Publish clones of our capture tracks.
 *
 * We clone for two reasons. First, `track.stop()` on a clone does not stop the
 * original, so a LiveKit teardown or reconnect can never kill the recording
 * source. Second, mute state is per-track, so muting yourself in the call does
 * not punch a hole in your recording.
 *
 * Note what cloning does *not* buy: clones share one underlying source, so an
 * applyConstraints call on either side can still reconfigure both. That is why
 * we pass userProvidedTrack=true (LiveKit then treats the track as ours and
 * does not restart it), never call restartTrack/setDeviceId while recording,
 * and keep a VideoSettingsWatcher on the recording track regardless.
 */
export async function publishCaptureTracks(
  room: Room,
  videoSource: MediaStreamTrack,
  audioSource: MediaStreamTrack,
): Promise<PublishedTracks> {
  const publishedVideoSource = videoSource.clone();
  const publishedAudioSource = audioSource.clone();

  const videoTrack = new LocalVideoTrack(publishedVideoSource, undefined, true);
  const audioTrack = new LocalAudioTrack(publishedAudioSource, undefined, true);

  const videoOptions: TrackPublishOptions = {
    name: 'camera',
    source: Track.Source.Camera,
    simulcast: true,
    videoCodec: 'vp8',
    videoEncoding: {
      maxBitrate: CAPTURE.livekit.maxBitrate,
      maxFramerate: CAPTURE.livekit.maxFramerate,
    },
    videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
    degradationPreference: 'maintain-framerate',
  };

  const audioOptions: TrackPublishOptions = {
    name: 'microphone',
    source: Track.Source.Microphone,
    dtx: true,
    red: true,
    stopMicTrackOnMute: false,
  };

  await room.localParticipant.publishTrack(videoTrack, videoOptions);
  await room.localParticipant.publishTrack(audioTrack, audioOptions);

  return { videoTrack, audioTrack, publishedVideoSource, publishedAudioSource };
}

export async function unpublishCaptureTracks(
  room: Room,
  published: PublishedTracks | null,
): Promise<void> {
  if (!published) return;
  try {
    await room.localParticipant.unpublishTrack(published.videoTrack, true);
    await room.localParticipant.unpublishTrack(published.audioTrack, true);
  } catch (error) {
    console.warn('[livekit] unpublish failed', error);
  }
  published.publishedVideoSource.stop();
  published.publishedAudioSource.stop();
}

/** Log room-level events we care about while debugging a session. */
export function attachRoomDiagnostics(room: Room): () => void {
  const onQuality = (...args: unknown[]) => console.debug('[livekit] connection quality', ...args);
  const onReconnecting = () => console.warn('[livekit] reconnecting');
  const onReconnected = () => console.info('[livekit] reconnected');
  const onDisconnected = (...args: unknown[]) => console.warn('[livekit] disconnected', ...args);
  const onMediaDevicesError = (error: Error) =>
    console.error('[livekit] media devices error', error);

  room
    .on(RoomEvent.ConnectionQualityChanged, onQuality)
    .on(RoomEvent.Reconnecting, onReconnecting)
    .on(RoomEvent.Reconnected, onReconnected)
    .on(RoomEvent.Disconnected, onDisconnected)
    .on(RoomEvent.MediaDevicesError, onMediaDevicesError);

  return () => {
    room
      .off(RoomEvent.ConnectionQualityChanged, onQuality)
      .off(RoomEvent.Reconnecting, onReconnecting)
      .off(RoomEvent.Reconnected, onReconnected)
      .off(RoomEvent.Disconnected, onDisconnected)
      .off(RoomEvent.MediaDevicesError, onMediaDevicesError);
  };
}
