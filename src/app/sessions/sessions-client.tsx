'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  collection,
  getDocs,
  limit,
  orderBy,
  query,
  where,
} from 'firebase/firestore';
import { authedFetch } from '@/lib/auth';
import { firestore } from '@/lib/firebase/client';
import { asRecordingTrack, asSession, paths, sessionTracksQuery } from '@/lib/firebase/schema';
import {
  buildSessionTimeline,
  type ParticipantTimeline,
  type PlacedSegment,
  type SessionTimeline,
} from '@/lib/sessions/segments';
import { describeSettings } from '@/lib/render/settings';
import { useAuth } from '@/hooks/use-auth';
import { formatBytes, formatClock, formatDuration } from '@/components/format';
import { Button, Notice, Panel, Spinner, StatRow } from '@/components/ui';
import type { RecordingTrack, Session } from '@/types';

const SESSION_LIMIT = 50;

interface LoadedSession {
  readonly session: Session;
  readonly tracks: readonly RecordingTrack[];
  readonly timeline: SessionTimeline;
}

/** Relative position of a segment within the session, as a percentage. */
function bar(segment: PlacedSegment, durationMs: number): { left: string; width: string } {
  if (durationMs <= 0) return { left: '0%', width: '100%' };
  const left = Math.max(0, Math.min(100, (segment.startMs / durationMs) * 100));
  const width = Math.max(
    0.6,
    Math.min(100 - left, ((segment.durationMs ?? 0) / durationMs) * 100),
  );
  return { left: `${left}%`, width: `${width}%` };
}

/**
 * One person's row: a single bar with their segments on it.
 *
 * Drawn as one lane rather than one lane per segment, because that is what the
 * finished video will be — a person who dropped out is a gap in their own
 * track, not a second participant.
 */
