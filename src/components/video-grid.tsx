'use client';

import { useTracks, VideoTrack, useIsSpeaking } from '@livekit/components-react';
import { Track, type Participant } from 'livekit-client';
import type { TrackReference } from '@livekit/components-core';

/**
 * Column count per participant count. Deliberately matches the layouts the
 * render script produces for final.mp4, so what the host sees in the studio is
 * the shape of the grid they will get out.
 */
function gridClass(count: number): string {
  if (count <= 1) return 'grid-cols-1';
  if (count === 2) return 'grid-cols-1 md:grid-cols-2';
  if (count <= 4) return 'grid-cols-2';
  return 'grid-cols-2 lg:grid-cols-3';
}

function Tile({ trackRef, isLocal }: { trackRef: TrackReference; isLocal: boolean }) {
  const participant: Participant = trackRef.participant;
  const speaking = useIsSpeaking(participant);
  const name = participant.name || participant.identity;

  return (
    <div
      className={`relative aspect-video overflow-hidden rounded-xl border bg-ink-900 transition-colors ${
        speaking ? 'border-emerald-400/70' : 'border-ink-700'
      }`}
    >
      <VideoTrack
        trackRef={trackRef}
        className={`h-full w-full object-cover ${isLocal ? 'mirrored' : ''}`}
      />
      <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/80 to-transparent px-3 py-2">
        <span className="truncate text-xs font-medium text-white">
          {name}
          {isLocal ? ' (you)' : ''}
        </span>
        {participant.isMicrophoneEnabled ? null : (
          <span className="rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-ink-200 uppercase">
            muted in call
          </span>
        )}
      </div>
    </div>
  );
}

export function VideoGrid() {
  const tracks = useTracks([Track.Source.Camera]);

  if (tracks.length === 0) {
    return (
      <div className="flex aspect-video items-center justify-center rounded-xl border border-ink-700 bg-ink-900">
        <p className="text-sm text-ink-400">Waiting for cameras…</p>
      </div>
    );
  }

  return (
    <div className={`grid gap-3 ${gridClass(tracks.length)}`}>
      {tracks.map((trackRef) => (
        <Tile
          key={`${trackRef.participant.identity}-${trackRef.publication.trackSid}`}
          trackRef={trackRef}
          isLocal={trackRef.participant.isLocal}
        />
      ))}
    </div>
  );
}
