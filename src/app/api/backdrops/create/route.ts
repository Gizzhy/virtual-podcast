import { PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BadRequestError, handleJsonRoute } from '@/lib/api-route';
import {
  createBackdrop,
  BACKDROP_CONTENT_TYPES,
  MAX_BACKDROP_BYTES,
} from '@/lib/firebase/backdrops-admin';
import { PRESIGN_EXPIRY_SECONDS, r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Start a backdrop upload: mint the document, hand back a presigned PUT.
 *
 * One PUT rather than a multipart upload, because a backdrop is an image and a
 * dozen megabytes is the ceiling — the machinery that makes a 300 MB recording
 * resumable would be pure cost here.
 *
 * The object key comes from the caller's uid and a generated id, never from
 * the request. A client that could name its own key could write over another
 * host's artwork, or over a recording.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/backdrops/create', request, async ({ uid, body }) => {
    const contentType = typeof body.contentType === 'string' ? body.contentType : '';
    if (!BACKDROP_CONTENT_TYPES[contentType]) {
      throw new BadRequestError(
        `A backdrop must be a JPG, PNG or WebP image (got "${contentType || 'nothing'}")`,
      );
    }

    const bytes = typeof body.bytes === 'number' ? body.bytes : 0;
    if (!Number.isFinite(bytes) || bytes <= 0 || bytes > MAX_BACKDROP_BYTES) {
      throw new BadRequestError(
        `A backdrop must be between 1 byte and ${Math.round(MAX_BACKDROP_BYTES / 1024 / 1024)} MB`,
      );
    }

    const rawName = typeof body.name === 'string' ? body.name.trim() : '';
    const name = (rawName.length > 0 ? rawName : 'Backdrop').slice(0, 80);
    const width = typeof body.width === 'number' && body.width > 0 ? Math.round(body.width) : null;
    const height =
      typeof body.height === 'number' && body.height > 0 ? Math.round(body.height) : null;

    const backdrop = await createBackdrop({
      hostUid: uid,
      name,
      contentType,
      bytes,
      width,
      height,
    });

    const uploadUrl = await getSignedUrl(
      r2Client(),
      new PutObjectCommand({
        Bucket: r2Bucket(),
        Key: backdrop.r2Key,
        ContentType: contentType,
      }),
      { expiresIn: PRESIGN_EXPIRY_SECONDS },
    );

    return { backdrop, uploadUrl };
  });
}