function ParticipantRow({
  participant,
  durationMs,
  sessionId,
  onDownload,
  busyTrackId,
}: {
  participant: ParticipantTimeline;
  durationMs: number;
  sessionId: string;
  onDownload: (sessionId: string, track: RecordingTrack) => void;
  busyTrackId: string | null;
}) {
  return (
    <div className="space-y-2 border-t border-ink-700 py-3 first:border-t-0">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-medium text-white">
          {participant.displayName}
          {participant.fragmented ? (
            <span className="ml-2 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
              {participant.segments.length} segments
            </span>
          ) : null}
        </p>
        <p className="font-mono text-[11px] text-ink-400">
          {formatDuration(participant.recordedMs)} recorded
          {participant.missingMs > 1_000
            ? ` · ${formatDuration(participant.missingMs)} missing`
            : ''}
          {participant.uncertaintyMs > 0 ? ` · ±${participant.uncertaintyMs}ms` : ''}
        </p>
      </div>

      <div className="relative h-3 w-full overflow-hidden rounded-full bg-ink-800">
        {participant.segments.map((segment) => {
          const geometry = bar(segment, durationMs);
          return (
            <div
              key={segment.track.id}
              className={`absolute top-0 h-full rounded-full ${
                segment.unusable ? 'bg-red-500/60' : 'bg-accent'
              }`}
              style={{ left: geometry.left, width: geometry.width }}
              title={`Segment ${segment.track.segmentIndex + 1}: ${formatDuration(
                segment.durationMs ?? 0,
              )} from +${formatDuration(segment.startMs)}`}
            />
          );
        })}
      </div>

      <ul className="space-y-1">
        {participant.segments.map((segment) => (
          <li
            key={segment.track.id}
            className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-ink-400"
          >
            <span>
              #{segment.track.segmentIndex + 1} · +{formatDuration(segment.startMs)} ·{' '}
              {formatDuration(segment.durationMs ?? 0)} · {segment.track.width}×
              {segment.track.height}
              {segment.track.measuredFrameRate !== null
                ? `@${segment.track.measuredFrameRate}`
                : ''}{' '}
              · {formatBytes(segment.track.bytesUploaded)}
              {segment.track.audioChannelCount !== null
                ? ` · ${segment.track.audioChannelCount}ch`
                : ''}
              {segment.gapBeforeMs > 1_000 ? (
                <span className="text-amber-300">
                  {' '}
                  · {formatDuration(segment.gapBeforeMs)} gap before
                </span>
              ) : null}
              {segment.overlapMs > 0 ? (
                <span className="text-amber-300"> · {segment.overlapMs}ms overlap</span>
              ) : null}
              {segment.track.resolutionDrifts > 0 ? (
                <span className="text-red-300">
                  {' '}
                  · {segment.track.resolutionDrifts} resolution change(s)
                </span>
              ) : null}
            </span>
            {segment.unusable ? (
              <span className="text-red-300">
                {segment.track.state}
                {segment.track.error ? `: ${segment.track.error}` : ''}
              </span>
            ) : (
              <Button
                variant="ghost"
                disabled={busyTrackId === segment.track.id}
                onClick={() => onDownload(sessionId, segment.track)}
              >
                {busyTrackId === segment.track.id ? 'Preparing…' : 'Download'}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Delete, behind a confirm step that says what goes.
 *
 * Two clicks, and the second one is labelled with the thing it destroys rather
 * than with "OK", because the recordings under this session are the originals
 * — there is no second copy anywhere, and no undo. The confirmation lists what
 * will be deleted instead of asking an abstract question, which is the only
 * way the number of gigabytes gets in front of the person clicking.
 */
function DeleteSession({
  session,
  bytes,
  trackCount,
  busy,
  onDelete,
}: {
  session: Session;
  bytes: number;
  trackCount: number;
  busy: boolean;
  onDelete: (sessionId: string) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const live = session.state === 'recording' || session.state === 'countdown';

  if (!confirming) {
    return (
      <button
        className="text-xs text-ink-400 transition-colors hover:text-rec disabled:cursor-not-allowed disabled:opacity-60"
        onClick={() => setConfirming(true)}
        disabled={busy || live}
        title={live ? 'Stop the recording before deleting this session' : undefined}
      >
        Delete session
      </button>
    );
  }

  return (
    <div className="w-full space-y-3 rounded-lg border border-rec/40 bg-rec/5 p-3">
      <div>
        <p className="text-sm font-semibold text-white">Delete this session for good?</p>
        <p className="pt-1 text-xs text-ink-300">
          This deletes {trackCount} recording{trackCount === 1 ? '' : 's'} ({formatBytes(bytes)})
          from R2 and every record of the session. These are the original files — nothing else has
          a copy of them, and this cannot be undone.
        </p>
        <p className="pt-1 text-[11px] text-ink-500">
          Your backdrops are not touched. Anything already rendered into{' '}
          <code>renders/{session.id}/</code> on your own machine stays where it is.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="danger" disabled={busy} onClick={() => onDelete(session.id)}>
          {busy ? 'Deleting…' : 'Yes, delete the recordings'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
          Keep it
        </Button>
      </div>
    </div>
  );
}

function SessionCard({
  loaded,
  onDownload,
  onDelete,
  busyTrackId,
  deleting,
}: {
  loaded: LoadedSession;
  onDownload: (sessionId: string, track: RecordingTrack) => void;
  onDelete: (sessionId: string) => void;
  busyTrackId: string | null;
  deleting: boolean;
}) {
  const { session, timeline, tracks } = loaded;
  const bytes = tracks.reduce((total, track) => total + track.bytesUploaded, 0);
  const incomplete = tracks.filter((track) => track.state !== 'complete');

  return (
    <Panel className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-white">
            {formatClock(session.startedAtServer ?? session.createdAtServer)}
          </h2>
          <p className="font-mono text-[11px] text-ink-400">{session.id}</p>
        </div>
        <div className="flex items-center gap-3">
          <Link
            className="text-xs text-accent hover:underline"
            href={`/sessions/${session.id}/settings`}
          >
            Render settings
          </Link>
          <Link className="text-xs text-accent hover:underline" href={`/r/${session.roomId}`}>
            Open the room
          </Link>
        </div>
      </div>

      <div className="space-y-1">
        <StatRow label="Length" value={formatDuration(timeline.durationMs)} />
        <StatRow
          label="People"
          value={`${timeline.participants.length} · ${tracks.length} segment${
            tracks.length === 1 ? '' : 's'
          }`}
        />
        <StatRow label="In R2" value={formatBytes(bytes)} />
        <StatRow label="State" value={session.state} />
      </div>

      {tracks.length === 0 ? (
        <p className="text-xs text-ink-400">No tracks were recorded in this session.</p>
      ) : (
        <div>
          {timeline.participants.map((participant) => (
            <ParticipantRow
              key={participant.participantUid}
              participant={participant}
              durationMs={timeline.durationMs}
              sessionId={session.id}
              onDownload={onDownload}
              busyTrackId={busyTrackId}
            />
          ))}
        </div>
      )}

      {timeline.participants.some((participant) => participant.fragmented) ? (
        <Notice tone="info" title="Someone recorded in more than one segment">
          <p>
            A crash or a reconnect splits a person&rsquo;s recording in two. They are still one
            person: the render script places each segment at its own time and fills the gap with
            black and silence, so they stay in a single tile rather than becoming two.
          </p>
        </Notice>
      ) : null}

      {incomplete.length > 0 ? (
        <Notice tone="warn" title="Some segments never finished uploading">
          <ul className="space-y-1">
            {incomplete.map((track) => (
              <li key={track.id} className="font-mono text-[11px]">
                {track.displayName} #{track.segmentIndex + 1} — {track.state}
                {track.error ? `: ${track.error}` : ''}
              </li>
            ))}
          </ul>
          <p className="pt-1 text-xs opacity-80">
            The chunks are still on that person&rsquo;s own machine unless they cleared their
            browser data. Ask them to reopen the room; the upload resumes on its own.
          </p>
        </Notice>
      ) : null}

      <p className="font-mono text-[11px] text-ink-500">
        npm run render -- {session.id} --hw
      </p>
      <p className="text-[11px] text-ink-500">
        {session.renderSettings
          ? `Look: ${describeSettings(session.renderSettings)}`
          : 'No render settings saved yet — the render uses its defaults.'}
      </p>

      <div className="flex justify-end border-t border-ink-800 pt-3">
        <DeleteSession
          session={session}
          bytes={bytes}
          trackCount={tracks.length}
          busy={deleting}
          onDelete={onDelete}
        />
      </div>
    </Panel>
  );
}

export function SessionsClient() {
  const auth = useAuth();
  const [sessions, setSessions] = useState<readonly LoadedSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyTrackId, setBusyTrackId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<string | null>(null);

  const load = useCallback(async (uid: string) => {
    setLoading(true);
    setError(null);
    try {
      const db = firestore();
      const snapshot = await getDocs(
        query(
          collection(db, paths.sessions),
          where('hostUid', '==', uid),
          orderBy('createdAtServer', 'desc'),
          limit(SESSION_LIMIT),
        ),
      );

      // One tracks query per session. Fine at this scale, and the alternative
      // — a collection-group query — is deliberately denied by the rules,
      // because it is the one shape that could reach across rooms.
      //
      // sessionTracksQuery carries the hostUid filter the `list` rule requires;
      // see its comment for why a bare collection read is refused outright.
      const loaded = await Promise.all(
        snapshot.docs.map(async (document) => {
          const session = asSession(document.id, document.data());
          const trackSnapshot = await getDocs(sessionTracksQuery(db, session.id, uid));
          const tracks = trackSnapshot.docs.map((trackDoc) =>
            asRecordingTrack(trackDoc.id, trackDoc.data()),
          );
          return { session, tracks, timeline: buildSessionTimeline(session, tracks) };
        }),
      );
      setSessions(loaded);
    } catch (cause) {
      console.error('[sessions] could not load', cause);
      setError(cause instanceof Error ? cause.message : 'Could not load your sessions.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (auth.status !== 'signed-in' || !auth.user) return;
    void load(auth.user.uid);
  }, [auth.status, auth.user, load]);

  const download = useCallback(async (sessionId: string, track: RecordingTrack) => {
    setBusyTrackId(track.id);
    try {
      const response = await authedFetch('/api/download', {
        method: 'POST',
        body: JSON.stringify({ sessionId, trackId: track.id }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Could not prepare the download (${response.status})`);
      }
      const { url } = (await response.json()) as { url: string };
      // Navigating rather than fetching: the browser streams it straight to
      // disk, so a 2 GB segment never passes through the page's memory.
      window.location.assign(url);
    } catch (cause) {
      console.error('[sessions] download failed', cause);
      setError(cause instanceof Error ? cause.message : 'Could not prepare that download.');
    } finally {
      setBusyTrackId(null);
    }
  }, []);

  /**
   * Delete one session, everywhere it exists.
   *
   * The card is dropped from the list on success rather than the whole page
   * being reloaded: a reload would re-run one tracks query per session, and
   * the one thing we know for certain after this call is that this session is
   * gone. A failure leaves the card alone and says why, because a card that
   * vanished on a failed delete would be a lie about what happened.
   */
  const remove = useCallback(async (sessionId: string) => {
    setDeletingId(sessionId);
    setError(null);
    try {
      const response = await authedFetch('/api/sessions/delete', {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        error?: string;
        objectsDeleted?: number;
        bytesDeleted?: number;
      };
      if (!response.ok) {
        throw new Error(payload.error ?? `Could not delete that session (${response.status})`);
      }
      setSessions((current) => current.filter((entry) => entry.session.id !== sessionId));
      setDeleted(
        `Deleted ${payload.objectsDeleted ?? 0} recording(s), ` +
          `${formatBytes(payload.bytesDeleted ?? 0)}. ` +
          `Anything under renders/${sessionId}/ on this machine is untouched.`,
      );
    } catch (cause) {
      console.error('[sessions] delete failed', cause);
      setError(cause instanceof Error ? cause.message : 'Could not delete that session.');
    } finally {
      setDeletingId(null);
    }
  }, []);

  if (auth.status === 'loading') {
    return <Spinner label="Checking your sign-in…" />;
  }

  if (auth.status !== 'signed-in' || !auth.user) {
    return (
      <Panel>
        <Notice tone="info" title="Sign in to see your sessions">
          <p>
            Sessions belong to the host who recorded them.{' '}
            <Link className="text-accent underline" href="/">
              Sign in on the home page
            </Link>
            .
          </p>
        </Notice>
      </Panel>
    );
  }

  return (
    <div className="space-y-4">
      {error ? (
        <Notice tone="error" title="Could not load your sessions">
          <p>{error}</p>
          <p className="pt-1 text-xs opacity-80">
            A message about a missing index means Firestore needs the composite index in
            firestore.indexes.json — deploy it with{' '}
            <code>firebase deploy --only firestore:indexes</code>.
          </p>
          <Button
            variant="secondary"
            className="mt-2"
            onClick={() => auth.user && void load(auth.user.uid)}
          >
            Try again
          </Button>
        </Notice>
      ) : null}

      {deleted ? (
        <Notice tone="info" title="Session deleted">
          <p>{deleted}</p>
          <Button variant="secondary" className="mt-2" onClick={() => setDeleted(null)}>
            Dismiss
          </Button>
        </Notice>
      ) : null}

      {loading ? <Spinner label="Loading sessions…" /> : null}

      {!loading && sessions.length === 0 && !error ? (
        <Panel>
          <p className="text-sm text-ink-300">
            No sessions yet. Record one from a room and it appears here with every person&rsquo;s
            segments and download links.
          </p>
        </Panel>
      ) : null}

      {sessions.map((loaded) => (
        <SessionCard
          key={loaded.session.id}
          loaded={loaded}
          onDownload={(sessionId, track) => void download(sessionId, track)}
          onDelete={(sessionId) => void remove(sessionId)}
          busyTrackId={busyTrackId}
          deleting={deletingId === loaded.session.id}
        />
      ))}
    </div>
  );
}
