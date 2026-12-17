#!/usr/bin/env tsx
/**
 * R2 preflight.
 *
 * Does one real multipart round trip against your bucket — create, presign,
 * PUT, complete, HEAD, delete — under the `_preflight/` prefix, then removes
 * what it wrote. Run it once after setting up the bucket and you will know
 * whether credentials, path-style addressing and presigning all work before
 * six people are waiting on a recording.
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

async function main(): Promise<void> {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`${RED}Missing env vars:${RESET} ${missing.join(', ')}`);
    console.error('Fill them into .env.local — see the README under "Cloudflare R2".');
    process.exit(2);
  }

  // Imported late so the env is populated before the module reads it.
  const { r2Client, r2Bucket, PRESIGN_EXPIRY_SECONDS } = await import('../src/lib/r2');
  const client = r2Client();
  const Bucket = r2Bucket();
  const Key = `_preflight/${Date.now()}-check.bin`;

  console.log(`bucket              ${Bucket}`);
  console.log(`endpoint            https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
  console.log(`test key            ${Key}\n`);

  let uploadId: string | undefined;
  try {
    const created = await client.send(
      new CreateMultipartUploadCommand({ Bucket, Key, ContentType: 'application/octet-stream' }),
    );
    uploadId = created.UploadId;
    if (!uploadId) throw new Error('R2 returned no UploadId');
    console.log(`${GREEN}ok${RESET}  CreateMultipartUpload  ${DIM}${uploadId.slice(0, 24)}…${RESET}`);

    // Two parts, because a single-part upload would not exercise the 5 MiB
    // floor that the real uploader has to work around.
    const first = Buffer.alloc(5 * 1024 * 1024, 1);
    const second = Buffer.alloc(1024, 2);
    const etags: Array<{ PartNumber: number; ETag: string }> = [];

    for (const [index, body] of [first, second].entries()) {
      const partNumber = index + 1;
      const url = await getSignedUrl(
        client,
        new UploadPartCommand({ Bucket, Key, UploadId: uploadId, PartNumber: partNumber }),
        { expiresIn: PRESIGN_EXPIRY_SECONDS },
      );
      const response = await fetch(url, { method: 'PUT', body });
      if (!response.ok) {
        throw new Error(`Presigned PUT of part ${partNumber} returned ${response.status}`);
      }
      const etag = response.headers.get('etag');
      if (!etag) throw new Error(`Part ${partNumber} came back without an ETag header`);
      etags.push({ PartNumber: partNumber, ETag: etag });
      console.log(
        `${GREEN}ok${RESET}  presigned PUT part ${partNumber}   ${DIM}${body.length} bytes, etag ${etag}${RESET}`,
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
    uploadId = undefined;
    console.log(`${GREEN}ok${RESET}  CompleteMultipartUpload`);

    const head = await client.send(new HeadObjectCommand({ Bucket, Key }));
    const expected = first.length + second.length;
    if (head.ContentLength !== expected) {
      throw new Error(`Object is ${head.ContentLength} bytes, expected ${expected}`);
    }
    console.log(`${GREEN}ok${RESET}  HeadObject             ${DIM}${head.ContentLength} bytes${RESET}`);

    await client.send(new DeleteObjectCommand({ Bucket, Key }));
    console.log(`${GREEN}ok${RESET}  DeleteObject           ${DIM}cleaned up${RESET}`);

    console.log(`\n${GREEN}R2 is configured correctly for multipart uploads.${RESET}`);
    console.log(
      `${YELLOW}Not checked:${RESET} CORS. Node ignores it, browsers do not. If the browser` +
        '\nlater reports "R2 did not expose an ETag header", add ExposeHeaders: ["ETag"]' +
        '\nto the bucket CORS policy (see r2-cors.json).',
    );
  } catch (error) {
    if (uploadId) {
      await client
        .send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId: uploadId }))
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
    }
    process.exit(1);
  }
}

void main();
