import { handleJsonRoute, requireRoomId, requireSessionId } from '@/lib/api-route';
import { registerParticipant } from '@/lib/firebase/sessions-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  return handleJsonRoute('api/sessions/register', request, async ({ uid, body }) => {
    const session = await registerParticipant(requireRoomId(body), requireSessionId(body), uid);
    return { session };
  });
}
