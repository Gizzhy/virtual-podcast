import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { BadRequestError, handleJsonRoute } from '@/lib/api-route';
import {
  deleteBackdrop,
  markBackdropReady,
  requireOwnedBackdrop,
  MAX_BACKDROP_BYTES,
} from '@/lib/firebase/backdrops-admin';
import { isValidId } from '@/lib/ids';
import { r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Confirm a backdrop upload against R2 before letting it into the library.
 *
 * The browser saying "that worked" is not evidence; a HEAD is. A backdrop that
 * never actually arrived would otherwise sit in the library looking usable and
 * fail during a render hours later, which is the most expensive moment to find
 * out. If the object is not there, the document goes rather than staying as a
 * broken entry nobody can explain.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/backdrops/complete', request, async ({ uid, body }) => {
    const backdropId = typeof body.backdropId === 'string' ? body.backdropId : '';
    if (!isValidId(backdropId)) throw new BadRequestError('Invalid backdropId');
    const backdrop = await requireOwnedBackdrop(backdropId, uid);

    let bytes: number;
    try {
      const head = await r2Client().send(
        new HeadObjectCommand({ Bucket: r2Bucket(), Key: backdrop.r2Key }),
      );
      bytes = head.ContentLength ?? 0;
    } catch {
      await deleteBackdrop(backdropId);
      throw new BadRequestError(
        'That image never reached storage, so it has not been kept. Try uploading it again.',
      );
    }

    if (bytes <= 0 || bytes > MAX_BACKDROP_BYTES) {
      await deleteBackdrop(backdropId);
      throw new BadRequestError('That image arrived empty or oversized, so it has not been kept.');
    }

    await markBackdropReady(backdropId, bytes);
    return { backdrop: { ...backdrop, bytes, state: 'ready' as const } };
  });
}
