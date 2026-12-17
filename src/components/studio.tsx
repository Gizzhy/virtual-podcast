'use client';

import { RoomAudioRenderer, RoomContext, useConnectionState, useParticipants } from '@livekit/components-react';
import { ConnectionState, type Room } from 'livekit-client';
import type { SettingsDrift } from '@/lib/media/capture';
import type { CaptureStream } from '@/lib/media/capture';
import type { RecordingController } from '@/hooks/use-recording';
import type { ClockSync } from '@/hooks/use-clock-offset';
import type { MicLevel } from '@/hooks/use-mic-level';
import { recordingClipWarning, shouldWarnWhileRecording } from '@/lib/media/mic-check';
import { VideoGrid } from './video-grid';
import { RecIndicator } from './rec-indicator';
import { HostRecordingControls, LocalRecordingPanel } from './recording-controls';
import { Button, Notice, Panel, StatRow } from './ui';

export interface StudioProps {
  readonly room: Room;
  readonly roomName: string;
  readonly isHost: boolean;
  readonly capture: CaptureStream;
  readonly drifts: readonly SettingsDrift[];
  readonly micMutedInCall: boolean;
  readonly cameraMutedInCall: boolean;
  readonly onToggleMic: () => void;
  readonly onToggleCamera: () => void;
  readonly onLeave: () => void;
  readonly recording: RecordingController;
  readonly micLevel: MicLevel;
  readonly clock: ClockSync;
}

/**
 * Full-screen 3-2-1 before recording starts.
 *
 * Driven by the session's zero point in server time, so every participant's
 * numbers change at the same instant rather than each counting from the moment
 * their own packet arrived.
 */
function Countdown({ seconds }: { seconds: number }) {
  return (
    <div
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-ink-900/90 backdrop-blur-sm"
      role="status"
      aria-live="assertive"
      aria-label={`Recording starts in ${seconds}`}
    >
      <span className="font-mono text-[10rem] leading-none font-bold text-white tabular-nums">
        {seconds}
      </span>
      <p className="mt-4 text-sm tracking-wide text-ink-300 uppercase">Recording starts</p>
    </div>
  );
}

