/**
 * Cutting a recording into multipart parts.
 *
 * Pure functions, deliberately free of IndexedDB and `fetch`, because this is
 * the piece that must be provably correct: get it wrong and a finished
 * recording is rejected at the last step, when the chunks have already been
 * thrown away by everyone who trusted the progress bar.
 *
 * ## Why fixed-size parts
 *
 * R2 is stricter than S3 here. S3 only requires every part except the last to
 * be at least 5 MiB; R2 additionally requires every part except the last to be
 * *exactly the same size*, and says so only at the end:
 *
 *     InvalidPart: All non-trailing parts must have the same length.
 *
 * CompleteMultipartUpload is the first call that sees all the sizes together,
 * so an upload built from variable-size parts streams happily for an hour and
 * then fails on the very last request. That is the worst possible place to
 * find out.
 *
 * So a track is not treated as a sequence of chunks here. It is one byte
 * stream — the chunks concatenated in index order, which is exactly the byte
 * sequence MediaRecorder would have produced in a single blob — and part N
 * covers bytes [(N-1) * partBytes, N * partBytes). Chunk boundaries are
 * irrelevant to it, so a chunk is split across two parts whenever the
 * arithmetic says so.
 *
 * The consequence worth naming: the resume point is a *byte offset*, never a
 * chunk index. Chunk indexes cannot express "half of chunk 41 is already in
 * R2", and a resume that re-aligned to a chunk boundary would silently produce
 * a differently-sized part — the same bug again, one reload later.
 */

/** One part to upload: where it starts in the byte stream, and how long it is. */
export interface PartPlan {
  /** S3 part number, 1-based and contiguous. */
  readonly partNumber: number;
  /** Offset of the part's first byte within the track's byte stream. */
  readonly byteOffset: number;
  readonly bytes: number;
  /** True when this part is allowed to be shorter than partBytes. */
  readonly final: boolean;
}

export interface PlanInput {
  /** Bytes written to disk so far for this track. */
  readonly totalBytes: number;
  /** Bytes R2 has already accepted, as a contiguous run from zero. */
  readonly uploadedBytes: number;
  /** The fixed part size. Every part but the last is exactly this long. */
  readonly partBytes: number;
  /** True once the recorder has stopped, so a short part means "the end". */
  readonly finished: boolean;
}

/**
 * The next part to upload, or null if there is nothing to do yet.
 *
 * Returns null in two different situations that the caller must tell apart by
 * looking at `finished` itself: more bytes are still coming (wait), or the
 * whole stream is uploaded (complete the upload).
 */
export function nextPart(input: PlanInput): PartPlan | null {
  const { totalBytes, uploadedBytes, partBytes, finished } = input;
  if (partBytes <= 0) throw new Error('partBytes must be positive');

  const available = totalBytes - uploadedBytes;
  if (available <= 0) return null;

  // A full part is always preferred, even while finishing: only the very last
  // part of the stream may be short.
  if (available >= partBytes) {
    return {
      partNumber: partNumberFor(uploadedBytes, partBytes),
      byteOffset: uploadedBytes,
      bytes: partBytes,
      final: finished && available === partBytes,
    };
  }

  // Short tail. Until the recorder stops, this is a pause, not an ending.
  if (!finished) return null;

  return {
    partNumber: partNumberFor(uploadedBytes, partBytes),
    byteOffset: uploadedBytes,
    bytes: available,
    final: true,
  };
}

/**
 * The part number that starts at a given offset.
 *
 * Only exact multiples of partBytes can start a part, which is what keeps part
 * numbers and byte offsets in agreement after a resume. An offset that is not
 * a multiple means a short part was accepted mid-stream, and continuing from
 * there would produce exactly the mismatch R2 rejects.
 */
export function partNumberFor(byteOffset: number, partBytes: number): number {
  if (byteOffset % partBytes !== 0) {
    throw new Error(
      `Cannot start a part at byte ${byteOffset}: not a multiple of the ${partBytes}-byte part size. ` +
        'A short part was accepted before the end of the stream, so this upload must be restarted.',
    );
  }
  return byteOffset / partBytes + 1;
}

/** A stored chunk, reduced to what slicing needs. */
export interface ByteSource {
  /** Offset of this chunk's first byte within the track's byte stream. */
  readonly byteOffset: number;
  readonly bytes: number;
  readonly blob: Blob;
}

export interface SlicedRange {
  readonly blob: Blob;
  /**
   * Bytes actually found. Short of the requested length means chunks are
   * missing from the stream, which the caller must treat as fatal rather than
   * upload a part with a hole in it.
   */
  readonly bytes: number;
}

/**
 * Assemble `[start, start + length)` of the byte stream from chunks.
 *
 * Blob.slice does not copy: the result references the same disk-backed data,
 * so cutting an 8 MiB part out of 2 s chunks costs no memory beyond the part
 * itself, and only when fetch finally reads it.
 *
 * Sources may be given in any order and may include chunks outside the range;
 * anything irrelevant is skipped.
 */
export function sliceRange(
  sources: readonly ByteSource[],
  start: number,
  length: number,
): SlicedRange {
  if (length <= 0) return { blob: new Blob([]), bytes: 0 };

  const end = start + length;
  const ordered = [...sources].sort((a, b) => a.byteOffset - b.byteOffset);

  const slices: Blob[] = [];
  let bytes = 0;
  // Tracks contiguity: a gap between chunks must not be papered over by
  // shifting later bytes forward into the hole.
  let cursor = start;

  for (const source of ordered) {
    const sourceEnd = source.byteOffset + source.bytes;
    if (sourceEnd <= start) continue;
    if (source.byteOffset >= end) break;
    // A gap, or an overlap that means the offsets are inconsistent.
    if (source.byteOffset > cursor) break;

    const from = Math.max(0, cursor - source.byteOffset);
    const to = Math.min(source.bytes, end - source.byteOffset);
    if (to <= from) continue;

    slices.push(source.blob.slice(from, to));
    bytes += to - from;
    cursor += to - from;
  }

  return { blob: new Blob(slices), bytes };
}

/**
 * The contiguous byte run R2 has accepted, starting from zero.
 *
 * Parts are checked for contiguity rather than summed: a part accepted out of
 * order (possible after a retry that crossed with a reload) must not be
 * counted as progress, or the next part would be cut from the wrong offset and
 * leave a hole in the object.
 */
export function contiguousUploadedBytes(
  parts: readonly { partNumber: number; byteOffset: number; bytes: number }[],
): number {
  const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  let offset = 0;
  for (const [index, part] of ordered.entries()) {
    if (part.partNumber !== index + 1) break;
    if (part.byteOffset !== offset) break;
    offset += part.bytes;
  }
  return offset;
}

/**
 * Whether a set of recorded parts could ever complete.
 *
 * Used on load to catch uploads written by an older build, whose parts were
 * coalesced whole chunks and therefore vary in size. They cannot be finished,
 * only restarted, and finding that out now is far better than at the end.
 */
export function partsAreUniform(
  parts: readonly { partNumber: number; bytes: number }[],
  partBytes: number,
): boolean {
  if (parts.length === 0) return true;
  const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  // Every part except the last must be exactly partBytes.
  return ordered.slice(0, -1).every((part) => part.bytes === partBytes);
}
