import { NextResponse } from 'next/server';
import {
  errorStatus,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  verifyBearerToken,
} from '@/lib/firebase/admin';
import { isValidId, isValidRoomId } from '@/lib/ids';

export class BadRequestError extends Error {
  readonly status = 400;
}

/**
 * Shared wrapper for authenticated JSON routes.
 *
 * Expected failures (bad input, wrong user, missing document) return their own
 * message; anything else is logged server-side and answered with a generic
 * message, so internal details never leak to a guest's browser.
 */
export async function handleJsonRoute<T>(
  label: string,
  request: Request,
  handler: (context: { uid: string; body: Record<string, unknown> }) => Promise<T>,
): Promise<NextResponse> {
  try {
    const decoded = await verifyBearerToken(request);
    const parsed = (await request.json().catch(() => ({}))) as unknown;
    const body =
      typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const result = await handler({ uid: decoded.uid, body });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const status = error instanceof BadRequestError ? 400 : errorStatus(error);
    const expected =
      error instanceof BadRequestError ||
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError ||
      error instanceof NotFoundError;
    if (!expected) console.error(`[${label}]`, error);
    return NextResponse.json(
      { error: expected && error instanceof Error ? error.message : 'Request failed' },
      { status },
    );
  }
}

export function requireRoomId(body: Record<string, unknown>): string {
  const roomId = typeof body.roomId === 'string' ? body.roomId : '';
  if (!isValidRoomId(roomId)) throw new BadRequestError('Invalid roomId');
  return roomId;
}

export function requireSessionId(body: Record<string, unknown>): string {
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!isValidId(sessionId)) throw new BadRequestError('Invalid sessionId');
  return sessionId;
}
