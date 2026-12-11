import { NextResponse } from 'next/server';
import { AccessToken } from 'livekit-server-sdk';
import {
  adminDb,
  errorStatus,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  verifyBearerToken,
} from '@/lib/firebase/admin';
import { isValidShortId, sanitizeDisplayName } from '@/lib/ids';
import type { TokenResponse } from '@/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name}`);
  return value;
}

interface Body {
  roomId?: unknown;
  displayName?: unknown;
}

/**
 * Mint a LiveKit join token.
 *
 * Authorization chain: a valid Firebase ID token (guests are anonymous users,
 * so they have one too) plus an existing participant document in the room the
 * caller is asking about. The display name on the token comes from the
 * participant document, not from the request body, so a participant cannot
 * impersonate another by passing a different name here.
 */
export async function POST(request: Request): Promise<NextResponse> {
  try {
    const decoded = await verifyBearerToken(request);
    const body = (await request.json().catch(() => ({}))) as Body;

    const roomId = typeof body.roomId === 'string' ? body.roomId : '';
    if (!isValidShortId(roomId)) {
      return NextResponse.json({ error: 'Invalid roomId' }, { status: 400 });
    }

    const db = adminDb();
    const roomSnap = await db.collection('rooms').doc(roomId).get();
    if (!roomSnap.exists) throw new NotFoundError('That room does not exist');

    const participantRef = db
      .collection('rooms')
      .doc(roomId)
      .collection('participants')
      .doc(decoded.uid);
    const participantSnap = await participantRef.get();
    if (!participantSnap.exists) {
      throw new ForbiddenError('Join the room from the green room before requesting a token');
    }

    const stored = participantSnap.data() ?? {};
    const displayName = sanitizeDisplayName(
      typeof stored.displayName === 'string' && stored.displayName.length > 0
        ? stored.displayName
        : typeof body.displayName === 'string'
          ? body.displayName
          : 'Guest',
    );
    const isHost = roomSnap.get('hostUid') === decoded.uid;

    const token = new AccessToken(
      requireEnv('LIVEKIT_API_KEY'),
      requireEnv('LIVEKIT_API_SECRET'),
      {
        identity: decoded.uid,
        name: displayName,
        // Long enough for a full session plus overruns; the room itself is the
        // access boundary, not the token lifetime.
        ttl: '6h',
        metadata: JSON.stringify({ role: isHost ? 'host' : 'guest', displayName }),
      },
    );

    token.addGrant({
      room: roomId,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      // Recording start/stop is broadcast over the data channel.
      canPublishData: true,
      canUpdateOwnMetadata: true,
    });

    const response: TokenResponse = {
      token: await token.toJwt(),
      url: requireEnv('NEXT_PUBLIC_LIVEKIT_URL'),
      identity: decoded.uid,
    };

    return NextResponse.json(response, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    const status = errorStatus(error);
    const message =
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError ||
      error instanceof NotFoundError
        ? error.message
        : 'Could not issue a LiveKit token';
    if (status === 500) console.error('[api/token]', error);
    return NextResponse.json({ error: message }, { status });
  }
}
