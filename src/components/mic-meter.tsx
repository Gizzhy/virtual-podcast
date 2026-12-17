'use client';

import type { MicLevel } from '@/hooks/use-mic-level';
import { dbToMeter, MIC_LEVELS } from '@/lib/media/microphone';

const TONE_CLASS = {
  info: 'text-ink-400',
  ok: 'text-emerald-300',
  warn: 'text-amber-300',
  bad: 'text-rec',
} as const;

/**
 * Mic level meter with an explicit target zone.
 *
 * With autoGainControl off — a requirement for clean recordings — the input
 * level is the person's own problem to solve at the interface, so the meter
 * has to say what "right" looks like rather than just move. The band is drawn
 * from the same dBFS thresholds the verdict uses, so what you aim at and what
 * the app judges you on cannot drift apart.
 *
 * The real session that prompted this came back at about -50 LUFS. Nothing
 * here said so at the time, and the only fix left afterwards was 35 dB of gain
 * applied to the room as well as the voice.
 */
export function MicMeter({ level: mic }: { level: MicLevel }) {
  const { level, peak, sessionPeakDb, assessment } = mic;

  const zoneStart = dbToMeter(MIC_LEVELS.targetPeakMinDb) * 100;
  const zoneEnd = dbToMeter(MIC_LEVELS.targetPeakMaxDb) * 100;
  const quietMark = dbToMeter(MIC_LEVELS.quietPeakDb) * 100;

  const barTone =
    assessment.verdict === 'clipping'
      ? 'bg-rec'
      : assessment.verdict === 'quiet'
        ? 'bg-amber-400'
        : 'bg-emerald-400';

  return (
    <div className="space-y-1.5">
      <div className="relative h-3 w-full overflow-hidden rounded-full bg-ink-800">
        {/* Below this, speech is too quiet to record well. */}
        <div
          className="pointer-events-none absolute inset-y-0 left-0 bg-rec/10"
          style={{ width: `${quietMark}%` }}
        />
        {/* The target zone, from the same numbers the verdict uses. */}
        <div
          className="pointer-events-none absolute inset-y-0 border-x border-emerald-400/50 bg-emerald-500/15"
          style={{ left: `${zoneStart}%`, width: `${zoneEnd - zoneStart}%` }}
        />
        <div
          className={`h-full rounded-full transition-[width] duration-75 ${barTone}`}
          style={{ width: `${Math.round(level * 100)}%` }}
        />
        <div
          className="absolute inset-y-0 w-0.5 bg-white/70"
          style={{ left: `${Math.round(peak * 100)}%` }}
          aria-hidden
        />
      </div>

      <div className="flex items-baseline justify-between gap-3">
        <p className={`text-xs ${TONE_CLASS[assessment.tone]}`}>
          <span className="font-semibold">{assessment.text}</span>
          {assessment.remedy ? <span className="text-ink-400"> {assessment.remedy}</span> : null}
        </p>
        <p className="shrink-0 font-mono text-[11px] text-ink-500" title="Loudest sample so far">
          {sessionPeakDb > MIC_LEVELS.signalFloorDb ? `${Math.round(sessionPeakDb)} dBFS` : '—'}
        </p>
      </div>

      <p className="text-[11px] text-ink-500">
        Aim for your peaks to land in the green band ({MIC_LEVELS.targetPeakMinDb} to{' '}
        {MIC_LEVELS.targetPeakMaxDb} dBFS) while speaking normally.
      </p>
    </div>
  );
}
