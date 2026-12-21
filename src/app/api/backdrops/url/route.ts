import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BadRequestError, handleJsonRoute } from '@/lib/api-route';
import { requireOwnedBackdrop } from '@/lib/firebase/backdrops-admin';
import { isValidId } from '@/lib/ids';
import { PRESIGN_EXPIRY_SECONDS, r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Presign a read URL for one of your own backdrops, so the settings page can
 * show it.
 *
 * The bucket stays private: the caller names a backdrop id, the server decides
 * whether it is theirs and what object that is. Holding an id for somebody
 * else's backdrop buys nothing.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/backdrops/url', request, async ({ uid, body }) => {
    const ids = Array.isArray(body.backdropIds)
      ? body.backdropIds.filter((value): value is string => typeof value === 'string')
      : [];
    if (ids.length === 0 || ids.length > 50) {
      throw new BadRequestError('Ask for between 1 and 50 backdrops');
    }
    for (const id of ids) {
      if (!isValidId(id)) throw new BadRequestError(`Invalid backdropId "${id}"`);
    }

    const urls: Record<string, string> = {};
    for (const id of ids) {
      const backdrop = await requireOwnedBackdrop(id, uid);
      urls[id] = await getSignedUrl(
        r2Client(),
        new GetObjectCommand({ Bucket: r2Bucket(), Key: backdrop.r2Key }),
        { expiresIn: PRESIGN_EXPIRY_SECONDS },
      );
    }
    return { urls, expiresInSeconds: PRESIGN_EXPIRY_SECONDS };
  });
}
