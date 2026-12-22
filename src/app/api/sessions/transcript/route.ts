import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import { loadSession } from '@/lib/firebase/sessions-admin';
import { saveTranscriptEdits } from '@/lib/firebase/transcripts-admin';
import { MAX_CUE_TEXT, parseTranscriptEdits } from '@/lib/render/transcript';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Enough for a long session; past this, something is wrong with the caller. */
const MAX_EDITS = 5000;

/**
 * Save the host's corrections to a session transcript.
 *
 * Strict, where the render that reads these is lenient — the same split as
 * /api/sessions/settings, and for the same reason. A render must not die
 * because one stored cue is malformed, but somebody standing at the page can be
 * told that what they typed will not fit, while it still costs them nothing to
 * fix it.
 *
 * The cue list itself is not writable here. It is produced by transcription and
 * published by the render; a page that could overwrite it could disagree with
 * the audio, and then the .srt and the picture would disagree with each other.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/sessions/transcript', request, async ({ uid, body }) => {
    const sessionId = requireSessionId(body);

    const raw = body.edits;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BadRequestError('No transcript corrections were sent');
    }
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > MAX_EDITS) {
      throw new BadRequestError(`That is more than ${MAX_EDITS} corrections in one save`);
    }

    // Parsed with the same reader the render uses, then refused rather than
    // defaulted. Using one reader for both is what stops the page from saving
    // something the render would quietly discard.
    const { problems } = parseTranscriptEdits(raw);
    if (problems.length > 0) {
      throw new BadRequestError(`These corrections could not be saved: ${problems.join('; ')}`);
    }

    const session = await loadSession(sessionId);
    if (session.hostUid !== uid) {
      throw new BadRequestError('Only the host can correct a session transcript');
    }

    const edits: Record<string, { text?: string; removed?: boolean }> = {};
    for (const [key, value] of entries) {
      const entry = value as { text?: unknown; removed?: unknown };
      const removed = entry.removed === true;
      const text = typeof entry.text === 'string' ? entry.text.replace(/\s+/g, ' ').trim() : '';
      if (text.length > MAX_CUE_TEXT) {
        throw new BadRequestError(
          `One correction is ${text.length} characters; captions hold ${MAX_CUE_TEXT}`,
        );
      }
      // An edit that says nothing is not stored. Somebody who retypes a cue
      // back to what Whisper heard should leave no trace, or the stale report
      // after a re-transcribe would name cues nobody ever changed.
      if (!removed && text.length === 0) continue;
      edits[key] = removed ? { removed: true } : { text, removed: false };
    }

    const saved = await saveTranscriptEdits(sessionId, uid, edits);
    return { saved: saved.saved };
  });
}
