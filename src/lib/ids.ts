const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';

/**
 * Length of a generated room id.
 *
 * A room link is the capability: anyone holding it can open the green room and
 * add themselves as a participant, with no further check. So the id has to be
 * unguessable, not merely unique. 22 characters of this 31-character alphabet
 * is ~109 bits of entropy, which is well past brute force and still short
 * enough to paste around. The alphabet drops 0/1/i/l/o so ids survive being
 * read aloud.
 *
 * Firestore rules enforce ROOM_ID_MIN_LENGTH on create, so a client cannot talk
 * the server into a short or sequential id.
 */
export const ROOM_ID_LENGTH = 22;
export const ROOM_ID_MIN_LENGTH = 20;
export const ROOM_ID_MAX_LENGTH = 32;

export function generateId(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[(bytes[i] ?? 0) % ALPHABET.length];
  }
  return out;
}

export function generateRoomId(length = ROOM_ID_LENGTH): string {
  return generateId(length);
}

/** Session ids are never shared as links, but stay unguessable anyway. */
export function generateSessionId(): string {
  return generateId(20);
}

/** Per-participant recording track id, unique within a session. */
export function generateTrackId(): string {
  return generateId(16);
}

const ID_PATTERN = new RegExp(`^[${ALPHABET}]{10,40}$`);

export function isValidId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/**
 * Validation for ids we *read*.
 *
 * Deliberately more permissive than what we generate: it accepts anything from
 * 10 characters up, so links created before the length change still open. New
 * ids are long by construction and by rule; being lenient here costs nothing,
 * because a 10-character id was already ~49 bits.
 */
const READ_PATTERN = new RegExp(`^[${ALPHABET}]{10,${ROOM_ID_MAX_LENGTH}}$`);

export function isValidRoomId(value: string): boolean {
  return READ_PATTERN.test(value);
}

/**
 * Accept either a full room link or a bare room id.
 *
 * People paste whatever is in their clipboard: the whole URL from the host, the
 * URL with a trailing slash or a query string, or just the id out of a chat
 * message. Returns null when nothing usable is in there.
 */
export function parseRoomInput(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  // A full or partial URL containing /r/<id>.
  const fromPath = /\/r\/([^/?#\s]+)/.exec(trimmed);
  const candidate = fromPath?.[1] ?? trimmed.replace(/^\/+|\/+$/g, '');

  const normalized = candidate.toLowerCase();
  return isValidRoomId(normalized) ? normalized : null;
}

export function sanitizeDisplayName(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 40);
}

/** Filesystem- and S3-safe version of a display name, for object keys. */
export function slugify(value: string): string {
  const slug = value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug.length > 0 ? slug : 'participant';
}
