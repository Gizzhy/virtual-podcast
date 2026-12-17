import { S3Client } from '@aws-sdk/client-s3';
import { slugify } from '@/lib/ids';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name}`);
  return value;
}

let cached: S3Client | null = null;

/**
 * S3 client pointed at Cloudflare R2.
 *
 * Two settings here are not optional:
 *
 * - `forcePathStyle: true`. R2's S3 endpoint addresses buckets in the path
 *   (`https://<account>.r2.cloudflarestorage.com/<bucket>/<key>`). The SDK
 *   defaults to virtual-hosted style, which R2 does not serve, and the failure
 *   surfaces as a DNS or 404 error that says nothing about addressing style.
 *
 * - `region: 'auto'`. R2 has no regions, but SigV4 still needs a region to
 *   sign with, and 'auto' is the one R2 accepts.
 */
export function r2Client(): S3Client {
  if (cached) return cached;
  cached = new S3Client({
    region: 'auto',
    endpoint: `https://${requireEnv('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: requireEnv('R2_ACCESS_KEY_ID'),
      secretAccessKey: requireEnv('R2_SECRET_ACCESS_KEY'),
    },
  });
  return cached;
}

export function r2Bucket(): string {
  return requireEnv('R2_BUCKET');
}

/**
 * Object key for one participant's track.
 *
 * Built only from values the server already trusts — the session id, the
 * caller's uid and the display name on their participant document — never from
 * the request body. If a client could choose its own key, it could overwrite
 * somebody else's recording.
 *
 * The `sessions/<sessionId>/` prefix is what the render script lists to find
 * every track in a session.
 */
export function trackObjectKey(params: {
  sessionId: string;
  trackId: string;
  displayName: string;
  extension: string;
}): string {
  const name = slugify(params.displayName);
  const extension = /^[a-z0-9]{1,8}$/.test(params.extension) ? params.extension : 'bin';
  return `sessions/${params.sessionId}/${name}-${params.trackId}.${extension}`;
}

/**
 * How long a presigned part URL stays valid.
 *
 * Long enough that a slow part on a bad connection does not expire mid-flight,
 * short enough that a leaked URL is not useful for long. The uploader
 * re-presigns on any failure anyway, so expiry is never fatal.
 */
export const PRESIGN_EXPIRY_SECONDS = 60 * 60;
