import { AbortMultipartUploadCommand } from '@aws-sdk/client-s3';
import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import { markTrackFailed, requireOwnedTrack } from '@/lib/firebase/tracks-admin';
import { r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Abandon a multipart upload and release its parts.
 *
 * Used when a track is discarded deliberately. Anything abandoned without
 * calling this is swept by the bucket's lifecycle rule after 7 days, so a
 * crashed tab never leaves parts billing forever.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/upload/abort', request, async ({ uid, body }) => {
    const sessionId = requireSessionId(body);
    const trackId = typeof body.trackId === 'string' ? body.trackId : '';
    const reason = typeof body.reason === 'string' ? body.reason : 'Upload aborted';

    const track = await requireOwnedTrack(sessionId, trackId, uid);
    if (!track.uploadId) throw new BadRequestError('That track has no open multipart upload');

    await r2Client().send(
      new AbortMultipartUploadCommand({
        Bucket: r2Bucket(),
        Key: track.r2Key,
        UploadId: track.uploadId,
      }),
    );
    await markTrackFailed(sessionId, trackId, reason);

    return { aborted: true, r2Key: track.r2Key };
  });
}
