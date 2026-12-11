'use client';

import { useMicLevel } from '@/hooks/use-mic-level';

/**
 * Mic level meter. With autoGainControl off (a requirement for clean
 * recordings), input level is the user's problem to solve at the interface, so
 * the meter has to show both a healthy range and clipping explicitly.
 */
export function MicMeter({ track }: { track: MediaStreamTrack | null }) {
  const { level, peak, hasSignal, clipping } = useMicLevel(track);
  const percent = Math.round(level * 100);
  const peakPercent = Math.round(peak * 100);

  return (
    <div className="space-y-1.5">
      <div className="relative h-3 w-full overflow-hidden rounded-full bg-ink-800">
        {/* Healthy band: roughly -24 to -6 dBFS in this mapping. */}
        <div className="pointer-events-none absolute inset-y-0 left-[60%] w-[30%] border-x border-emerald-500/30 bg-emerald-500/10" />
        <div
          className={`h-full rounded-full transition-[width] duration-75 ${
            clipping ? 'bg-rec' : 'bg-emerald-400'
          }`}
          style={{ width: `${percent}%` }}
        />
        <div
          className="absolute inset-y-0 w-0.5 bg-white/70"
          style={{ left: `${peakPercent}%` }}
          aria-hidden
        />
      </div>
      <p className="text-xs text-ink-400">
        {clipping ? (
          <span className="font-semibold text-rec">
            Clipping. Turn your input gain down at the interface or move back from the mic.
          </span>
        ) : hasSignal ? (
          'Speak normally and aim for the green band.'
        ) : (
          'Say something — no input detected yet.'
        )}
      </p>
    </div>
  );
}
