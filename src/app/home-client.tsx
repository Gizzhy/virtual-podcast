'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { collection, doc, getDocs, limit, orderBy, query, serverTimestamp, setDoc, where } from 'firebase/firestore';
import { signInWithGoogle, signOutCurrentUser } from '@/lib/auth';
import { firestore } from '@/lib/firebase/client';
import { asRoom, paths } from '@/lib/firebase/schema';
import { shortId } from '@/lib/ids';
import { useAuth } from '@/hooks/use-auth';
import { Button, Field, Notice, Panel, Spinner, TextInput } from '@/components/ui';
import type { Room } from '@/types';

export function HomeClient() {
  const auth = useAuth();
  const [roomName, setRoomName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rooms, setRooms] = useState<readonly Room[]>([]);
  const [copied, setCopied] = useState<string | null>(null);

  const loadRooms = useCallback(async (uid: string) => {
    try {
      const snapshot = await getDocs(
        query(
          collection(firestore(), paths.rooms),
          where('hostUid', '==', uid),
          orderBy('createdAt', 'desc'),
          limit(20),
        ),
      );
      setRooms(
        snapshot.docs.map((entry) => asRoom(entry.id, entry.data() as Record<string, unknown>)),
      );
    } catch (cause) {
      console.warn('[home] could not list rooms', cause);
    }
  }, []);

  useEffect(() => {
    if (auth.status !== 'signed-in' || !auth.user || auth.user.isAnonymous) {
      setRooms([]);
      return;
    }
    void loadRooms(auth.user.uid);
  }, [auth.status, auth.user, loadRooms]);

  const createRoom = useCallback(async () => {
    if (!auth.user || auth.user.isAnonymous) return;
    setCreating(true);
    setError(null);
    try {
      const id = shortId();
      const name = roomName.trim().length > 0 ? roomName.trim() : 'Untitled session';
      await setDoc(doc(firestore(), paths.rooms, id), {
        hostUid: auth.user.uid,
        name,
        createdAt: serverTimestamp(),
        activeSessionId: null,
      });
      setRoomName('');
      await loadRooms(auth.user.uid);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the room.');
    } finally {
      setCreating(false);
    }
  }, [auth.user, loadRooms, roomName]);

  const copyLink = useCallback(async (id: string) => {
    const url = `${window.location.origin}/r/${id}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(id);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError(`Could not copy. The link is ${url}`);
    }
  }, []);

  if (auth.status === 'loading') {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner label="Loading…" />
      </div>
    );
  }

  const signedInAsHost = auth.status === 'signed-in' && auth.user && !auth.user.isAnonymous;

  return (
    <main className="mx-auto max-w-3xl px-6 py-14">
      <header className="mb-10">
        <h1 className="text-3xl font-semibold text-white">Studio</h1>
        <p className="mt-2 max-w-xl text-sm text-ink-400">
          Everyone in the room is recorded locally in full quality and uploaded as they talk, so you
          end up with one clean, time-aligned track per person instead of a compressed call
          recording.
        </p>
      </header>

      {error ? (
        <div className="mb-6">
          <Notice tone="error" title="Something went wrong">
            <p>{error}</p>
          </Notice>
        </div>
      ) : null}

      {!signedInAsHost ? (
        <Panel className="space-y-4">
          <h2 className="text-lg font-semibold text-white">Host sign-in</h2>
          <p className="text-sm text-ink-400">
            Sign in with Google to create a room. Your guests do not need an account — they just
            open the link and type their name.
          </p>
          <Button
            onClick={() => {
              setError(null);
              void signInWithGoogle().catch((cause: unknown) =>
                setError(cause instanceof Error ? cause.message : 'Google sign-in failed'),
              );
            }}
          >
            Continue with Google
          </Button>
        </Panel>
      ) : (
        <div className="space-y-6">
          <Panel className="space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="text-lg font-semibold text-white">New room</h2>
                <p className="text-sm text-ink-400">
                  Signed in as {auth.user?.displayName ?? auth.user?.email}
                </p>
              </div>
              <Button variant="ghost" onClick={() => void signOutCurrentUser()}>
                Sign out
              </Button>
            </div>
            <Field label="Room name" hint="Only you see this; it labels the session afterwards.">
              <TextInput
                value={roomName}
                onChange={(event) => setRoomName(event.target.value)}
                placeholder="e.g. Episode 14 — pilot"
                maxLength={80}
              />
            </Field>
            <Button onClick={() => void createRoom()} disabled={creating}>
              {creating ? 'Creating…' : 'Create room'}
            </Button>
          </Panel>

          <Panel className="space-y-3">
            <h2 className="text-lg font-semibold text-white">Your rooms</h2>
            {rooms.length === 0 ? (
              <p className="text-sm text-ink-400">No rooms yet.</p>
            ) : (
              <ul className="divide-y divide-ink-700">
                {rooms.map((room) => (
                  <li key={room.id} className="flex flex-wrap items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-white">{room.name}</p>
                      <p className="truncate font-mono text-xs text-ink-400">/r/{room.id}</p>
                    </div>
                    <Button variant="ghost" onClick={() => void copyLink(room.id)}>
                      {copied === room.id ? 'Copied' : 'Copy link'}
                    </Button>
                    <Link
                      className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-ink-950 hover:bg-accent/90"
                      href={`/r/${room.id}`}
                    >
                      Open
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <p className="text-xs text-ink-400">
            <Link className="text-accent hover:underline" href="/sessions">
              Past sessions and downloads
            </Link>{' '}
            arrive in Phase 4.
          </p>
        </div>
      )}
    </main>
  );
}
