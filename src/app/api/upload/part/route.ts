import { UploadPartCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import { requireOwnedTrack, updateTrackProgress } from '@/lib/firebase/tracks-admin';
import { PRESIGN_EXPIRY_SECONDS, r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** S3 allows part numbers 1..10000. */
const MAX_PART_NUMBER = 10_000;

/**
 * Presign one UploadPart URL.
 *
 * The bytes never pass through Vercel: a serverless function has a small
 * request body limit and metered execution time, so proxying an 8 MiB part
 * through it would be both slower and more expensive than letting the browser
 * PUT straight to R2.
 *
 * The optional `completedPart` field reports the *previous* part's success, so
 * progress reaches Firestore without a separate round trip per part.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/upload/part', request, async ({ uid, body }) => {
    const sessionId = requireSessionId(body);
    const trackId = typeof body.trackId === 'string' ? body.trackId : '';
    const partNumber = typeof body.partNumber === 'number' ? body.partNumber : 0;

    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PART_NUMBER) {
      throw new BadRequestError(`partNumber must be an integer between 1 and ${MAX_PART_NUMBER}`);
    }

    const track = await requireOwnedTrack(sessionId, trackId, uid);
    if (!track.uploadId) throw new BadRequestError('That track has no open multipart upload');

    const completed = body.completedPart;
    if (typeof completed === 'object' && completed !== null) {
      const record = completed as Record<string, unknown>;
      const parts = typeof record.partsUploaded === 'number' ? record.partsUploaded : null;
      const bytes = typeof record.bytesUploaded === 'number' ? record.bytesUploaded : null;
      if (parts !== null && bytes !== null && parts >= 0 && bytes >= 0) {
        // Progress is advisory, so a failure here must not fail the upload.
        await updateTrackProgress(sessionId, trackId, {
          partsUploaded: parts,
          bytesUploaded: bytes,
        }).catch((cause: unknown) => console.warn('[api/upload/part] progress write failed', cause));
      }
    }

    const url = await getSignedUrl(
      r2Client(),
      new UploadPartCommand({
        Bucket: r2Bucket(),
        Key: track.r2Key,
        UploadId: track.uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: PRESIGN_EXPIRY_SECONDS },
    );

    return { url, partNumber, expiresInSeconds: PRESIGN_EXPIRY_SECONDS };
  });
}
