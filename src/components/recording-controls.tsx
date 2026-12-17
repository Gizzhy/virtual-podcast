'use client';

import type { ParticipantRecordingState, UploadState } from '@/lib/livekit/signals';
import { QUALITY_FLOOR } from '@/lib/capture-config';
import type { RecordingController } from '@/hooks/use-recording';
import type { ClockSync } from '@/hooks/use-clock-offset';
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

const UPLOAD_LABELS: Record<UploadState, string> = {
  idle: 'not started',
  uploading: 'uploading',
  complete: 'in R2',
  failed: 'failed',
};

function uploadTone(state: UploadState): string {
  switch (state) {
    case 'complete':
      return 'text-emerald-300';
    case 'failed':
      return 'text-red-300';
    case 'uploading':
      return 'text-accent';
    default:
      return 'text-ink-400';
  }
}

function percent(uploaded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((uploaded / total) * 100));
}

/** Thin progress bar, used per person and for the local track. */
function ProgressBar({ value, tone }: { value: number; tone: 'accent' | 'ok' | 'bad' }) {
  const colour =
    tone === 'ok' ? 'bg-emerald-400' : tone === 'bad' ? 'bg-rec' : 'bg-accent';
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-ink-800">
      <div
        className={`h-full rounded-full transition-[width] duration-300 ${colour}`}
        style={{ width: `${value}%` }}
      />
    </div>
  );
}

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
            <div key={peer.identity} className="space-y-1 py-1">
              <StatRow
                label={peer.displayName}
                value={
                  <span className={stateTone(peer.state)}>
                    {STATE_LABELS[peer.state]} · {peer.chunks} chunks · {formatBytes(peer.bytes)}
                    {peer.drifts > 0 ? ` · ${peer.drifts} drift(s)` : ''}
                    {peer.frameRate !== null ? (
                      <span className={peer.lowFrameRate ? 'text-amber-300' : undefined}>
                        {' '}
                        · {peer.frameRate} fps
                      </span>
                    ) : null}
                  </span>
                }
              />
              <ProgressBar
                value={percent(peer.uploadedBytes, peer.bytes)}
                tone={
                  peer.uploadState === 'failed'
                    ? 'bad'
                    : peer.uploadState === 'complete'
                      ? 'ok'
                      : 'accent'
                }
              />
              <p className="text-right font-mono text-[11px] text-ink-400">
                <span className={uploadTone(peer.uploadState)}>
                  {UPLOAD_LABELS[peer.uploadState]}
                </span>{' '}
                {formatBytes(peer.uploadedBytes)} / {formatBytes(peer.bytes)} ·{' '}
                {percent(peer.uploadedBytes, peer.bytes)}%
              </p>
            </div>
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

      {controller.peers.some((peer) => peer.lowFrameRate) ? (
        <Notice tone="warn" title="Someone's camera is dropping frames">
          <p>
            {controller.peers
              .filter((peer) => peer.lowFrameRate)
              .map((peer) => `${peer.displayName} (${peer.frameRate ?? '?'} fps)`)
              .join(', ')}
            . Below {QUALITY_FLOOR.minFrameRate} fps usually means a dim room: the camera is
            lengthening its exposure, which also adds motion blur. Ask them to add light.
          </p>
        </Notice>
      ) : null}

      {controller.peers.some((peer) => peer.uploadState === 'failed') ? (
        <Notice tone="error" title="An upload has failed">
          <p>
            {controller.peers
              .filter((peer) => peer.uploadState === 'failed')
              .map((peer) => peer.displayName)
              .join(', ')}
            . Their chunks are still on their own machine, so nothing is lost yet — ask them to
            keep the tab open and reload it to resume.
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
export function LocalRecordingPanel({
  controller,
  clock,
}: {
  controller: RecordingController;
  clock: ClockSync;
}) {
  return (
    <Panel className="space-y-4">
      <h2 className="text-sm font-semibold text-white">Your local recording</h2>

      {controller.safeToLeave && controller.bytes > 0 ? (
        <Notice tone="ok" title="Safe to leave">
          <p>
            Everything you recorded has been accepted by R2. You can close this tab.
          </p>
        </Notice>
      ) : null}

      {controller.resumedTrackCount > 0 ? (
        <Notice tone="info" title="Resuming an earlier upload">
          <p>
            Found {controller.resumedTrackCount} recording
            {controller.resumedTrackCount === 1 ? '' : 's'} on this machine that had not finished
            uploading, and picked up where {controller.resumedTrackCount === 1 ? 'it' : 'they'}{' '}
            left off. Keep this tab open until the bars below reach 100%.
          </p>
        </Notice>
      ) : null}

      {controller.unclaimedTracks.length > 0 ? (
        <Notice tone="warn" title="Older recordings are waiting for a decision">
          <p>
            {controller.unclaimedTracks.length} recording
            {controller.unclaimedTracks.length === 1 ? '' : 's'} on this machine{' '}
            {controller.unclaimedTracks.length === 1 ? 'was' : 'were'} made before uploading
            existed, so {controller.unclaimedTracks.length === 1 ? 'it has' : 'they have'} never
            been sent anywhere. Upload or discard{' '}
            {controller.unclaimedTracks.length === 1 ? 'it' : 'them'} below — until you choose,{' '}
            {controller.unclaimedTracks.length === 1 ? 'it is' : 'they are'} left out of the
            automatic resume so {controller.unclaimedTracks.length === 1 ? 'it' : 'they'} cannot
            make a healthy session look broken.
          </p>
          <ul className="space-y-2 pt-2">
            {controller.unclaimedTracks.map((track) => (
              <li
                key={track.trackId}
                className="rounded-lg border border-ink-700 bg-ink-800 p-3"
              >
                <p className="font-mono text-xs text-ink-200">
                  {track.displayName} · {formatClock(track.startedAtEpoch)}
                </p>
                <p className="font-mono text-[11px] text-ink-400">
                  {track.chunkCount} chunks · {formatBytes(track.bytes)} · {track.width}×
                  {track.height} · session {track.sessionId}
                </p>
                <div className="mt-2 flex gap-2">
                  <Button
                    variant="secondary"
                    disabled={controller.busyTrackId === track.trackId}
                    onClick={() => void controller.claimTrack(track.trackId)}
                  >
                    {controller.busyTrackId === track.trackId ? 'Uploading…' : 'Upload'}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => void controller.downloadTrack(track.trackId)}
                  >
                    Download
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => void controller.discardTrack(track.trackId)}
                  >
                    Discard
                  </Button>
                </div>
              </li>
            ))}
          </ul>
          <p className="pt-1 text-xs opacity-80">
            An old recording whose session has since been closed may be refused by the server. If
            that happens, download it and discard it here — the file itself is still perfectly
            good.
          </p>
        </Notice>
      ) : null}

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
          label="Uploaded"
          value={
            <span className={uploadTone(controller.uploadState)}>
              {formatBytes(controller.uploadedBytes)} · {UPLOAD_LABELS[controller.uploadState]}
            </span>
          }
        />
        <StatRow
          label="Frame rate"
          value={
            controller.frameRate ? (
              <span className={controller.frameRate.low ? 'text-amber-300' : undefined}>
                {controller.frameRate.average} fps avg · {controller.frameRate.min} min
              </span>
            ) : (
              '—'
            )
          }
        />
        <StatRow
          label="Clock vs server"
          value={
            clock.offset ? (
              <span className={clock.offset.uncertaintyMs > 60 ? 'text-amber-300' : undefined}>
                {clock.offset.offsetMs >= 0 ? '+' : ''}
                {clock.offset.offsetMs} ms ±{clock.offset.uncertaintyMs}
              </span>
            ) : clock.measuring ? (
              'measuring…'
            ) : (
              'unknown'
            )
          }
        />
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

      {controller.uploadState !== 'idle' && controller.bytes > 0 ? (
        <div className="space-y-1">
          <ProgressBar
            value={percent(
              controller.uploadedBytes + controller.uploadInFlightBytes,
              controller.bytes,
            )}
            tone={
              controller.uploadState === 'failed'
                ? 'bad'
                : controller.uploadState === 'complete'
                  ? 'ok'
                  : 'accent'
            }
          />
          <p className="text-right font-mono text-[11px] text-ink-400">
            {percent(controller.uploadedBytes, controller.bytes)}% uploaded
            {controller.uploadInFlightBytes > 0
              ? ` · ${formatBytes(controller.uploadInFlightBytes)} sending`
              : ''}
          </p>
        </div>
      ) : null}

      {clock.offset && clock.offset.uncertaintyMs > 60 ? (
        <Notice tone="warn" title="Your clock offset is uncertain">
          <p>
            The fastest round trip to the server was {clock.offset.minRoundTripMs} ms, so this
            machine&rsquo;s position on the session timeline is only known to within about{' '}
            {clock.offset.uncertaintyMs} ms — more than a frame at 30 fps.
          </p>
          <p className="text-xs opacity-80">
            The recording is unaffected; only its automatic alignment is. A wired connection, or
            closing whatever else is using the network, usually fixes it.{' '}
            <button className="text-accent underline" onClick={() => void clock.remeasure()}>
              Measure again
            </button>
          </p>
        </Notice>
      ) : null}

      {controller.frameRate?.low ? (
        <Notice tone="warn" title="Your camera is dropping frames">
          <p>
            Delivering {controller.frameRate.average} fps on average, below{' '}
            {QUALITY_FLOOR.minFrameRate}. Webcams lengthen their exposure in dim light, which costs
            frame rate and adds motion blur.
          </p>
          <p className="text-xs opacity-80">
            Add light or face a window or lamp, and turn off any &ldquo;low light
            compensation&rdquo; or auto-exposure option in your camera settings. The recording is
            still valid — it is converted to constant 30 fps when rendered.
          </p>
        </Notice>
      ) : null}

      {controller.uploadState === 'failed' ? (
        <Notice tone="error" title="Upload failed">
          {controller.uploads
            .filter((upload) => upload.state === 'failed' && upload.error)
            .map((upload) => (
              <p key={upload.trackId} className="font-mono text-[11px] break-words">
                {upload.error}
              </p>
            ))}
          <p>
            Your recording is still complete on this machine. Press Retry upload below, or reload
            the page and it will resume on its own. Do not clear your browser data.
          </p>
        </Notice>
      ) : null}

      {!controller.persistentStorage ? (
        <Notice tone="info" title="Storage is not marked persistent">
          <p>
            Expected on a site you have just opened. Chrome grants persistent storage silently
            once a site is bookmarked, installed, or visited often, and refuses until then —
            there is no prompt to accept.
          </p>
          <p className="text-xs opacity-80">
            It only matters if Chrome runs short of disk, and even then it evicts the
            least-recently-used site first. Chunks are uploaded continuously while you record, so
            the window where eviction could cost anything is small. Bookmark this page if you want
            it granted.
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
              // Prefer the running uploader's numbers over the stored record.
              // The record is a snapshot; a background upload moves between
              // snapshots, and reading only the snapshot is what made a
              // perfectly healthy resume look frozen for a whole recording.
              const live =
                controller.uploads.find((upload) => upload.trackId === track.trackId) ?? null;
              const uploadedBytes = live ? live.uploadedBytes : track.uploadedBytes;
              const inFlightBytes = live?.inFlightBytes ?? 0;
              const uploadState = live?.state ?? track.uploadState;
              const uploadComplete = track.uploadComplete || uploadState === 'complete';
              const uploadError = live?.error ?? track.uploadError;
              // In flight counts towards the bar but not towards the confirmed
              // figure: those bytes are on the wire, not yet acknowledged.
              const barPercent = percent(uploadedBytes + inFlightBytes, track.bytes);
              const alongsideLiveRecording =
                uploadState === 'uploading' && controller.localState === 'recording';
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
                    {track.measuredFrameRate !== null
                      ? ` · ${track.measuredFrameRate} fps avg`
                      : ''}
                    {track.drifts.length > 0 ? ` · ${track.drifts.length} drift(s)` : ''}
                  </p>
                  <p className="font-mono text-[11px]">
                    <span className={uploadTone(uploadComplete ? 'complete' : uploadState)}>
                      {uploadComplete ? 'in R2' : UPLOAD_LABELS[uploadState]}
                    </span>{' '}
                    <span className="text-ink-400">
                      {formatBytes(uploadedBytes)} / {formatBytes(track.bytes)} ·{' '}
                      {percent(uploadedBytes, track.bytes)}%
                      {inFlightBytes > 0 ? ` · +${formatBytes(inFlightBytes)} sending` : ''}
                    </span>
                  </p>
                  {!uploadComplete ? (
                    <ProgressBar
                      value={barPercent}
                      tone={uploadState === 'failed' ? 'bad' : 'accent'}
                    />
                  ) : null}
                  {alongsideLiveRecording ? (
                    <p className="mt-1 text-[11px] text-ink-400">
                      Uploading in the background, at the same time as the live recording. Both
                      share this machine&rsquo;s upload bandwidth, so this one may be slow.
                    </p>
                  ) : null}
                  {uploadError ? (
                    <p className="mt-1 font-mono text-[11px] break-words text-red-300">
                      {uploadError}
                    </p>
                  ) : null}
                  {track.uploadRestartRequired ? (
                    <p className="mt-1 text-[11px] text-amber-300">
                      This upload was written in uneven parts, which R2 will not accept. Retrying
                      sends the recording again from the start.
                    </p>
                  ) : null}
                  <div className="mt-2 flex flex-wrap gap-2">
                    {!uploadComplete ? (
                      <Button
                        disabled={
                          controller.busyTrackId === track.trackId || uploadState === 'uploading'
                        }
                        onClick={() => void controller.retryUpload(track.trackId)}
                      >
                        {controller.busyTrackId === track.trackId || uploadState === 'uploading'
                          ? 'Uploading…'
                          : uploadState === 'failed'
                            ? 'Retry upload'
                            : 'Finish upload'}
                      </Button>
                    ) : null}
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
