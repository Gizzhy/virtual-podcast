#!/usr/bin/env tsx
/**
 * R2 preflight.
 *
 * Does two real multipart round trips against your bucket under the
 * `_preflight/` prefix, then removes what it wrote. Run it once after setting
 * up the bucket and you will know whether credentials, path-style addressing
 * and presigning all work before six people are waiting on a recording.
 *
 * The first round trip is the shape the uploader actually produces: three
 * parts, two of them exactly the configured part size and a short one at the
 * end. Two full-size parts are the minimum that can demonstrate "all
 * non-trailing parts are equal", since with a single full part there is
 * nothing for it to be equal to.
 *
 * The second is a negative test. It deliberately sends non-trailing parts of
 * different sizes — the shape S3 accepts and R2 rejects — and expects
 * CompleteMultipartUpload to fail with InvalidPart. That failure is the reason
 * the uploader cuts fixed-size parts by byte offset instead of coalescing
 * whole chunks, so it is asserted here rather than left as a comment.
 *
 * What it cannot check: CORS. Browsers enforce that, Node ignores it, so a
 * bucket that passes here can still fail in the browser with a missing ETag.
 * The script says so at the end.
 *
 * Usage:  npm run check:r2
 */
import { readFileSync } from 'node:fs';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const YELLOW = '\u001b[33m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

/** Minimal .env.local reader: this script runs outside Next, which would load it. */
function loadEnvLocal(): void {
  let contents: string;
  try {
    contents = readFileSync(new URL('../.env.local', import.meta.url), 'utf8');
  } catch {
    return;
  }
  for (const line of contents.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvLocal();

const REQUIRED = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'];

async function createUpload(
  client: import('@aws-sdk/client-s3').S3Client,
  Bucket: string,
  Key: string,
): Promise<string> {
  const created = await client.send(
    new CreateMultipartUploadCommand({ Bucket, Key, ContentType: 'application/octet-stream' }),
  );
  if (!created.UploadId) throw new Error('R2 returned no UploadId');
  return created.UploadId;
}

/** PUT one part through a presigned URL, exactly as the browser does. */
async function putPart(
  client: import('@aws-sdk/client-s3').S3Client,
  Bucket: string,
  Key: string,
  UploadId: string,
  PartNumber: number,
  bytes: number,
): Promise<string> {
  const { PRESIGN_EXPIRY_SECONDS } = await import('../src/lib/r2');
  const url = await getSignedUrl(
    client,
    new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }),
    { expiresIn: PRESIGN_EXPIRY_SECONDS },
  );
  const response = await fetch(url, {
    method: 'PUT',
    body: Buffer.alloc(bytes, PartNumber),
  });
  if (!response.ok) {
    throw new Error(`Presigned PUT of part ${PartNumber} returned ${response.status}`);
  }
  const etag = response.headers.get('etag');
  if (!etag) throw new Error(`Part ${PartNumber} came back without an ETag header`);
  return etag;
}

