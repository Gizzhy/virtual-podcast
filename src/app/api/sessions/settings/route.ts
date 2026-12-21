import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import { requireOwnedBackdrop } from '@/lib/firebase/backdrops-admin';
import { loadSession, saveRenderSettings } from '@/lib/firebase/sessions-admin';
import { listSessionTracks } from '@/lib/firebase/tracks-admin';
import { parseRenderSettings } from '@/lib/render/settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Save how a session should be rendered.
 *
 * Strict where the render script is lenient, and that difference is the point.
 * `parseRenderSettings` defaults quietly because a render must not die over a
 * field it cannot read; this route refuses, because here a human is looking at
 * the page and can be told what is wrong while it still costs them nothing.
 *
 * Two things are checked that no amount of shape validation would catch: that
 * the focused person was actually in this session, and that an uploaded
 * backdrop is one the caller owns and has finished uploading. Both are facts
 * about the world, not about the payload.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/sessions/settings', request, async ({ uid, body }) => {
    const sessionId = requireSessionId(body);
    const { settings, problems } = parseRenderSettings(body.settings);
    if (problems.length > 0) {
      throw new BadRequestError(`These settings could not be saved: ${problems.join('; ')}`);
    }

    const session = await loadSession(sessionId);
    if (session.hostUid !== uid) {
      // Thrown here as well as in saveRenderSettings, so nothing below this
      // line — which reads tracks and backdrops — runs for a stranger.
      throw new BadRequestError('Only the host can change how a session is rendered');
    }

    if (settings.focusParticipantUid !== null) {
      const known = new Set(session.participantUids);
      if (!known.has(settings.focusParticipantUid)) {
        const tracks = await listSessionTracks(sessionId);
        for (const track of tracks) known.add(track.participantUid);
      }
      if (!known.has(settings.focusParticipantUid)) {
        throw new BadRequestError('The person you focused was not in this session');
      }
    }

    if (settings.backdrop.kind === 'image') {
      const backdrop = await requireOwnedBackdrop(settings.backdrop.backdropId, uid);
      if (backdrop.state !== 'ready') {
        throw new BadRequestError('That backdrop has not finished uploading yet');
      }
      if (backdrop.r2Key !== settings.backdrop.r2Key) {
        throw new BadRequestError('That backdrop does not match its stored object');
      }
    }

    const saved = await saveRenderSettings(sessionId, uid, settings);
    return { settings: saved.renderSettings };
  });
}
