'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { measureClockOffset, type ClockOffset } from '@/lib/sync/clock';

/** Re-measure this often: laptop clocks drift, and a sleep/wake jumps them. */
const REMEASURE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * How far the local clock may jump before the stored offset is distrusted.
 *
 * A laptop coming out of sleep can correct its clock by seconds in one step.
 * The offset measured before that is then wrong by exactly that much, and
 * nothing about it looks stale — so the jump itself is the signal.
 */
const CLOCK_JUMP_TOLERANCE_MS = 2_000;

export interface ClockSync {
  readonly offset: ClockOffset | null;
  readonly measuring: boolean;
  readonly remeasure: () => Promise<void>;
}

/**
 * Keeps an estimate of serverTime − localTime.
 *
 * Measured on mount, then periodically, and again whenever something has
 * happened that could invalidate it: the network came back, the tab was
 * hidden and returned (a hidden tab is throttled and may have been asleep
 * along with the machine), or the wall clock jumped relative to a monotonic
 * reference.
 */
export function useClockOffset(): ClockSync {
  const [offset, setOffset] = useState<ClockOffset | null>(null);
  const [measuring, setMeasuring] = useState(false);
  const inFlightRef = useRef(false);

  const remeasure = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setMeasuring(true);
    try {
      const next = await measureClockOffset();
      if (next) setOffset(next);
    } finally {
      inFlightRef.current = false;
      setMeasuring(false);
    }
  }, []);

  useEffect(() => {
    void remeasure();
    const timer = setInterval(() => void remeasure(), REMEASURE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [remeasure]);

  // Watch for the wall clock moving against performance.now(), which does not
  // jump. Cheap, and it catches the sleep/wake case that nothing else does.
  useEffect(() => {
    let lastWall = Date.now();
    let lastMonotonic = performance.now();
    const timer = setInterval(() => {
      const wall = Date.now();
      const monotonic = performance.now();
      const drift = wall - lastWall - (monotonic - lastMonotonic);
      lastWall = wall;
      lastMonotonic = monotonic;
      if (Math.abs(drift) > CLOCK_JUMP_TOLERANCE_MS) {
        console.warn(`[clock] local clock jumped by ${Math.round(drift)}ms; re-measuring`);
        void remeasure();
      }
    }, 10_000);
    return () => clearInterval(timer);
  }, [remeasure]);

  useEffect(() => {
    const onOnline = () => void remeasure();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void remeasure();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [remeasure]);

  return { offset, measuring, remeasure };
}
