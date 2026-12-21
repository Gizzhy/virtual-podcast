import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { BadRequestError, handleJsonRoute } from '@/lib/api-route';
import { deleteBackdrop, requireOwnedBackdrop } from '@/lib/firebase/backdrops-admin';
import { isValidId } from '@/lib/ids';
import { r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Remove one of your own backdrops, object and all.
 *
 * Sessions that already name this backdrop keep its key in their settings and
 * will fail to find the object at render time. That is deliberate and it is
 * why the settings page warns before deleting: silently rewriting other
 * sessions' settings would be a worse surprise than a render that stops and
 * says which image is missing.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/backdrops/delete', request, async ({ uid, body }) => {
    const backdropId = typeof body.backdropId === 'string' ? body.backdropId : '';
    if (!isValidId(backdropId)) throw new BadRequestError('Invalid backdropId');
    const backdrop = await requireOwnedBackdrop(backdropId, uid);

    await r2Client().send(
      new DeleteObjectCommand({ Bucket: r2Bucket(), Key: backdrop.r2Key }),
    );
    await deleteBackdrop(backdropId);
    return { deleted: backdropId };
  });
}
