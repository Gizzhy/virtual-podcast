import { GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import { requireReadableTrack } from '@/lib/firebase/tracks-admin';
import { slugify } from '@/lib/ids';
import { PRESIGN_EXPIRY_SECONDS, r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Presign a download URL for one finished segment.
 *
 * The bucket stays private: nothing in R2 is publicly readable, and a URL
 * minted here is good for an hour and for one object. The caller never names
 * the object — the key comes from the track document, which also carries the
 * authorization — so holding a session id does not let anyone walk the bucket.
 *
 * The filename is built server-side from the participant's name and segment
 * number, because a host downloading six people's segments by hand needs them
 * to be distinguishable in a Downloads folder without opening each one.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/download', request, async ({ uid, body }) => {
    const sessionId = requireSessionId(body);
    const trackId = typeof body.trackId === 'string' ? body.trackId : '';

    const track = await requireReadableTrack(sessionId, trackId, uid);
    if (track.state !== 'complete') {
      throw new BadRequestError('That segment has not finished uploading yet');
    }

    const segment = String(track.segmentIndex + 1).padStart(2, '0');
    const filename = `${slugify(track.displayName)}-${segment}-${sessionId}.${track.extension}`;

    const url = await getSignedUrl(
      r2Client(),
      new GetObjectCommand({
        Bucket: r2Bucket(),
        Key: track.r2Key,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      }),
      { expiresIn: PRESIGN_EXPIRY_SECONDS },
    );

    return { url, filename, bytes: track.bytesUploaded, expiresInSeconds: PRESIGN_EXPIRY_SECONDS };
  });
}
