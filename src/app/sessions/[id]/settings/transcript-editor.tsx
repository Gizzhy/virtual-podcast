'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getDoc } from 'firebase/firestore';
import { authedFetch } from '@/lib/auth';
import { firestore } from '@/lib/firebase/client';
import { transcriptDoc } from '@/lib/firebase/schema';
import { MAX_CUE_TEXT, type TranscriptCueRecord } from '@/lib/render/transcript';
import { useAuth } from '@/hooks/use-auth';
import { Button, Notice, Panel, Spinner } from '@/components/ui';

/**
 * Correct the transcript before it is burned in.
 *
 * Whisper mishears names, and names are exactly the words a listener notices.
 * The cue list is published by the render, corrected here, and read back by the
 * next render — which re-uses its cached transcript, so fixing a name costs a
 * re-encode and no transcription at all.
 *
 * This edits TEXT, not timing and not who said it. Timing came from the audio
 * and is not a judgement anybody should be second-guessing in a form; who said
 * it is decided by which track the words were found on, which is a stronger
 * signal than a reader's memory of the room. A cue that is wrong about the
 * speaker is removed here and reported by `--bleed-source` instead.
 */

interface StoredEdit {
  readonly text?: string;
  readonly removed?: boolean;
}

function readCues(data: Record<string, unknown> | undefined): TranscriptCueRecord[] {
  const raw = data?.cues;
  if (!Array.isArray(raw)) return [];
  const out: TranscriptCueRecord[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const cue = entry as Record<string, unknown>;
    if (typeof cue.key !== 'string' || typeof cue.text !== 'string') continue;
    out.push({
      key: cue.key,
      slug: typeof cue.slug === 'string' ? cue.slug : '',
      speaker: typeof cue.speaker === 'string' ? cue.speaker : '',
      participantUid: typeof cue.participantUid === 'string' ? cue.participantUid : '',
      startMs: typeof cue.startMs === 'number' ? cue.startMs : 0,
      endMs: typeof cue.endMs === 'number' ? cue.endMs : 0,
      text: cue.text,
    });
  }
  return out.sort((left, right) => left.startMs - right.startMs);
}

function readEdits(data: Record<string, unknown> | undefined): Record<string, StoredEdit> {
  const raw = data?.edits;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, StoredEdit> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    out[key] = {
      text: typeof entry.text === 'string' ? entry.text : undefined,
      removed: entry.removed === true,
    };
  }
  return out;
}