function ConnectionBadge() {
  const state = useConnectionState();
  const label: Record<ConnectionState, string> = {
    [ConnectionState.Disconnected]: 'Disconnected',
    [ConnectionState.Connecting]: 'Connecting',
    [ConnectionState.Connected]: 'Live',
    [ConnectionState.Reconnecting]: 'Reconnecting',
    [ConnectionState.SignalReconnecting]: 'Reconnecting',
  };
  const tone =
    state === ConnectionState.Connected
      ? 'bg-emerald-500/15 text-emerald-300'
      : state === ConnectionState.Disconnected
        ? 'bg-red-500/15 text-red-300'
        : 'bg-amber-500/15 text-amber-300';
  return (
    <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${tone}`}>{label[state]}</span>
  );
}

function HostControlsWithCount({ controller }: { controller: RecordingController }) {
  const participants = useParticipants();
  return <HostRecordingControls controller={controller} participantCount={participants.length} />;
}

function ParticipantList() {
  const participants = useParticipants();
  return (
    <Panel className="space-y-1">
      <h2 className="mb-2 text-sm font-semibold text-white">
        In the room ({participants.length})
      </h2>
      {participants.map((participant) => (
        <StatRow
          key={participant.identity}
          label={`${participant.name || participant.identity}${participant.isLocal ? ' (you)' : ''}`}
          value={participant.isMicrophoneEnabled ? 'mic on' : 'mic off'}
        />
      ))}
    </Panel>
  );
}

export function Studio(props: StudioProps) {
  const {
    room,
    roomName,
    isHost,
    capture,
    drifts,
    micMutedInCall,
    cameraMutedInCall,
    onToggleMic,
    onToggleCamera,
    onLeave,
    recording,
    clock,
    micLevel,
  } = props;

  const isRecording = recording.localState === 'recording' || recording.localState === 'starting';

  // Only clipping interrupts somebody mid-session. Being a little quiet can
  // be repaired afterwards and is not worth a message on screen while they
  // are presenting; clipping cannot be repaired, so the sooner they know the
  // less of it there is.
  const clipWarning = shouldWarnWhileRecording(micLevel.clipEvents, isRecording)
    ? recordingClipWarning(micLevel.clipEvents)
    : null;

  return (
    <RoomContext.Provider value={room}>
      <RoomAudioRenderer />
      {recording.countdown !== null ? <Countdown seconds={recording.countdown} /> : null}
      <RecIndicator
        recording={isRecording}
        startedAtEpoch={recording.localStartedAtEpoch}
        warning={
          recording.drifts.length > 0
            ? 'Your camera changed resolution during this recording.'
            : recording.frameRate?.low
              ? `Your camera is delivering ${recording.frameRate.average} fps. Add light if you can.`
              : null
        }
      />
      <div className="mx-auto max-w-6xl px-6 py-8">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-white">{roomName}</h1>
            <p className="text-xs text-ink-400">
              {isHost ? 'Host' : 'Guest'} &middot; monitoring at low resolution, recording locally at
              full quality
            </p>
          </div>
          <div className="flex items-center gap-2">
            <ConnectionBadge />
            <Button variant="ghost" onClick={onLeave}>
              Leave
            </Button>
          </div>
        </header>

        {clipWarning ? (
          <div className="mb-4">
            <Notice tone="warn" title={clipWarning.text}>
              <p>{clipWarning.remedy}</p>
            </Notice>
          </div>
        ) : null}

        {!recording.safeToLeave &&
        recording.uploadState === 'uploading' &&
        recording.localState !== 'recording' ? (
          <div className="mb-4">
            <Notice tone="warn" title="Still uploading — do not close this tab">
              <p>
                Your recording is complete on this machine but has not finished reaching R2. The
                panel on the right shows progress, and &ldquo;Safe to leave&rdquo; appears when it
                is done.
              </p>
            </Notice>
          </div>
        ) : null}

        {drifts.length > 0 ? (
          <div className="mb-4">
            <Notice tone="error" title="Your camera changed resolution mid-session">
              {drifts.map((drift, index) => (
                <p key={index}>
                  {drift.from.width}&times;{drift.from.height}@{drift.from.frameRate} &rarr;{' '}
                  {drift.to.width}&times;{drift.to.height}@{drift.to.frameRate}
                </p>
              ))}
              <p className="pt-1 text-xs">
                Close any other app using the camera. If this happens during a recording, tell the
                host: the affected track will need extra work in the render step.
              </p>
            </Notice>
          </div>
        ) : null}

        <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,1fr)]">
          <div className="space-y-4">
            <VideoGrid />
            <div className="flex flex-wrap gap-2">
              <Button variant={micMutedInCall ? 'danger' : 'secondary'} onClick={onToggleMic}>
                {micMutedInCall ? 'Unmute in call' : 'Mute in call'}
              </Button>
              <Button variant={cameraMutedInCall ? 'danger' : 'secondary'} onClick={onToggleCamera}>
                {cameraMutedInCall ? 'Show camera in call' : 'Hide camera in call'}
              </Button>
            </div>
            <p className="text-xs text-ink-400">
              Muting affects the live call only. Your local recording keeps running regardless, so
              nothing is lost from your own track.
            </p>
          </div>

          <div className="space-y-4">
            {isHost ? <HostControlsWithCount controller={recording} /> : null}
            <LocalRecordingPanel controller={recording} clock={clock} />
            <ParticipantList />
            <Panel className="space-y-1">
              <h2 className="mb-2 text-sm font-semibold text-white">Your recording source</h2>
              <StatRow
                label="Resolution"
                value={`${capture.report.width}×${capture.report.height}`}
              />
              <StatRow label="Frame rate" value={`${capture.report.frameRate} fps`} />
              <StatRow label="Audio" value={`${capture.report.audioSampleRate ?? '?'} Hz`} />
              <StatRow label="Format" value={capture.report.recordingMimeType ?? 'unknown'} />
              <StatRow
                label="Settings stable"
                value={drifts.length === 0 ? 'yes' : `no (${drifts.length} change(s))`}
              />
            </Panel>
            {!isHost ? (
              <Notice tone="info" title="The host controls recording">
                Your camera and microphone are recorded on this machine when the host starts, and
                the REC badge appears at the top of the screen. Keep this tab open and in the
                foreground.
              </Notice>
            ) : null}
          </div>
        </div>
      </div>
    </RoomContext.Provider>
  );
}
