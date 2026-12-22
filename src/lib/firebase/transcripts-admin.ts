import { adminDb, ForbiddenError } from '@/lib/firebase/admin';
import { loadSession } from '@/lib/firebase/sessions-admin';
import {
  MAX_TRANSCRIPT_BYTES,
  parseTranscriptEdits,
  transcriptBytes,
  type TranscriptCueRecord,
  type TranscriptEdits,
} from '@/lib/render/transcript';

/**
 * The editable transcript, server side.
 *
 * It lives at `sessions/{id}/transcript/current` — ONE document at a path that
 * is known in advance. That is deliberate: a known path is read with `get`, and
 * `get` needs no query, so none of the care a `list` rule demands applies here.
 * It is also kept off the session document, because `/sessions` reads every
 * session document to draw its list and has no use for thousands of cues.
 */
const SESSIONS = 'sessions';
const TRANSCRIPT = 'transcript';
const CURRENT = 'current';

function transcriptRef(sessionId: string) {
  return adminDb()
    .collection(SESSIONS)
    .doc(sessionId)
    .collection(TRANSCRIPT)
    .doc(CURRENT);
}

/**
 * Publish the cue list a render has just produced, keeping any corrections the
 * host has already made.
 *
 * The edits are kept because the render is the thing that runs twice: publish
 * the cues, correct them on the page, render again — and the second render
 * must not wipe the corrections it is about to apply. Stale edits are not
 * pruned here either; `applyTranscriptEdits` reports them against the cues it
 * actually has, which is the only place that can tell.
 */
export async function publishTranscript(
  sessionId: string,
  records: readonly TranscriptCueRecord[],
): Promise<{ written: number; bytes: number }> {
  const bytes = transcriptBytes(records);
  if (bytes > MAX_TRANSCRIPT_BYTES) {
    throw new Error(
      `This session's transcript is ${(bytes / 1000).toFixed(0)} kB, over the ` +
        `${(MAX_TRANSCRIPT_BYTES / 1000).toFixed(0)} kB a Firestore document can safely hold. ` +
        'The captions and .srt files are unaffected; only editing them on the settings page is.',
    );
  }
  await transcriptRef(sessionId).set(
    {
      cues: records,
      cueCount: records.length,
      publishedAtServer: Date.now(),
    },
    { merge: true },
  );
  return { written: records.length, bytes };
}

/** What the next render should apply. Never throws over unreadable content. */
export async function loadTranscriptEdits(
  sessionId: string,
): Promise<{ edits: TranscriptEdits; problems: string[] }> {
  const snapshot = await transcriptRef(sessionId).get();
  if (!snapshot.exists) return parseTranscriptEdits(null);
  return parseTranscriptEdits(snapshot.data()?.edits);
}

/**
 * Save the host's corrections.
 *
 * Only the edits are written: the cue list underneath belongs to the render and
 * would be overwritten by a page that had it loaded while a render republished
 * it. Checking the host here as well as in the route is the same belt-and-brace
 * as `saveRenderSettings` — this function is reachable from anywhere.
 */
export async function saveTranscriptEdits(
  sessionId: string,
  hostUid: string,
  edits: Record<string, { text?: string; removed?: boolean }>,
): Promise<{ saved: number }> {
  const session = await loadSession(sessionId);
  if (session.hostUid !== hostUid) {
    throw new ForbiddenError('Only the host can correct a session transcript');
  }
  await transcriptRef(sessionId).set(
    { edits, editsUpdatedAtServer: Date.now() },
    { merge: true },
  );
  return { saved: Object.keys(edits).length };
}
