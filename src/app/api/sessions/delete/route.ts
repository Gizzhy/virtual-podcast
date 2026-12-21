import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import { executeSessionDeletion, planSessionDeletion } from '@/lib/sessions/cleanup-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Delete one session: its recordings, its documents, everything.
 *
 * Host only, and irreversible — the objects under `sessions/<id>/` are the
 * originals, not a copy of something else. The browser is expected to have
 * confirmed before calling this; the server confirms nothing and simply does
 * as it is told, which is why it checks ownership before it looks at anything.
 *
 * `renderRoot` is deliberately left unset. A render folder lives on whichever
 * machine ran the render, not on the server answering this request, so there
 * is nothing local to delete here. The reply says so, rather than implying the
 * disk was cleaned.
 *
 * A session that is still recording is refused: deleting it would pull the
 * session document out from under everyone still uploading into it. Stop it
 * first.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/sessions/delete', request, async ({ uid, body }) => {
    const sessionId = requireSessionId(body);

    const plan = await planSessionDeletion(sessionId, { requireHostUid: uid, renderRoot: null });
    if (plan.live) {
      throw new BadRequestError(
        'That session is still recording. Stop the recording first, then delete it.',
      );
    }

    const result = await executeSessionDeletion(plan);
    return {
      deleted: result.sessionId,
      objectsDeleted: result.objectsDeleted,
      bytesDeleted: result.bytesDeleted,
      trackDocsDeleted: result.trackDocsDeleted,
      uploadsAborted: result.uploadsAborted,
      roomCleared: result.roomCleared,
      // Said plainly so nobody assumes the button also tidied their laptop.
      localRenderNote: `renders/${sessionId}/ on your own machine is untouched`,
    };
  });
}
