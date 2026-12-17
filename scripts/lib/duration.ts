/**
 * Parse a time like "30s", "2m", "1m30s", "1500ms" or a bare number of seconds.
 *
 * Bare numbers mean seconds rather than milliseconds: "--sample 30" asking for
 * thirty milliseconds would be a strange thing to want, and a silent one.
 */
export function parseDuration(value: string, flag: string): number {
  const trimmed = value.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1_000);

  const pattern = /^(?:(\d+(?:\.\d+)?)m(?!s))?(?:(\d+(?:\.\d+)?)s)?$|^(\d+(?:\.\d+)?)ms$/;
  const match = pattern.exec(trimmed);
  if (!match || (!match[1] && !match[2] && !match[3])) {
    throw new Error(`${flag} could not read "${value}". Try 30s, 2m, 1m30s or 1500ms.`);
  }
  if (match[3]) return Math.round(Number(match[3]));
  const minutes = match[1] ? Number(match[1]) : 0;
  const secs = match[2] ? Number(match[2]) : 0;
  return Math.round((minutes * 60 + secs) * 1_000);
}
