import { spawn } from 'node:child_process';
import { FfmpegMissingError } from './ffprobe';
import { ffmpegBinary } from './ffmpeg-path';

export interface FfmpegOptions {
  /** Printed before the run, so a long render says what it is doing. */
  readonly label?: string;
  /** Show ffmpeg's own progress on stderr. */
  readonly verbose?: boolean;
}

/**
 * Run ffmpeg to completion.
 *
 * stderr is kept rather than discarded even in quiet mode: ffmpeg says why it
 * failed there and nowhere else, and a render that dies after twenty minutes
 * with no explanation is worse than no render at all.
 */
export function runFfmpeg(args: readonly string[], options: FfmpegOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBinary(), ['-hide_banner', '-nostdin', ...args], {
      stdio: ['ignore', 'ignore', options.verbose ? 'inherit' : 'pipe'],
    });

    let stderr = '';
    if (!options.verbose && child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        // Keep only the tail: a filter_complex error arrives after megabytes of
        // routine progress output.
        if (stderr.length > 64_000) stderr = stderr.slice(-32_000);
      });
    }

    child.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') {
        reject(new FfmpegMissingError('ffmpeg is not on your PATH. Install it with: brew install ffmpeg'));
        return;
      }
      reject(cause);
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const detail = stderr.trim().split('\n').slice(-20).join('\n');
      reject(
        new Error(
          `ffmpeg exited with ${code}${options.label ? ` while ${options.label}` : ''}` +
            (detail ? `:\n${detail}` : ''),
        ),
      );
    });
  });
}


/**
 * Run ffmpeg and hand back stderr.
 *
 * Some filters report their results there and nowhere else — loudnorm prints
 * its measurements to stderr as JSON, and that measurement is the entire point
 * of the first pass.
 */
export function runFfmpegCapture(
  args: readonly string[],
  options: FfmpegOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBinary(), ['-hide_banner', '-nostdin', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    child.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') {
        reject(new FfmpegMissingError('ffmpeg is not on your PATH. Install it with: brew install ffmpeg'));
        return;
      }
      reject(cause);
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve(stderr);
        return;
      }
      const detail = stderr.trim().split('\n').slice(-20).join('\n');
      reject(
        new Error(
          `ffmpeg exited with ${code}${options.label ? ` while ${options.label}` : ''}` +
            (detail ? `:\n${detail}` : ''),
        ),
      );
    });
  });
}
