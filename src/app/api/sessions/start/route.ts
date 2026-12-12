import { handleJsonRoute, requireRoomId } from '@/lib/api-route';
import { startSession } from '@/lib/firebase/sessions-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  return handleJsonRoute('api/sessions/start', request, async ({ uid, body }) => {
    const session = await startSession(requireRoomId(body), uid);
    return { session };
  });
}
