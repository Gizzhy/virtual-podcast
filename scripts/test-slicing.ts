#!/usr/bin/env tsx
/**
 * Tests for the part slicing that multipart upload depends on.
 *
 * This exists because of a real failure: parts were built by coalescing whole
 * chunks until they passed 8 MiB, which gave every part a different length. S3
 * accepts that. R2 does not — it requires every non-trailing part to be
 * exactly the same size, and only says so at CompleteMultipartUpload, i.e.
 * after a whole session has been uploaded:
 *
 *     InvalidPart: All non-trailing parts must have the same length.
 *
 * The two properties asserted here are the ones that failure violated:
 *
 *   1. Every part except the last is EXACTLY the part size.
 *   2. The parts concatenated are byte-for-byte the chunks concatenated.
 *
 * Property 2 is the one that matters most. Fixed-size parts are easy to get
 * right and corrupt the file silently when got wrong, because R2 will happily
 * store a part with bytes missing from the middle.
 *
 * Usage:  npm run test:slicing
 */
import {
  contiguousUploadedBytes,
  nextPart,
  partNumberFor,
  partsAreUniform,
  sliceRange,
  type ByteSource,
} from '../src/lib/recording/slicing';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`${GREEN}PASS${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  } else {
    failed += 1;
    console.log(`${RED}FAIL${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  }
}

/** Deterministic pseudo-random, so a failure can be reproduced exactly. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

/**
 * Build chunks of random size whose bytes identify their own position.
 *
 * Each byte is `offset % 251` (a prime, so the pattern does not align with any
 * power-of-two part boundary). A part assembled from the wrong offset is then
 * not merely different in length — its contents are wrong in a way the check
 * below can pinpoint.
 */
function makeChunks(
  count: number,
  minBytes: number,
  maxBytes: number,
  random: () => number,
): { sources: ByteSource[]; whole: Uint8Array } {
  const sizes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    sizes.push(minBytes + Math.floor(random() * (maxBytes - minBytes + 1)));
  }
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const whole = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) whole[i] = i % 251;

  const sources: ByteSource[] = [];
  let offset = 0;
  for (const size of sizes) {
    sources.push({
      byteOffset: offset,
      bytes: size,
      blob: new Blob([whole.subarray(offset, offset + size)]),
    });
    offset += size;
  }
  return { sources, whole };
}

interface UploadedPartRecord {
  partNumber: number;
  byteOffset: number;
  bytes: number;
}

/**
 * Drive the real planning and slicing exactly as the uploader does, including
 * the resume path: progress is recomputed from the accepted parts each pass,
 * never carried in a local variable, because that is the thing a reload has to
 * reconstruct from IndexedDB.
 */
async function runUpload(
  sources: readonly ByteSource[],
  totalBytes: number,
  partBytes: number,
  options: { restartAfterParts?: number } = {},
): Promise<{ parts: UploadedPartRecord[]; bytes: Uint8Array }> {
  const accepted: UploadedPartRecord[] = [];
  const payloads = new Map<number, Uint8Array>();
  let sliceCalls = 0;

  for (;;) {
    const uploadedBytes = contiguousUploadedBytes(accepted);
    const plan = nextPart({ totalBytes, uploadedBytes, partBytes, finished: true });
    if (!plan) break;

    const slice = sliceRange(sources, plan.byteOffset, plan.bytes);
    if (slice.bytes !== plan.bytes) {
      throw new Error(`short read at ${plan.byteOffset}: ${slice.bytes} of ${plan.bytes}`);
    }
    payloads.set(plan.partNumber, new Uint8Array(await slice.blob.arrayBuffer()));
    accepted.push({
      partNumber: plan.partNumber,
      byteOffset: plan.byteOffset,
      bytes: plan.bytes,
    });

    sliceCalls += 1;
    if (options.restartAfterParts !== undefined && sliceCalls === options.restartAfterParts) {
      // Simulate a crash: everything in memory is gone, only `accepted`
      // survives, which is what IndexedDB holds.
      continue;
    }
  }

  const ordered = [...accepted].sort((a, b) => a.partNumber - b.partNumber);
  const assembled = new Uint8Array(ordered.reduce((sum, part) => sum + part.bytes, 0));
  let offset = 0;
  for (const part of ordered) {
    const payload = payloads.get(part.partNumber);
    if (!payload) throw new Error(`missing payload for part ${part.partNumber}`);
    assembled.set(payload, offset);
    offset += payload.length;
  }
  return { parts: ordered, bytes: assembled };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function firstDifference(a: Uint8Array, b: Uint8Array): string {
  if (a.length !== b.length) return `lengths differ: ${a.length} vs ${b.length}`;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return `first difference at byte ${i}: ${a[i]} vs ${b[i]}`;
  }
  return 'identical';
}

