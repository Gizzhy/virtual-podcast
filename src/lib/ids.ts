const ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';

/**
 * Short, unambiguous, URL-safe id. The alphabet drops 0/1/i/l/o so ids survive
 * being read aloud or typed by hand. 10 chars of a 31-char alphabet is ~49 bits,
 * which is plenty for unguessable room links at this scale.
 */
export function shortId(length = 10): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[(bytes[i] ?? 0) % ALPHABET.length];
  }
  return out;
}

const ID_PATTERN = /^[23456789abcdefghjkmnpqrstuvwxyz]{6,32}$/;

export function isValidShortId(value: string): boolean {
  return ID_PATTERN.test(value);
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