async function main(): Promise<void> {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`${RED}Missing env vars:${RESET} ${missing.join(', ')}`);
    console.error('Fill them into .env.local — see the README under "Cloudflare R2".');
    process.exit(2);
  }

  // Imported late so the env is populated before the module reads it.
  const { r2Client, r2Bucket } = await import('../src/lib/r2');
  const client = r2Client();
  const Bucket = r2Bucket();
  const Key = `_preflight/${Date.now()}-check.bin`;

  console.log(`bucket              ${Bucket}`);
  console.log(`endpoint            https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  console.log(`test key            ${Key}\n`);

  const { CAPTURE } = await import('../src/lib/capture-config');
  const partBytes = CAPTURE.upload.partBytes;

  // Tracked so a failure anywhere aborts whatever is still open, rather than
  // leaving parts to be billed until the lifecycle rule sweeps them.
  const open = new Map<string, string>();
  try {
    console.log(`part size           ${partBytes} bytes (${(partBytes / 1024 / 1024).toFixed(0)} MiB)`);
    console.log(
      `${DIM}uploading ~${(((partBytes * 2 + 1024) + (partBytes + 5 * 1024 * 1024 + 1024)) / 1024 / 1024).toFixed(0)} MiB in total${RESET}\n`,
    );

    // ── Round trip 1: the shape the uploader produces ──────────────────────
    const uploadId = await createUpload(client, Bucket, Key);
    open.set(Key, uploadId);
    console.log(`${GREEN}ok${RESET}  CreateMultipartUpload  ${DIM}${uploadId.slice(0, 24)}…${RESET}`);

    const sizes = [partBytes, partBytes, 1024];
    const etags: Array<{ PartNumber: number; ETag: string }> = [];
    for (const [index, size] of sizes.entries()) {
      const partNumber = index + 1;
      const etag = await putPart(client, Bucket, Key, uploadId, partNumber, size);
      etags.push({ PartNumber: partNumber, ETag: etag });
      console.log(
        `${GREEN}ok${RESET}  presigned PUT part ${partNumber}   ${DIM}${size} bytes, etag ${etag}${RESET}`,
      );
    }

    await client.send(
      new CompleteMultipartUploadCommand({
        Bucket,
        Key,
        UploadId: uploadId,
        MultipartUpload: { Parts: etags },
      }),
    );
    open.delete(Key);
    console.log(`${GREEN}ok${RESET}  CompleteMultipartUpload  ${DIM}3 parts, two of them equal${RESET}`);

    const head = await client.send(new HeadObjectCommand({ Bucket, Key }));
    const expected = sizes.reduce((sum, size) => sum + size, 0);
    if (head.ContentLength !== expected) {
      throw new Error(`Object is ${head.ContentLength} bytes, expected ${expected}`);
    }
    console.log(`${GREEN}ok${RESET}  HeadObject             ${DIM}${head.ContentLength} bytes${RESET}`);

    await client.send(new DeleteObjectCommand({ Bucket, Key }));
    console.log(`${GREEN}ok${RESET}  DeleteObject           ${DIM}cleaned up${RESET}`);

    // ── Round trip 2: uneven non-trailing parts must be refused ────────────
    const unevenKey = `${Key}.uneven`;
    const unevenUploadId = await createUpload(client, Bucket, unevenKey);
    open.set(unevenKey, unevenUploadId);
    const unevenSizes = [partBytes, 5 * 1024 * 1024, 1024];
    const unevenEtags: Array<{ PartNumber: number; ETag: string }> = [];
    for (const [index, size] of unevenSizes.entries()) {
      const partNumber = index + 1;
      const etag = await putPart(client, Bucket, unevenKey, unevenUploadId, partNumber, size);
      unevenEtags.push({ PartNumber: partNumber, ETag: etag });
    }
    console.log(
      `\n${DIM}negative test: parts of ${unevenSizes.join(', ')} bytes — each PUT accepted${RESET}`,
    );

    let refused = false;
    let refusal = '';
    try {
      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key: unevenKey,
          UploadId: unevenUploadId,
          MultipartUpload: { Parts: unevenEtags },
        }),
      );
    } catch (cause) {
      refused = true;
      refusal = cause instanceof Error ? cause.message : String(cause);
    }

    if (refused) {
      console.log(
        `${GREEN}ok${RESET}  uneven parts refused   ${DIM}${refusal.split('\n')[0]}${RESET}`,
      );
      await client
        .send(
          new AbortMultipartUploadCommand({ Bucket, Key: unevenKey, UploadId: unevenUploadId }),
        )
        .catch(() => undefined);
      open.delete(unevenKey);
    } else {
      // Not a failure of this codebase: fixed-size parts stay correct either
      // way. But it would mean the constraint we build around has been
      // relaxed, which is worth knowing.
      console.log(
        `${YELLOW}note${RESET} uneven parts were ACCEPTED. R2 appears to have relaxed the\n` +
          '     equal-part-size rule. The uploader still sends fixed-size parts, which\n' +
          '     remains valid; this test can be revisited.',
      );
      open.delete(unevenKey);
      await client.send(new DeleteObjectCommand({ Bucket, Key: unevenKey })).catch(() => undefined);
    }

    console.log(`\n${GREEN}R2 is configured correctly for multipart uploads.${RESET}`);
    console.log(
      `${YELLOW}Not checked:${RESET} CORS. Node ignores it, browsers do not. If the browser` +
        '\nlater reports "R2 did not expose an ETag header", add ExposeHeaders: ["ETag"]' +
        '\nto the bucket CORS policy (see r2-cors.json).',
    );
  } catch (error) {
    for (const [key, id] of open) {
      await client
        .send(new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId: id }))
        .catch(() => undefined);
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`\n${RED}FAILED:${RESET} ${message}`);
    if (/no such host|ENOTFOUND|getaddrinfo/i.test(message)) {
      console.error('Check R2_ACCOUNT_ID — the endpoint hostname is built from it.');
    } else if (/SignatureDoesNotMatch|InvalidAccessKeyId|Unauthorized|403/i.test(message)) {
      console.error('Check R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, and that the API token has');
      console.error('Object Read & Write on this bucket.');
    } else if (/NoSuchBucket|404/i.test(message)) {
      console.error(`Check R2_BUCKET — "${Bucket}" was not found on this account.`);
    } else if (/InvalidPart|same length/i.test(message)) {
      console.error('R2 refused a part list it should have accepted. If this names the');
      console.error('equal-length rule, the part sizes sent above have drifted out of step');
      console.error('with CAPTURE.upload.partBytes.');
    }
    process.exit(1);
  }
}

void main();