function timecode(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

export function TranscriptEditor({ sessionId }: { sessionId: string }) {
  const auth = useAuth();
  const [cues, setCues] = useState<readonly TranscriptCueRecord[]>([]);
  const [text, setText] = useState<Readonly<Record<string, string>>>({});
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  const [savedState, setSavedState] = useState<string>('{}');
  const [publishedAt, setPublishedAt] = useState<number | null>(null);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const snapshot = await getDoc(transcriptDoc(firestore(), sessionId));
      if (!snapshot.exists()) {
        setCues([]);
        setLoading(false);
        return;
      }
      const data = snapshot.data();
      const loaded = readCues(data);
      const stored = readEdits(data);
      setCues(loaded);
      setPublishedAt(typeof data?.publishedAtServer === 'number' ? data.publishedAtServer : null);

      const startingText: Record<string, string> = {};
      const startingRemoved = new Set<string>();
      for (const cue of loaded) {
        const edit = stored[cue.key];
        if (edit?.removed) startingRemoved.add(cue.key);
        startingText[cue.key] = edit?.text ?? cue.text;
      }
      setText(startingText);
      setRemoved(startingRemoved);
      setSavedState(JSON.stringify(stored));
    } catch (loadError) {
      setError(
        loadError instanceof Error ? loadError.message : 'Could not load the transcript.',
      );
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    if (auth.status !== 'signed-in' || !auth.user) return;
    void load();
  }, [auth.status, auth.user, load]);

  // What would be sent: only cues that actually differ from what Whisper heard.
  const pending = useMemo(() => {
    const edits: Record<string, StoredEdit> = {};
    for (const cue of cues) {
      if (removed.has(cue.key)) {
        edits[cue.key] = { removed: true };
        continue;
      }
      const current = (text[cue.key] ?? cue.text).replace(/\s+/g, ' ').trim();
      if (current.length > 0 && current !== cue.text) {
        edits[cue.key] = { text: current, removed: false };
      }
    }
    return edits;
  }, [cues, removed, text]);

  const dirty = JSON.stringify(pending) !== savedState;
  const tooLong = Object.values(pending).some((edit) => (edit.text ?? '').length > MAX_CUE_TEXT);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (needle.length === 0) return cues;
    return cues.filter(
      (cue) =>
        cue.text.toLowerCase().includes(needle) ||
        cue.speaker.toLowerCase().includes(needle) ||
        (text[cue.key] ?? '').toLowerCase().includes(needle),
    );
  }, [cues, filter, text]);

  const save = useCallback(async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const response = await authedFetch('/api/sessions/transcript', {
        method: 'POST',
        body: JSON.stringify({ sessionId, edits: pending }),
      });
      const payload = (await response.json()) as { error?: string; saved?: number };
      if (!response.ok) throw new Error(payload.error ?? 'Could not save the corrections.');
      setSavedState(JSON.stringify(pending));
      setNotice(
        `Saved ${payload.saved ?? 0} correction(s). They are applied the next time you render; ` +
          'the transcript itself is cached, so that costs a re-encode and no transcription.',
      );
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Could not save the corrections.');
    } finally {
      setSaving(false);
    }
  }, [pending, sessionId]);

  if (auth.status !== 'signed-in') return null;

  return (
    <Panel className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="text-sm font-semibold text-white">Transcript</h2>
        {cues.length > 0 && (
          <span className="text-xs text-ink-400">
            {cues.length} cue{cues.length === 1 ? '' : 's'}
            {publishedAt ? ` · from the render of ${new Date(publishedAt).toLocaleString()}` : ''}
          </span>
        )}
      </div>

      {loading && <Spinner />}

      {!loading && cues.length === 0 && (
        <Notice tone="info">
          No transcript yet. Run <code>npm run render -- {sessionId} --captions</code> once; it
          publishes the cue list here, and every later render reads your corrections back. The
          transcript is cached on the audio, so correcting a name costs a re-encode and no
          transcription.
        </Notice>
      )}

      {!loading && cues.length > 0 && (
        <>
          <p className="max-w-prose text-xs text-ink-400">
            Fix misheard words and names. Timing and who said it are not editable: the timing came
            from the audio, and the speaker is decided by whose track the words were found on,
            which is firmer than anybody&rsquo;s memory of the room. To take a caption off screen
            entirely, remove it — its words stay in that person&rsquo;s own .srt.
          </p>

          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Find a word or a name…"
            className="w-full rounded-md border border-ink-700 bg-ink-900 px-3 py-2 text-sm text-white placeholder:text-ink-500"
          />

          <div className="max-h-[32rem] space-y-1 overflow-y-auto pr-1">
            {visible.map((cue) => {
              const isRemoved = removed.has(cue.key);
              const current = text[cue.key] ?? cue.text;
              const changed = !isRemoved && current.trim() !== cue.text;
              return (
                <div
                  key={cue.key}
                  className={`flex items-start gap-2 rounded-md px-2 py-1.5 ${
                    isRemoved ? 'opacity-40' : ''
                  } ${changed ? 'bg-accent/5' : ''}`}
                >
                  <span className="w-12 shrink-0 pt-2 text-right font-mono text-xs text-ink-500">
                    {timecode(cue.startMs)}
                  </span>
                  <span
                    className="w-28 shrink-0 truncate pt-2 text-xs text-ink-300"
                    title={cue.speaker}
                  >
                    {cue.speaker}
                  </span>
                  <input
                    value={current}
                    disabled={isRemoved}
                    maxLength={MAX_CUE_TEXT}
                    onChange={(event) =>
                      setText((previous) => ({ ...previous, [cue.key]: event.target.value }))
                    }
                    className="min-w-0 flex-1 rounded border border-transparent bg-ink-900/60 px-2 py-1.5 text-sm text-white focus:border-ink-600 disabled:line-through"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setRemoved((previous) => {
                        const next = new Set(previous);
                        if (next.has(cue.key)) next.delete(cue.key);
                        else next.add(cue.key);
                        return next;
                      })
                    }
                    className="shrink-0 rounded px-2 py-1.5 text-xs text-ink-400 hover:text-white"
                    title={isRemoved ? 'Put this caption back' : 'Take this caption off screen'}
                  >
                    {isRemoved ? 'Restore' : 'Remove'}
                  </button>
                </div>
              );
            })}
            {visible.length === 0 && (
              <p className="px-2 py-4 text-sm text-ink-400">Nothing matches that.</p>
            )}
          </div>

          {error && <Notice tone="error">{error}</Notice>}
          {notice && <Notice tone="ok">{notice}</Notice>}
          {tooLong && (
            <Notice tone="error">
              One correction is longer than {MAX_CUE_TEXT} characters, which will not fit in the
              caption band.
            </Notice>
          )}

          <div className="flex items-center gap-3">
            <Button onClick={() => void save()} disabled={!dirty || saving || tooLong}>
              {saving ? 'Saving…' : 'Save corrections'}
            </Button>
            <span className="text-xs text-ink-400">
              {Object.keys(pending).length} correction
              {Object.keys(pending).length === 1 ? '' : 's'}
              {dirty ? ' · unsaved' : ' · saved'}
            </span>
          </div>
        </>
      )}
    </Panel>
  );
}
