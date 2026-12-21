'use client';

import { openDB, type IDBPDatabase } from 'idb';

/**
 * One still frame per recording, for the layout preview.
 *
 * The settings page has to show what a layout will look like, and a layout of
 * grey rectangles shows nothing: whether a shot survives `fill` cropping is a
 * question about that person's framing, not about geometry. So a frame is
 * pulled out of each recording and drawn into the preview.
 *
 * Getting one is harder than it sounds. A recording is a WebM assembled from
 * MediaRecorder chunks, it can be hundreds of megabytes, and it frequently has
 * no seek index at all — MediaRecorder writes a live stream, not a finished
 * file. So:
 *
 *   - Only the HEAD of the object is fetched, with a Range request. A few
 *     megabytes is plenty for the opening frames and avoids pulling a whole
 *     session over the wire to make a thumbnail.
 *   - The frame is taken from near the START rather than by seeking. A seek
 *     into an unindexed WebM either fails or silently reads to the end.
 *   - The result is cached in IndexedDB, keyed by track id, so opening the
 *     page a second time costs nothing.
 *   - Failure is normal and must look it. A recording that will not decode
 *     gives back null, and the preview draws initials instead. The geometry —
 *     which is the part that has to be right — is unaffected.
 *
 * Range requests need `range` in the bucket's CORS AllowedHeaders. Without it
 * the fetch fails and every tile falls back to initials, which is the symptom
 * to look for if the preview is suddenly all letters.
 */

/** How much of the object to pull. Enough for a keyframe, far short of a file. */
const HEAD_BYTES = 4 * 1024 * 1024;

/** Thumbnails are drawn small: this is a preview tile, not a deliverable. */
const THUMBNAIL_WIDTH = 480;

/** How long to wait for a browser to decode something it may well refuse. */
const DECODE_TIMEOUT_MS = 12_000;

const DB_NAME = 'studio-previews';
const STORE = 'frames';

export interface PreviewFrame {
  /** A data URL, ready for an <img> or a CSS background. */
  readonly dataUrl: string;
  readonly width: number;
  readonly height: number;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

function database(): Promise<IDBPDatabase> {
  dbPromise ??= openDB(DB_NAME, 1, {
    upgrade(db) {
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    },
  });
  return dbPromise;
}

export async function cachedFrame(trackId: string): Promise<PreviewFrame | null> {
  try {
    const db = await database();
    return (await db.get(STORE, trackId)) ?? null;
  } catch {
    // A private window, a full disk, a browser with storage disabled. None of
    // these should cost the preview anything but a re-fetch.
    return null;
  }
}

async function cacheFrame(trackId: string, frame: PreviewFrame): Promise<void> {
  try {
    const db = await database();
    await db.put(STORE, frame, trackId);
  } catch {
    // Not worth reporting: the frame is already on screen.
  }
}

export async function forgetFrames(): Promise<void> {
  try {
    const db = await database();
    await db.clear(STORE);
  } catch {
    // Nothing cached is the state we were trying to reach anyway.
  }
}

/** Draw whatever the video element is showing into a small JPEG. */
function drawThumbnail(video: HTMLVideoElement): PreviewFrame | null {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (width <= 0 || height <= 0) return null;

  const scale = Math.min(1, THUMBNAIL_WIDTH / width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.round(width * scale));
  canvas.height = Math.max(2, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) return null;
  context.drawImage(video, 0, 0, canvas.width, canvas.height);

  // The aspect ratio reported is the SOURCE's, not the thumbnail's: the
  // preview letterboxes by the track's real shape, and a rounded thumbnail
  // would move the bars by a pixel or two.
  return { dataUrl: canvas.toDataURL('image/jpeg', 0.72), width, height };
}

/**
 * Decode the first frame of a blob.
 *
 * Deliberately does not seek. The file may have no index, and asking an
 * unindexed WebM for a position either does nothing or reads the whole thing;
 * `loadeddata` means a frame is decoded and ready, which is all this needs.
 */
function firstFrameOf(blob: Blob): Promise<PreviewFrame | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    let settled = false;

    const finish = (frame: PreviewFrame | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      resolve(frame);
    };

    const timer = setTimeout(() => finish(null), DECODE_TIMEOUT_MS);

    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.addEventListener('loadeddata', () => finish(drawThumbnail(video)), { once: true });
    video.addEventListener('error', () => finish(null), { once: true });
    video.src = url;
  });
}

/**
 * Pull one still frame out of a recording, by URL.
 *
 * The URL is presigned and short-lived, so it is fetched rather than kept. A
 * ranged fetch is tried first and a full one only if the server refused the
 * range — which, for an object that can be a few hundred megabytes, is a
 * fallback worth being reluctant about, so it is capped by the same read.
 */
export async function captureFrame(
  trackId: string,
  url: string,
  mimeType: string,
): Promise<PreviewFrame | null> {
  const cached = await cachedFrame(trackId);
  if (cached) return cached;

  let blob: Blob | null = null;
  try {
    const response = await fetch(url, { headers: { Range: `bytes=0-${HEAD_BYTES - 1}` } });
    if (response.ok || response.status === 206) {
      const bytes = await response.arrayBuffer();
      // A ranged response the server ignored comes back whole and 200; either
      // way what is in hand is the head of the file, which is what is wanted.
      blob = new Blob([bytes.slice(0, HEAD_BYTES)], { type: mimeType || 'video/webm' });
    }
  } catch {
    blob = null;
  }
  if (!blob) return null;

  const frame = await firstFrameOf(blob);
  if (frame) await cacheFrame(trackId, frame);
  return frame;
}

/** Initials for a tile with no frame, so it still reads as a person. */
export function initialsOf(displayName: string): string {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  const first = parts[0]?.[0] ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
  return `${first}${last}`.toUpperCase();
}
