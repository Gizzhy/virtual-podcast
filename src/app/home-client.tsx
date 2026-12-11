'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import { signInWithGoogle, signOutCurrentUser } from '@/lib/auth';
import { firestore } from '@/lib/firebase/client';
import { asRoom, paths } from '@/lib/firebase/schema';
import { generateRoomId, parseRoomInput } from '@/lib/ids';
import { useAuth } from '@/hooks/use-auth';
import { Button, Field, Notice, Panel, Spinner, TextInput } from '@/components/ui';
import type { Room } from '@/types';

function JoinPanel() {
  const router = useRouter();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);

  const join = useCallback(() => {
    const roomId = parseRoomInput(value);
    if (!roomId) {
      setError('That does not look like a room link or id.');
      return;
    }
    setError(null);
    router.push(`/r/${roomId}`);
  }, [router, value]);

  return (
    <Panel className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-white">Join a room</h2>
        <p className="text-sm text-ink-400">
          Paste the link the host sent you, or just the room id. No account needed.
        </p>
      </div>
      <Field label="Room link or id">
        <TextInput
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            if (error) setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') join();
          }}
          placeholder="https://…/r/abc… or abc…"
          spellCheck={false}
          autoComplete="off"
        />
      </Field>
      {error ? <p className="text-xs text-rec">{error}</p> : null}
      <Button variant="secondary" onClick={join} disabled={value.trim().length === 0}>
        Join
      </Button>
    </Panel>
  );
}

export function HomeClient() {
  const auth = useAuth();
  const router = useRouter();
  const [roomName, setRoomName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rooms, setRooms] = useState<readonly Room[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const loadRooms = useCallback(async (uid: string) => {
    setListLoading(true);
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
      setListError(null);
    } catch (cause) {
      console.warn('[home] could not list rooms', cause);
      // This query needs the composite index in firestore.indexes.json. Listing
      // is a convenience: creating and joining rooms must not depend on it, so
      // the failure is reported here and nowhere else.
      const message = cause instanceof Error ? cause.message : String(cause);
      setListError(
        /requires an index/i.test(message)
          ? 'This list needs a Firestore composite index (rooms: hostUid ascending, createdAt descending). Deploy firestore.indexes.json, or follow the link in the browser console to create it.'
          : `Could not load your rooms: ${message}`,
      );
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    if (auth.status !== 'signed-in' || !auth.user || auth.user.isAnonymous) {
      setRooms([]);
      setListError(null);
      return;
    }
    void loadRooms(auth.user.uid);
  }, [auth.status, auth.user, loadRooms]);

  const createRoom = useCallback(async () => {
    if (!auth.user || auth.user.isAnonymous) return;
    setCreating(true);
    setError(null);
    try {
      const id = generateRoomId();
      const name = roomName.trim().length > 0 ? roomName.trim() : 'Untitled session';
      await setDoc(doc(firestore(), paths.rooms, id), {
        hostUid: auth.user.uid,
        name,
        createdAt: serverTimestamp(),
        activeSessionId: null,
      });
      setRoomName('');
      // Go straight into the room. Nothing here depends on the list query, so a
      // missing index can no longer strand a freshly created room.
      router.push(`/r/${id}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not create the room.');
      setCreating(false);
    }
  }, [auth.user, roomName, router]);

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

      <div className="space-y-6">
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
          <>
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
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !creating) void createRoom();
                  }}
                />
              </Field>
              <Button onClick={() => void createRoom()} disabled={creating}>
                {creating ? 'Creating…' : 'Create room and enter'}
              </Button>
            </Panel>

            <Panel className="space-y-3">
              <h2 className="text-lg font-semibold text-white">Your rooms</h2>
              {listError ? (
                <Notice tone="warn" title="Could not list your rooms">
                  <p>{listError}</p>
                  <Button
                    variant="ghost"
                    className="mt-2"
                    onClick={() => auth.user && void loadRooms(auth.user.uid)}
                  >
                    Retry
                  </Button>
                </Notice>
              ) : listLoading ? (
                <Spinner label="Loading rooms…" />
              ) : rooms.length === 0 ? (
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
          </>
        )}

        <JoinPanel />

        {signedInAsHost ? (
          <p className="text-xs text-ink-400">
            <Link className="text-accent hover:underline" href="/sessions">
              Past sessions and downloads
            </Link>{' '}
            arrive in Phase 4.
          </p>
        ) : null}
      </div>
    </main>
  );
}
