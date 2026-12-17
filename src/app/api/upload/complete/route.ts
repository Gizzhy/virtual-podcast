import { CompleteMultipartUploadCommand, type CompletedPart } from '@aws-sdk/client-s3';
import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import {
  markTrackComplete,
  markTrackFailed,
  requireOwnedTrack,
} from '@/lib/firebase/tracks-admin';
import { r2Bucket, r2Client } from '@/lib/r2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface PartInput {
  readonly partNumber: number;
  readonly etag: string;
}

function parseParts(value: unknown): PartInput[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new BadRequestError('parts must be a non-empty array');
  }
  const parts = value.map((entry): PartInput => {
    if (typeof entry !== 'object' || entry === null) {
      throw new BadRequestError('Each part must be an object');
    }
    const record = entry as Record<string, unknown>;
    const partNumber = record.partNumber;
    const etag = record.etag;
    if (!Number.isInteger(partNumber) || (partNumber as number) < 1) {
      throw new BadRequestError('Each part needs an integer partNumber of at least 1');
    }
    if (typeof etag !== 'string' || etag.length === 0) {
      throw new BadRequestError('Each part needs an etag');
    }
    return { partNumber: partNumber as number, etag };
  });

  parts.sort((a, b) => a.partNumber - b.partNumber);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]?.partNumber !== i + 1) {
      throw new BadRequestError(
        `Part numbers must be contiguous from 1; found a gap at ${i + 1}`,
      );
    }
  }
  return parts;
}

/**
 * Finish the multipart upload and mark the track complete.
 *
 * S3 rejects a completion whose part list does not match what it holds, so the
 * contiguity check above fails fast with a clear message rather than letting
 * R2 answer with an opaque InvalidPart.
 *
 * Only after R2 confirms the object does the track become `complete` in
 * Firestore, because that flag is what the UI turns into "Safe to leave" and
 * what the render script trusts.
 */
export async function POST(request: Request) {
  return handleJsonRoute('api/upload/complete', request, async ({ uid, body }) => {
    const sessionId = requireSessionId(body);
    const trackId = typeof body.trackId === 'string' ? body.trackId : '';
    const parts = parseParts(body.parts);

    const track = await requireOwnedTrack(sessionId, trackId, uid);
    if (!track.uploadId) throw new BadRequestError('That track has no open multipart upload');

    const bytesUploaded = typeof body.bytesUploaded === 'number' ? body.bytesUploaded : 0;
    const measuredFrameRate =
      typeof body.measuredFrameRate === 'number' ? body.measuredFrameRate : null;
    const minFrameRate = typeof body.minFrameRate === 'number' ? body.minFrameRate : null;
    const resolutionDrifts =
      typeof body.resolutionDrifts === 'number' ? body.resolutionDrifts : 0;

    const completedParts: CompletedPart[] = parts.map((part) => ({
      PartNumber: part.partNumber,
      ETag: part.etag,
    }));

    try {
      const result = await r2Client().send(
        new CompleteMultipartUploadCommand({
          Bucket: r2Bucket(),
          Key: track.r2Key,
          UploadId: track.uploadId,
          MultipartUpload: { Parts: completedParts },
        }),
      );

      await markTrackComplete(sessionId, trackId, {
        bytesUploaded,
        partsUploaded: parts.length,
        endedAtServer: Date.now(),
        measuredFrameRate,
        minFrameRate,
        resolutionDrifts,
      });

      return { r2Key: track.r2Key, location: result.Location ?? null, parts: parts.length };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Completion failed';
      await markTrackFailed(sessionId, trackId, message).catch(() => undefined);
      throw error;
    }
  });
}