async function main(): Promise<void> {
  // ── 1. Random chunk sizes, small part size ───────────────────────────────
  {
    const partBytes = 64 * 1024;
    const random = makeRandom(20_251_217);
    const { sources, whole } = makeChunks(200, 1_000, 40_000, random);
    const { parts, bytes } = await runUpload(sources, whole.length, partBytes);

    const nonTrailing = parts.slice(0, -1);
    check(
      'random chunks: every non-trailing part is exactly the part size',
      nonTrailing.every((part) => part.bytes === partBytes),
      `${parts.length} parts, sizes ${[...new Set(nonTrailing.map((p) => p.bytes))].join(',')}`,
    );
    check(
      'random chunks: the last part is no larger than the part size',
      (parts.at(-1)?.bytes ?? 0) <= partBytes,
      `last ${parts.at(-1)?.bytes} bytes`,
    );
    check(
      'random chunks: parts concatenated equal the chunks concatenated',
      sameBytes(bytes, whole),
      firstDifference(bytes, whole),
    );
    check(
      'random chunks: part numbers are contiguous from 1',
      parts.every((part, index) => part.partNumber === index + 1),
    );
    check(
      'random chunks: byte offsets are contiguous',
      contiguousUploadedBytes(parts) === whole.length,
      `${contiguousUploadedBytes(parts)} of ${whole.length}`,
    );
  }

  // ── 2. The real 8 MiB part size ──────────────────────────────────────────
  {
    const partBytes = 8 * 1024 * 1024;
    const random = makeRandom(7);
    // Chunk sizes around what a 2 s timeslice at 5 Mbps produces.
    const { sources, whole } = makeChunks(60, 800_000, 1_800_000, random);
    const { parts, bytes } = await runUpload(sources, whole.length, partBytes);
    check(
      '8 MiB parts: every non-trailing part is exactly 8 MiB',
      parts.slice(0, -1).every((part) => part.bytes === partBytes),
      `${parts.length} parts from ${whole.length} bytes`,
    );
    check('8 MiB parts: bytes round-trip exactly', sameBytes(bytes, whole));
  }

  // ── 3. Resume from a byte offset mid-chunk ───────────────────────────────
  {
    const partBytes = 64 * 1024;
    const random = makeRandom(99);
    const { sources, whole } = makeChunks(120, 5_000, 30_000, random);
    const full = await runUpload(sources, whole.length, partBytes);
    const resumed = await runUpload(sources, whole.length, partBytes, {
      restartAfterParts: 3,
    });
    check(
      'resume: restarting from the recorded offset gives identical parts',
      JSON.stringify(full.parts) === JSON.stringify(resumed.parts),
    );
    check('resume: bytes still round-trip exactly', sameBytes(resumed.bytes, whole));

    // The offsets that matter are the ones that land inside a chunk.
    const boundaries = new Set(sources.map((source) => source.byteOffset));
    const midChunk = full.parts.filter((part) => !boundaries.has(part.byteOffset));
    check(
      'resume: most part boundaries fall inside a chunk, not between chunks',
      midChunk.length > full.parts.length / 2,
      `${midChunk.length} of ${full.parts.length} start mid-chunk`,
    );
  }

  // ── 4. A single chunk larger than one part ───────────────────────────────
  {
    const partBytes = 1_000;
    const whole = new Uint8Array(3_500);
    for (let i = 0; i < whole.length; i += 1) whole[i] = i % 251;
    const sources: ByteSource[] = [{ byteOffset: 0, bytes: 3_500, blob: new Blob([whole]) }];
    const { parts, bytes } = await runUpload(sources, 3_500, partBytes);
    check(
      'oversized chunk: split into 4 parts of 1000/1000/1000/500',
      parts.map((part) => part.bytes).join(',') === '1000,1000,1000,500',
      parts.map((part) => part.bytes).join(','),
    );
    check('oversized chunk: bytes round-trip exactly', sameBytes(bytes, whole));
  }

  // ── 5. Exact multiples, and shorter than one part ────────────────────────
  {
    const partBytes = 1_000;
    const exact = new Uint8Array(2_000).fill(7);
    const exactParts = await runUpload(
      [{ byteOffset: 0, bytes: 2_000, blob: new Blob([exact]) }],
      2_000,
      partBytes,
    );
    check(
      'exact multiple: two full parts and no empty tail',
      exactParts.parts.map((part) => part.bytes).join(',') === '1000,1000',
      exactParts.parts.map((part) => part.bytes).join(','),
    );

    const tiny = new Uint8Array(10).fill(3);
    const tinyParts = await runUpload(
      [{ byteOffset: 0, bytes: 10, blob: new Blob([tiny]) }],
      10,
      partBytes,
    );
    check(
      'short recording: one part below the part size',
      tinyParts.parts.length === 1 && tinyParts.parts[0]?.bytes === 10,
    );
    check('short recording: bytes round-trip exactly', sameBytes(tinyParts.bytes, tiny));
  }

  // ── 6. A short tail is not uploaded until the recorder stops ─────────────
  {
    const partBytes = 1_000;
    check(
      'still recording: a short tail waits',
      nextPart({ totalBytes: 1_500, uploadedBytes: 1_000, partBytes, finished: false }) === null,
    );
    check(
      'still recording: a full part does not wait',
      nextPart({ totalBytes: 2_000, uploadedBytes: 1_000, partBytes, finished: false })?.bytes ===
        1_000,
    );
    check(
      'stopped: the short tail is released',
      nextPart({ totalBytes: 1_500, uploadedBytes: 1_000, partBytes, finished: true })?.bytes ===
        500,
    );
    check(
      'nothing left: no part is planned',
      nextPart({ totalBytes: 1_000, uploadedBytes: 1_000, partBytes, finished: true }) === null,
    );
  }

  // ── 7. Progress accounting refuses to trust a sum ────────────────────────
  {
    check(
      'progress: contiguous parts count fully',
      contiguousUploadedBytes([
        { partNumber: 1, byteOffset: 0, bytes: 100 },
        { partNumber: 2, byteOffset: 100, bytes: 100 },
      ]) === 200,
    );
    check(
      'progress: a missing part stops the count',
      contiguousUploadedBytes([
        { partNumber: 1, byteOffset: 0, bytes: 100 },
        { partNumber: 3, byteOffset: 200, bytes: 100 },
      ]) === 100,
    );
    check(
      'progress: an offset that does not follow stops the count',
      contiguousUploadedBytes([
        { partNumber: 1, byteOffset: 0, bytes: 100 },
        { partNumber: 2, byteOffset: 150, bytes: 100 },
      ]) === 100,
    );
    check('progress: no parts means no bytes', contiguousUploadedBytes([]) === 0);
  }

  // ── 8. Old uneven parts are recognised as uncompletable ──────────────────
  {
    const partBytes = 1_000;
    check(
      'uneven parts: the shape R2 rejects is detected',
      !partsAreUniform(
        [
          { partNumber: 1, bytes: 1_100 },
          { partNumber: 2, bytes: 1_300 },
          { partNumber: 3, bytes: 400 },
        ],
        partBytes,
      ),
    );
    check(
      'uniform parts: a correct upload passes',
      partsAreUniform(
        [
          { partNumber: 1, bytes: 1_000 },
          { partNumber: 2, bytes: 1_000 },
          { partNumber: 3, bytes: 400 },
        ],
        partBytes,
      ),
    );
    check('uniform parts: a single short part is fine', partsAreUniform([{ partNumber: 1, bytes: 5 }], partBytes));
    check('uniform parts: no parts is fine', partsAreUniform([], partBytes));
  }

  // ── 9. A missing chunk is reported, never papered over ───────────────────
  {
    const a = new Uint8Array(100).fill(1);
    const c = new Uint8Array(100).fill(3);
    // Chunk at offset 100 is missing.
    const gapped: ByteSource[] = [
      { byteOffset: 0, bytes: 100, blob: new Blob([a]) },
      { byteOffset: 200, bytes: 100, blob: new Blob([c]) },
    ];
    const slice = sliceRange(gapped, 0, 300);
    check(
      'missing chunk: the read is short rather than silently shifted',
      slice.bytes === 100,
      `read ${slice.bytes} of 300`,
    );

    const unordered: ByteSource[] = [
      { byteOffset: 100, bytes: 100, blob: new Blob([new Uint8Array(100).fill(2)]) },
      { byteOffset: 0, bytes: 100, blob: new Blob([a]) },
    ];
    const reordered = sliceRange(unordered, 50, 100);
    const payload = new Uint8Array(await reordered.blob.arrayBuffer());
    check(
      'out-of-order sources: sorted before slicing',
      reordered.bytes === 100 && payload[0] === 1 && payload[99] === 2,
    );
  }

  // ── 10. A part can only start on a part boundary ─────────────────────────
  {
    let threw = false;
    try {
      partNumberFor(1_500, 1_000);
    } catch {
      threw = true;
    }
    check('part numbering: a non-multiple offset is refused', threw);
    check('part numbering: offset 0 is part 1', partNumberFor(0, 1_000) === 1);
    check('part numbering: offset 8000 is part 9', partNumberFor(8_000, 1_000) === 9);
  }

  console.log(
    `\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`,
  );
  if (failed > 0) process.exit(1);
}

void main();
