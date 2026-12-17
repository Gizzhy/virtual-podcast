import { accessSync, constants } from 'node:fs';
import path from 'node:path';

/**
 * Which ffmpeg to run.
 *
 * The reason this is not just "ffmpeg": a shell with conda, pyenv, nvm or any
 * other environment manager active can put a different ffmpeg first on PATH,
 * and those builds are usually minimal. The symptom is confusing — the render
 * works, but drawtext or a hardware encoder is mysteriously absent — so the
 * binary in use is resolved explicitly and printed.
 *
 * Order: an explicit --ffmpeg, then FFMPEG_PATH, then Homebrew's, then
 * whatever PATH finds.
 */
export const HOMEBREW_FFMPEG = '/opt/homebrew/bin/ffmpeg';
const HOMEBREW_FFMPEG_INTEL = '/usr/local/bin/ffmpeg';

export interface FfmpegChoice {
  readonly ffmpeg: string;
  readonly ffprobe: string;
  readonly reason: 'flag' | 'env' | 'homebrew' | 'path';
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * ffprobe beside the chosen ffmpeg.
 *
 * They have to come from the same build: a 7.x ffprobe reporting on a file a
 * 9.x ffmpeg wrote is a class of mismatch nobody wants to debug at midnight.
 */
function probeBeside(ffmpeg: string): string {
  if (ffmpeg === 'ffmpeg') return 'ffprobe';
  const candidate = path.join(path.dirname(ffmpeg), 'ffprobe');
  return isExecutable(candidate) ? candidate : 'ffprobe';
}

export function resolveFfmpeg(
  explicit?: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
): FfmpegChoice {
  if (explicit) {
    if (!isExecutable(explicit)) {
      throw new Error(`--ffmpeg "${explicit}" is not an executable file.`);
    }
    return { ffmpeg: explicit, ffprobe: probeBeside(explicit), reason: 'flag' };
  }

  const fromEnv = env.FFMPEG_PATH;
  if (fromEnv) {
    if (!isExecutable(fromEnv)) {
      throw new Error(`FFMPEG_PATH is set to "${fromEnv}", which is not an executable file.`);
    }
    return { ffmpeg: fromEnv, ffprobe: probeBeside(fromEnv), reason: 'env' };
  }

  for (const candidate of [HOMEBREW_FFMPEG, HOMEBREW_FFMPEG_INTEL]) {
    if (isExecutable(candidate)) {
      return { ffmpeg: candidate, ffprobe: probeBeside(candidate), reason: 'homebrew' };
    }
  }

  return { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', reason: 'path' };
}

/**
 * The binaries every spawn in this process should use.
 *
 * Module-level state, because the alternative is threading a path through
 * every call site that ever shells out, including the ones that only run
 * inside a test.
 */
let chosen: FfmpegChoice = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', reason: 'path' };

export function useFfmpeg(choice: FfmpegChoice): void {
  chosen = choice;
}

export function ffmpegBinary(): string {
  return chosen.ffmpeg;
}

export function ffprobeBinary(): string {
  return chosen.ffprobe;
}
