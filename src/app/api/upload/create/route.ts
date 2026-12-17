import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { BadRequestError, handleJsonRoute, requireRoomId, requireSessionId } from '@/lib/api-route';
import { createOrGetTrack } from '@/lib/firebase/tracks-admin';
import { isValidId } from '@/lib/ids';
import { r2Bucket, r2Client, trackObjectKey } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function requireString(body: Record<string, unknown>, key: string, max = 120): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new BadRequestError(`Invalid ${key}`);
  }
  return value;
}

function requireNumber(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new BadRequestError(`Invalid ${key}`);
  }
  return value;
}

function optionalNumber(body: Record<string, unknown>, key: string): number | null {
  const value = body[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Open a multipart upload for one participant's track.
 *
 * The object key is derived server-side from the session, the caller's uid and
 * their participant document; the client sends only format and dimension
 * metadata. Calling it twice with the same trackId returns the same uploadId,
 * which is what lets a reloaded tab resume rather than start a second upload.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/upload/create', request, async ({ uid, body }) => {
    const roomId = requireRoomId(body);
    const sessionId = requireSessionId(body);
    const trackId = requireString(body, 'trackId', 40);
    if (!isValidId(trackId)) throw new BadRequestError('Invalid trackId');

    const track = await createOrGetTrack(
      {
        roomId,
        sessionId,
        trackId,
        uid,
        mimeType: requireString(body, 'mimeType'),
        codecs: requireString(body, 'codecs'),
        extension: requireString(body, 'extension', 8),
        width: requireNumber(body, 'width'),
        height: requireNumber(body, 'height'),
        frameRate: requireNumber(body, 'frameRate'),
        audioSampleRate: optionalNumber(body, 'audioSampleRate'),
        audioChannelCount: optionalNumber(body, 'audioChannelCount'),
        micPeakDb: optionalNumber(body, 'micPeakDb'),
        // Segment timing, measured on the participant's machine against
        // /api/time. The server cannot derive these itself: the upload opens
        // seconds after recording began, and after a resumed crash it may open
        // a day later.
        startedAtServer: optionalNumber(body, 'startedAtServer'),
        firstFrameAtServer: optionalNumber(body, 'firstFrameAtServer'),
        clockOffsetMs: optionalNumber(body, 'clockOffsetMs'),
        clockUncertaintyMs: optionalNumber(body, 'clockUncertaintyMs'),
      },
      (displayName) =>
        trackObjectKey({
          sessionId,
          trackId,
          displayName,
          extension: requireString(body, 'extension', 8),
        }),
      async (key) => {
        const result = await r2Client().send(
          new CreateMultipartUploadCommand({
            Bucket: r2Bucket(),
            Key: key,
            ContentType: requireString(body, 'mimeType'),
          }),
        );
        if (!result.UploadId) throw new Error('R2 did not return an UploadId');
        return result.UploadId;
      },
      {
        restart: body.restart === true,
        abortUpload: async (key, uploadId) => {
          await r2Client().send(
            new AbortMultipartUploadCommand({
              Bucket: r2Bucket(),
              Key: key,
              UploadId: uploadId,
            }),
          );
        },
      },
    );

    return {
      trackId: track.id,
      r2Key: track.r2Key,
      uploadId: track.uploadId,
      partsUploaded: track.partsUploaded,
      bytesUploaded: track.bytesUploaded,
    };
  });
}
