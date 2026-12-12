'use client';

import type { ParticipantRecordingState } from '@/lib/livekit/signals';
import type { RecordingController } from '@/hooks/use-recording';
import { formatBytes, formatClock, formatDuration } from './format';
import { Button, Notice, Panel, StatRow } from './ui';

const STATE_LABELS: Record<ParticipantRecordingState, string> = {
  idle: 'idle',
  starting: 'starting',
  recording: 'recording',
  stopping: 'finishing',
  ready: 'ready',
  error: 'error',
};

function stateTone(state: ParticipantRecordingState): string {
  switch (state) {
    case 'recording':
      return 'text-rec';
    case 'ready':
      return 'text-emerald-300';
    case 'error':
      return 'text-red-300';
    default:
      return 'text-ink-400';
  }
}

/** Host-only start/stop plus the per-person view assembled from data messages. */
export function HostRecordingControls({
  controller,
  participantCount,
}: {
  controller: RecordingController;
  participantCount: number;
}) {
  const recording = controller.localState === 'recording' || controller.sessionId !== null;
  const notReady = controller.peers.filter(
    (peer) => peer.state !== 'recording' && peer.state !== 'ready',
  );

  return (
    <Panel className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-white">Recording</h2>
        <span className={`text-xs font-semibold uppercase ${stateTone(controller.localState)}`}>
          {STATE_LABELS[controller.localState]}
        </span>
      </div>

      {recording ? (
        <Button
          variant="danger"
          className="w-full"
          onClick={() => void controller.stopRecording()}
          disabled={controller.busy}
        >
          {controller.busy ? 'Stopping…' : 'Stop recording everyone'}
        </Button>
      ) : (
        <Button
          className="w-full"
          onClick={() => void controller.startRecording()}
          disabled={controller.busy}
        >
          {controller.busy ? 'Starting…' : 'Start recording everyone'}
        </Button>
      )}

      <div className="space-y-1">
        <StatRow label="Session" value={controller.sessionId ?? '—'} />
        <StatRow label="Started (server)" value={formatClock(controller.startedAtServer)} />
        <StatRow label="In the room" value={`${participantCount}`} />
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-medium tracking-wide text-ink-400 uppercase">
          Per person ({controller.peers.length + 1})
        </h3>
        <div className="space-y-1">
          <StatRow
            label="You"
            value={
              <span className={stateTone(controller.localState)}>
                {STATE_LABELS[controller.localState]} · {controller.chunks} chunks ·{' '}
                {formatBytes(controller.bytes)}
              </span>
            }
          />
          {controller.peers.map((peer) => (
            <StatRow
              key={peer.identity}
              label={peer.displayName}
              value={
                <span className={stateTone(peer.state)}>
                  {STATE_LABELS[peer.state]} · {peer.chunks} chunks · {formatBytes(peer.bytes)}
                  {peer.drifts > 0 ? ` · ${peer.drifts} drift(s)` : ''}
                </span>
              }
            />
          ))}
          {controller.peers.length === 0 ? (
            <p className="text-xs text-ink-400">
              No reports from other participants yet. They appear within a few seconds of recording
              starting.
            </p>
          ) : null}
        </div>
      </div>

      {recording && notReady.length > 0 ? (
        <Notice tone="warn" title="Not everyone is recording">
          <p>
            {notReady.map((peer) => peer.displayName).join(', ')} —{' '}
            {notReady.length === 1 ? 'has' : 'have'} not confirmed a running recorder.
          </p>
        </Notice>
      ) : null}

      {controller.peers.some((peer) => peer.drifts > 0) ? (
        <Notice tone="error" title="A camera changed resolution mid-recording">
          <p>
            {controller.peers
              .filter((peer) => peer.drifts > 0)
              .map((peer) => peer.displayName)
              .join(', ')}
            . Those tracks need checking before you rely on them.
          </p>
        </Notice>
      ) : null}
    </Panel>
  );
}

/** Everyone's own view: local recorder state, storage, and saved tracks. */
export function LocalRecordingPanel({ controller }: { controller: RecordingController }) {
  return (
    <Panel className="space-y-4">
      <h2 className="text-sm font-semibold text-white">Your local recording</h2>

      <div className="space-y-1">
        <StatRow
          label="State"
          value={
            <span className={stateTone(controller.localState)}>
              {STATE_LABELS[controller.localState]}
            </span>
          }
        />
        <StatRow label="Chunks written" value={`${controller.chunks}`} />
        <StatRow label="Size on disk" value={formatBytes(controller.bytes)} />
        <StatRow
          label="Storage"
          value={
            controller.storage
              ? `${formatBytes(controller.storage.usageBytes)} of ${formatBytes(controller.storage.quotaBytes)}`
              : 'unknown'
          }
        />
        <StatRow
          label="Eviction-proof"
          value={controller.persistentStorage ? 'yes' : 'no (best effort)'}
        />
      </div>

      {!controller.persistentStorage ? (
        <Notice tone="warn" title="Storage is not marked persistent">
          <p>
            Chrome has not granted persistent storage, so it could evict stored chunks under disk
            pressure. Keep disk space free and save your track promptly after recording.
          </p>
        </Notice>
      ) : null}

      {controller.error ? (
        <Notice tone="error" title="Recording problem">
          <p>{controller.error}</p>
        </Notice>
      ) : null}

      {controller.drifts.length > 0 ? (
        <Notice tone="error" title="Your camera changed resolution during this recording">
          {controller.drifts.map((drift, index) => (
            <p key={index}>
              {drift.from.width}×{drift.from.height}@{drift.from.frameRate} →{' '}
              {drift.to.width}×{drift.to.height}@{drift.to.frameRate}
            </p>
          ))}
          <p className="pt-1 text-xs">Tell the host. This track will need extra work to use.</p>
        </Notice>
      ) : null}

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-medium tracking-wide text-ink-400 uppercase">
            Saved on this machine
          </h3>
          <button
            className="text-xs text-accent hover:underline"
            onClick={() => void controller.refreshTracks()}
          >
            Refresh
          </button>
        </div>

        {controller.completedTracks.length === 0 ? (
          <p className="text-xs text-ink-400">Nothing stored locally.</p>
        ) : (
          <ul className="space-y-2">
            {controller.completedTracks.map((track) => {
              const duration =
                track.endedAtEpoch && track.startedAtEpoch
                  ? formatDuration(track.endedAtEpoch - track.startedAtEpoch)
                  : 'still open';
              return (
                <li key={track.trackId} className="rounded-lg border border-ink-700 bg-ink-800 p-3">
                  <p className="font-mono text-xs text-ink-200">
                    {track.displayName} · {duration}
                  </p>
                  <p className="font-mono text-[11px] text-ink-400">
                    {track.chunkCount} chunks · {formatBytes(track.bytes)} · {track.width}×
                    {track.height}@{track.frameRate} · .{track.extension}
                  </p>
                  <p className="font-mono text-[11px] text-ink-400">
                    started {formatClock(track.startedAtEpoch)}
                    {track.firstFrameAtEpoch
                      ? ` · first frame +${track.firstFrameAtEpoch - track.startedAtEpoch}ms`
                      : ''}
                    {track.drifts.length > 0 ? ` · ${track.drifts.length} drift(s)` : ''}
                  </p>
                  <div className="mt-2 flex gap-2">
                    <Button variant="secondary" onClick={() => void controller.downloadTrack(track.trackId)}>
                      Download
                    </Button>
                    <Button variant="ghost" onClick={() => void controller.discardTrack(track.trackId)}>
                      Discard
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Panel>
  );
}
