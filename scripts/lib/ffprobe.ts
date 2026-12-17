import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ffprobeBinary } from './ffmpeg-path';

export interface ProbeStream {
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly width?: number;
  readonly height?: number;
  readonly avg_frame_rate?: string;
  readonly r_frame_rate?: string;
  readonly sample_rate?: string;
  readonly channels?: number;
  readonly nb_frames?: string;
  readonly duration?: string;
}

export interface ProbeFormat {
  readonly format_name?: string;
  readonly duration?: string;
  readonly size?: string;
  readonly bit_rate?: string;
  readonly tags?: Record<string, string>;
}

export interface ProbeResult {
  readonly streams: readonly ProbeStream[];
  readonly format: ProbeFormat;
}

export class FfmpegMissingError extends Error {}

function run(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args]);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') {
        reject(new FfmpegMissingError(`${command} is not on your PATH. Install it with: brew install ffmpeg`));
        return;
      }
      reject(cause);
    });
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited with ${code}: ${stderr.trim()}`));
    });
  });
}

export async function probe(file: string): Promise<ProbeResult> {
  const output = await run(ffprobeBinary(), [
    '-v',
    'error',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    file,
  ]);
  const parsed = JSON.parse(output) as Partial<ProbeResult>;
  return { streams: parsed.streams ?? [], format: parsed.format ?? {} };
}

export interface ResolutionRun {
  readonly width: number;
  readonly height: number;
  /** Presentation time of the first frame at this size, in seconds. */
  readonly startSeconds: number;
  readonly frames: number;
}

export interface FrameSummary {
  readonly totalFrames: number;
  /** Consecutive stretches of one resolution, in presentation order. */
  readonly runs: readonly ResolutionRun[];
  readonly firstPts: number | null;
  readonly lastPts: number | null;
  readonly framesWithoutPts: number;
}

/**
 * Fold ffprobe frame lines into resolution runs.
 *
 * Lines are parsed by field name (`pts_time=…|width=…|height=…`), never by
 * column position: ffprobe emits `-show_entries` fields in its own internal
 * order rather than the order you asked for, so positional parsing silently
 * reads the timestamp as a width and reports every file as broken.
 *
 * Separated from the ffprobe call so it can be tested directly, since this is
 * the logic that decides whether a track is trustworthy.
 */
export function summarizeFrames(lines: Iterable<string>): FrameSummary {
  const runs: ResolutionRun[] = [];
  let totalFrames = 0;
  let firstPts: number | null = null;
  let lastPts: number | null = null;
  let framesWithoutPts = 0;

  for (const raw of lines) {
    const line = raw.trim();
    if (line.length === 0) continue;

    const fields = new Map<string, string>();
    for (const pair of line.split('|')) {
      if (pair.length === 0) continue;
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      fields.set(pair.slice(0, separator), pair.slice(separator + 1));
    }

    const width = Number.parseInt(fields.get('width') ?? '', 10);
    const height = Number.parseInt(fields.get('height') ?? '', 10);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      continue;
    }

    const ptsRaw = fields.get('pts_time');
    const pts =
      ptsRaw !== undefined && ptsRaw !== 'N/A' ? Number.parseFloat(ptsRaw) : Number.NaN;
    const hasPts = Number.isFinite(pts);
    if (!hasPts) framesWithoutPts += 1;
    else {
      if (firstPts === null) firstPts = pts;
      lastPts = pts;
    }

    totalFrames += 1;
    const current = runs[runs.length - 1];
    if (current && current.width === width && current.height === height) {
      runs[runs.length - 1] = { ...current, frames: current.frames + 1 };
    } else {
      runs.push({
        width,
        height,
        startSeconds: hasPts ? pts : (lastPts ?? 0),
        frames: 1,
      });
    }
  }

  return { totalFrames, runs, firstPts, lastPts, framesWithoutPts };
}

/** Stream every video frame's size and timestamp through summarizeFrames. */
export async function probeFrames(file: string): Promise<FrameSummary> {
  const child = spawn(ffprobeBinary(), [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'frame=width,height,pts_time',
    '-of',
    'compact=p=0',
    file,
  ]);

  const runs: string[] = [];
  const reader = createInterface({ input: child.stdout });
  reader.on('line', (line) => runs.push(line));

  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  await new Promise<void>((resolve, reject) => {
    child.on('error', (cause: NodeJS.ErrnoException) => {
      if (cause.code === 'ENOENT') {
        reject(new FfmpegMissingError('ffprobe is not on your PATH. Install it with: brew install ffmpeg'));
        return;
      }
      reject(cause);
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffprobe exited with ${code}: ${stderr.trim()}`));
    });
  });

  return summarizeFrames(runs);
}

export function parseFrameRate(value: string | undefined): number | null {
  if (!value) return null;
  const [numerator, denominator] = value.split('/');
  const n = Number.parseFloat(numerator ?? '');
  const d = Number.parseFloat(denominator ?? '1');
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return null;
  return n / d;
}
