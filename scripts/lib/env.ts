import { readFileSync } from 'node:fs';

/**
 * Minimal .env.local reader.
 *
 * Scripts here run outside Next, which would otherwise load this file for them.
 * Existing environment variables always win, so a value exported in the shell
 * overrides the file rather than the other way round.
 */
export function loadEnvLocal(baseUrl: string | URL = import.meta.url): void {
  let contents: string;
  try {
    contents = readFileSync(new URL('../../.env.local', baseUrl), 'utf8');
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

export function requireEnv(names: readonly string[]): void {
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(
      `Missing environment variables: ${missing.join(', ')}. Put them in .env.local or export them.`,
    );
  }
}
