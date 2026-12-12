import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Server clock, for the offset probe.
 *
 * Deliberately does nothing else: no auth, no database, no parsing. Every
 * millisecond this handler spends is asymmetric latency that the offset
 * calculation cannot distinguish from clock skew. Phase 4 takes the median of
 * several round trips against it.
 */
export function GET(): NextResponse {
  return NextResponse.json(
    { serverTime: Date.now() },
    {
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        'CDN-Cache-Control': 'no-store',
      },
    },
  );
}
