import { CompleteMultipartUploadCommand, type CompletedPart } from '@aws-sdk/client-s3';
import { BadRequestError, handleJsonRoute, requireSessionId } from '@/lib/api-route';
import { CAPTURE } from '@/lib/capture-config';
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
  /** Size the client sent this part as. Checked, not trusted. */
  readonly bytes: number | null;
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
    const bytes = record.bytes;
    return {
      partNumber: partNumber as number,
      etag,
      bytes: typeof bytes === 'number' && Number.isFinite(bytes) ? bytes : null,
    };
  });

  parts.sort((a, b) => a.partNumber - b.partNumber);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]?.partNumber !== i + 1) {
      throw new BadRequestError(
        `Part numbers must be contiguous from 1; found a gap at ${i + 1}`,
      );
    }
  }

  // R2 requires every non-trailing part to be exactly the same length, and
  // only says so from CompleteMultipartUpload — at the end of an upload that
  // may have been running for an hour. Catching it here turns an opaque
  // "InvalidPart: All non-trailing parts must have the same length" into a
  // message that names which part is wrong, and costs one comparison.
  const expected = CAPTURE.upload.partBytes;
  for (const part of parts.slice(0, -1)) {
    if (part.bytes !== null && part.bytes !== expected) {
      throw new BadRequestError(
        `Part ${part.partNumber} is ${part.bytes} bytes, but every part except the last ` +
          `must be exactly ${expected}. R2 rejects uploads with uneven parts, so this ` +
          'upload has to be restarted rather than completed.',
      );
    }
  }

  return parts;
}

/**
 * Finish the multipart upload and mark the track complete.
 *
 * S3 rejects a completion whose part list does not match what it holds, and R2
 * additionally rejects one whose non-trailing parts differ in length. Both
 * checks happen above, so a bad part list fails with a message that says which
 * part and why, rather than R2's opaque InvalidPart.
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

    const optional = (key: string): number | null =>
      typeof body[key] === 'number' && Number.isFinite(body[key]) ? (body[key] as number) : null;

    const bytesUploaded = typeof body.bytesUploaded === 'number' ? body.bytesUploaded : 0;
    const measuredFrameRate = optional('measuredFrameRate');
    const minFrameRate = optional('minFrameRate');
    const resolutionDrifts =
      typeof body.resolutionDrifts === 'number' ? body.resolutionDrifts : 0;
    // When RECORDING started and stopped, not when the upload did. A resumed
    // crash completes long afterwards, and the difference is exactly the
    // length of freeze the render step would otherwise insert.
    const startedAtServer = optional('startedAtServer') ?? track.startedAtServer;
    const firstFrameAtServer = optional('firstFrameAtServer') ?? track.firstFrameAtServer;
    const endedAtServer = optional('endedAtServer');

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
        startedAtServer,
        firstFrameAtServer,
        endedAtServer,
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
