import { CAPTURE } from '@/lib/capture-config';

/**
 * Estimating the offset between this machine's clock and the server's.
 *
 * Everything about placing segments on a timeline rests on this. Each
 * participant records against their own `Date.now()`, which on a laptop that
 * has been asleep, or has a lazy NTP daemon, can be seconds away from anyone
 * else's. Without a common reference the tracks cannot be aligned at all, and
 * with a bad one they are aligned confidently to the wrong place — which is
 * worse, because nothing looks broken until the finished video is watched.
 *
 * The method is the standard NTP one, cut down to what a browser can do:
 *
 *     t0 ─── request ───▶ server reads its clock (tS) ─── response ───▶ t1
 *
 * If the network were symmetric, the server's clock at t1 would be
 * tS + rtt/2, so the offset is `tS + rtt/2 - t1`. The network is not
 * symmetric, which is the entire error term: a round trip that spends more
 * time outbound than inbound biases the estimate by half the difference. That
 * puts a hard bound of ±rtt/2 on any single probe, so the fastest probe is
 * always the most trustworthy one, and several probes are taken to find it.
 *
 * Median rather than mean, over the fastest half rather than all of them: a
 * single probe delayed by a retransmit or a busy main thread would drag a mean
 * a long way, and those outliers are always *late*, never early — the error is
 * one-sided, so trimming the slow tail is not cherry-picking.
 *
 * Accuracy in practice: Germany to a Vercel edge is roughly 20-40 ms of round
 * trip, so the offset lands within about ±15 ms. One frame at 30 fps is 33 ms.
 * That is good enough to place segments and to cut a grid, and not good enough
 * to align waveforms sample-exactly — which is what the per-segment timestamps
 * and the editor's own ears are for.
 */

export interface ClockProbe {
  /** Round-trip time in ms. */
  readonly roundTripMs: number;
  /** Estimated serverTime − localTime, in ms. */
  readonly offsetMs: number;
}

export interface ClockOffset {
  /** Add to a local epoch ms to get server epoch ms. */
  readonly offsetMs: number;
  /**
   * Half the fastest round trip: the hard bound on how wrong `offsetMs` can be
   * from network asymmetry alone. Report this, never hide it.
   */
  readonly uncertaintyMs: number;
  readonly minRoundTripMs: number;
  /** How many probes survived into the estimate. */
  readonly samples: number;
  /** Local time the measurement was taken, for staleness checks. */
  readonly measuredAtLocal: number;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/**
 * Reduce raw probes to one offset.
 *
 * Separated from the fetching so the arithmetic can be tested without a
 * network: this is the part that is easy to get subtly wrong and impossible to
 * eyeball afterwards.
 */
export function summarizeProbes(probes: readonly ClockProbe[]): ClockOffset | null {
  if (probes.length === 0) return null;

  const bySpeed = [...probes].sort((a, b) => a.roundTripMs - b.roundTripMs);
  // Keep the fastest half (at least one), because slow probes can only be
  // wrong in one direction and the bound on each is its own rtt/2.
  const keep = Math.max(1, Math.ceil(bySpeed.length / 2));
  const fastest = bySpeed.slice(0, keep);

  const minRoundTripMs = fastest[0]?.roundTripMs ?? 0;
  return {
    offsetMs: Math.round(median(fastest.map((probe) => probe.offsetMs))),
    uncertaintyMs: Math.round(minRoundTripMs / 2),
    minRoundTripMs: Math.round(minRoundTripMs),
    samples: fastest.length,
    measuredAtLocal: Date.now(),
  };
}

/** One round trip against /api/time. Returns null if it failed or timed out. */
async function probeOnce(signal: AbortSignal): Promise<ClockProbe | null> {
  const t0 = Date.now();
  try {
    const response = await fetch('/api/time', { cache: 'no-store', signal });
    if (!response.ok) return null;
    const { serverTime } = (await response.json()) as { serverTime?: unknown };
    const t1 = Date.now();
    if (typeof serverTime !== 'number' || !Number.isFinite(serverTime)) return null;

    const roundTripMs = t1 - t0;
    return {
      roundTripMs,
      // The server read its clock somewhere inside the round trip; assume the
      // midpoint, and carry rtt/2 as the error bound.
      offsetMs: serverTime + roundTripMs / 2 - t1,
    };
  } catch {
    return null;
  }
}

/**
 * Measure the offset with several sequential round trips.
 *
 * Sequential, not parallel, and deliberately so: parallel requests share the
 * same connection and queue behind each other, which inflates every round trip
 * except the first and destroys the one signal this depends on.
 */
export async function measureClockOffset(): Promise<ClockOffset | null> {
  const { clockProbeCount, clockProbeTimeoutMs } = CAPTURE.sync;
  const probes: ClockProbe[] = [];

  for (let i = 0; i < clockProbeCount; i += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), clockProbeTimeoutMs);
    const probe = await probeOnce(controller.signal);
    clearTimeout(timer);
    if (probe) probes.push(probe);
  }

  const summary = summarizeProbes(probes);
  if (summary) {
    console.info('[clock] offset measured', {
      offsetMs: summary.offsetMs,
      uncertaintyMs: summary.uncertaintyMs,
      minRoundTripMs: summary.minRoundTripMs,
      samples: `${summary.samples}/${probes.length}`,
    });
  } else {
    console.warn('[clock] could not measure the server offset');
  }
  return summary;
}

/** Local epoch ms to server epoch ms. Falls back to the local clock. */
export function toServerTime(localMs: number, offset: ClockOffset | null): number {
  return localMs + (offset?.offsetMs ?? 0);
}

/** Server epoch ms to local epoch ms. */
export function toLocalTime(serverMs: number, offset: ClockOffset | null): number {
  return serverMs - (offset?.offsetMs ?? 0);
}

/** Server time right now, as best we can tell. */
export function serverNow(offset: ClockOffset | null): number {
  return toServerTime(Date.now(), offset);
}
