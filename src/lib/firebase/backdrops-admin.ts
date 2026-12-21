import { adminDb, ForbiddenError, NotFoundError } from './admin';
import { generateId } from '@/lib/ids';
import type { BackdropAsset } from '@/types';

const BACKDROPS = 'backdrops';

/**
 * The host's own backdrop images.
 *
 * Written only by the server, like sessions and tracks, for the same reason:
 * the R2 object key is what an upload is authorized against, and a client that
 * could choose its own key could write over someone else's artwork — or over a
 * recording, if it chose a key under `sessions/`.
 */

/** Image types a browser can both upload and display, and ffmpeg can read. */
export const BACKDROP_CONTENT_TYPES: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/**
 * The most one backdrop may weigh.
 *
 * A 1080p frame needs nothing like this; the limit is here to stop a 60 MB
 * phone photo quietly becoming something every render has to download.
 */
export const MAX_BACKDROP_BYTES = 12 * 1024 * 1024;

export function backdropObjectKey(hostUid: string, backdropId: string, extension: string): string {
  return `backdrops/${hostUid}/${backdropId}.${extension}`;
}

function asBackdrop(id: string, data: Record<string, unknown>): BackdropAsset {
  const str = (key: string): string => (typeof data[key] === 'string' ? (data[key] as string) : '');
  const nullableNum = (key: string): number | null =>
    typeof data[key] === 'number' ? (data[key] as number) : null;
  return {
    id,
    hostUid: str('hostUid'),
    name: str('name') || 'Backdrop',
    r2Key: str('r2Key'),
    contentType: str('contentType'),
    bytes: typeof data.bytes === 'number' ? data.bytes : 0,
    width: nullableNum('width'),
    height: nullableNum('height'),
    createdAtServer: typeof data.createdAtServer === 'number' ? data.createdAtServer : 0,
    state: data.state === 'ready' ? 'ready' : 'pending',
  };
}

export async function createBackdrop(params: {
  readonly hostUid: string;
  readonly name: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly width: number | null;
  readonly height: number | null;
}): Promise<BackdropAsset> {
  const extension = BACKDROP_CONTENT_TYPES[params.contentType];
  if (!extension) {
    throw new Error(`Unsupported image type ${params.contentType}`);
  }
  const id = generateId(16);
  const backdrop: Omit<BackdropAsset, 'id'> = {
    hostUid: params.hostUid,
    name: params.name,
    r2Key: backdropObjectKey(params.hostUid, id, extension),
    contentType: params.contentType,
    bytes: params.bytes,
    width: params.width,
    height: params.height,
    createdAtServer: Date.now(),
    // Not usable until the bytes are confirmed in R2. A presigned PUT that was
    // never used would otherwise leave a backdrop in the library that renders
    // as a missing file hours later.
    state: 'pending',
  };
  await adminDb().collection(BACKDROPS).doc(id).set(backdrop);
  return { id, ...backdrop };
}

export async function requireOwnedBackdrop(
  backdropId: string,
  hostUid: string,
): Promise<BackdropAsset> {
  const snapshot = await adminDb().collection(BACKDROPS).doc(backdropId).get();
  if (!snapshot.exists) throw new NotFoundError('That backdrop does not exist');
  const backdrop = asBackdrop(backdropId, snapshot.data() ?? {});
  if (backdrop.hostUid !== hostUid) throw new ForbiddenError('That backdrop is not yours');
  return backdrop;
}

/** Mark an upload finished, with the size R2 actually accepted. */
export async function markBackdropReady(
  backdropId: string,
  bytes: number,
): Promise<void> {
  await adminDb().collection(BACKDROPS).doc(backdropId).update({ state: 'ready', bytes });
}

export async function deleteBackdrop(backdropId: string): Promise<void> {
  await adminDb().collection(BACKDROPS).doc(backdropId).delete();
}
