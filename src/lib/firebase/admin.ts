import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name}`);
  return value;
}

let cachedApp: App | null = null;

function adminApp(): App {
  if (cachedApp) return cachedApp;
  const existing = getApps();
  if (existing.length > 0 && existing[0]) {
    cachedApp = existing[0];
    return cachedApp;
  }
  cachedApp = initializeApp({
    credential: cert({
      projectId: requireEnv('FIREBASE_PROJECT_ID'),
      clientEmail: requireEnv('FIREBASE_CLIENT_EMAIL'),
      // Vercel stores newlines escaped; local .env files usually do too.
      privateKey: requireEnv('FIREBASE_PRIVATE_KEY').replace(/\\n/g, '\n'),
    }),
    projectId: requireEnv('FIREBASE_PROJECT_ID'),
  });
  return cachedApp;
}

export function adminDb(): Firestore {
  return getFirestore(adminApp());
}

/**
 * Verify the caller's Firebase ID token. Guests are anonymous users, so they
 * have a real uid even though they only typed a name — which is what lets
 * every privileged route (LiveKit tokens, R2 presigning) check membership
 * instead of trusting a name string from the client.
 */
export async function verifyBearerToken(request: Request): Promise<DecodedIdToken> {
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Bearer ')) {
    throw new UnauthorizedError('Missing Authorization: Bearer <firebase id token>');
  }
  const idToken = header.slice('Bearer '.length).trim();
  if (!idToken) throw new UnauthorizedError('Empty bearer token');
  try {
    return await getAuth(adminApp()).verifyIdToken(idToken);
  } catch {
    throw new UnauthorizedError('Invalid or expired Firebase ID token');
  }
}

export class UnauthorizedError extends Error {
  readonly status = 401;
}

export class ForbiddenError extends Error {
  readonly status = 403;
}

export class NotFoundError extends Error {
  readonly status = 404;
}

export function errorStatus(error: unknown): number {
  if (error instanceof UnauthorizedError) return 401;
  if (error instanceof ForbiddenError) return 403;
  if (error instanceof NotFoundError) return 404;
  return 500;
}
