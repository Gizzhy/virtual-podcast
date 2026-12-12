import { handleJsonRoute, requireRoomId, requireSessionId } from '@/lib/api-route';
import { stopSession } from '@/lib/firebase/sessions-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  return handleJsonRoute('api/sessions/stop', request, async ({ uid, body }) => {
    const session = await stopSession(requireRoomId(body), requireSessionId(body), uid);
    return { session };
  });
}
