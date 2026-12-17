'use client';

import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInAnonymously,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import { firebaseAuth } from './firebase/client';

export type AuthStatus = 'loading' | 'signed-out' | 'signed-in';

export function watchAuth(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(firebaseAuth(), callback);
}

/** Host sign-in. */
export async function signInWithGoogle(): Promise<User> {
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const result = await signInWithPopup(firebaseAuth(), provider);
  return result.user;
}

/**
 * Guest sign-in. From the guest's point of view they only type a name; behind
 * it they get an anonymous Firebase uid, which is what every server route
 * authorizes against. Without this, any holder of the room URL could mint
 * LiveKit tokens and presigned R2 upload URLs.
 */
export async function signInAsGuest(displayName: string): Promise<User> {
  const auth = firebaseAuth();
  const existing = auth.currentUser;
  const user = existing ?? (await signInAnonymously(auth)).user;
  if (user.displayName !== displayName) {
    await updateProfile(user, { displayName });
  }
  return user;
}

export async function signOutCurrentUser(): Promise<void> {
  await signOut(firebaseAuth());
}

export async function currentIdToken(): Promise<string> {
  const auth = firebaseAuth();
  // On a cold load the SDK restores the signed-in session asynchronously, and
  // currentUser is null until it does. Anything that fires on mount would
  // otherwise throw "Not signed in" against a perfectly valid session — which
  // is how crash recovery broke: the resume scan ran before auth was restored,
  // the upload was marked failed, and nothing re-ran the scan.
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) throw new Error('Not signed in');
  return user.getIdToken();
}

/** fetch() wrapper that attaches the Firebase ID token. */
export async function authedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = await currentIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}
