'use client';

import { useEffect, useState } from 'react';

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/**
 * Recording indicator, shown to everyone and not just the host.
 *
 * People need to know they are being recorded without having to look for it,
 * and they need to know the moment it stops, so this is fixed to the viewport
 * rather than parked in a panel.
 */
export function RecIndicator({
  recording,
  startedAtEpoch,
  warning,
}: {
  recording: boolean;
  startedAtEpoch: number | null;
  warning?: string | null;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [recording]);

  if (!recording) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 top-4 z-50 flex flex-col items-center gap-2">
      <div className="flex items-center gap-2.5 rounded-full border border-rec/40 bg-rec/15 px-4 py-2 backdrop-blur">
        <span className="rec-dot h-2.5 w-2.5 rounded-full bg-rec" />
        <span className="text-sm font-bold tracking-wider text-rec uppercase">rec</span>
        <span className="font-mono text-sm text-white">
          {formatElapsed(startedAtEpoch ? now - startedAtEpoch : 0)}
        </span>
      </div>
      {warning ? (
        <div className="max-w-md rounded-lg border border-amber-700/60 bg-amber-950/80 px-3 py-2 text-center text-xs text-amber-200 backdrop-blur">
          {warning}
        </div>
      ) : null}
    </div>
  );
}
