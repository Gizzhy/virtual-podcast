#!/usr/bin/env tsx
/**
 * Verify a recorded track straight out of the browser.
 *
 * The one failure that would quietly ruin a session is a capture source being
 * reconfigured mid-recording: MediaRecorder does not restart on a resolution
 * change, it writes a file whose dimensions change partway through, and most
 * tools will happily play it while the render step mangles it. The in-app
 * watcher reports drift live; this is the check against the actual bytes.
 *
 * Usage:
 *   npm run verify -- path/to/track.mkv [more.mkv ...]
 */
import { access } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  FfmpegMissingError,
  parseFrameRate,
  probe,
  probeFrames,
  type FrameSummary,
  type ProbeResult,
} from './lib/ffprobe';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const YELLOW = '\u001b[33m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

interface Verdict {
  readonly file: string;
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly notes: readonly string[];
}

function describeStreams(result: ProbeResult): {
  video: ProbeResult['streams'][number] | undefined;
  audio: ProbeResult['streams'][number] | undefined;
} {
  return {
    video: result.streams.find((stream) => stream.codec_type === 'video'),
    audio: result.streams.find((stream) => stream.codec_type === 'audio'),
  };
}

function reportFrames(summary: FrameSummary): void {
  console.log(`  frames              ${summary.totalFrames}`);
  if (summary.firstPts !== null && summary.lastPts !== null) {
    const span = summary.lastPts - summary.firstPts;
    const fps = span > 0 ? summary.totalFrames / span : 0;
    console.log(
      `  frame span          ${summary.firstPts.toFixed(3)}s → ${summary.lastPts.toFixed(3)}s ` +
        `${DIM}(${span.toFixed(2)}s, ${fps.toFixed(2)} fps measured)${RESET}`,
    );
  }
  if (summary.framesWithoutPts > 0) {
    console.log(`  frames without pts  ${summary.framesWithoutPts}`);
  }
}

async function verify(file: string): Promise<Verdict> {
  const problems: string[] = [];
  const notes: string[] = [];

  await access(file);

  const [result, frames] = await Promise.all([probe(file), probeFrames(file)]);
  const { video, audio } = describeStreams(result);

  console.log(`\n${basename(file)}`);
  console.log(`  container           ${result.format.format_name ?? 'unknown'}`);

  const duration = result.format.duration ? Number.parseFloat(result.format.duration) : null;
  if (duration !== null && Number.isFinite(duration)) {
    console.log(`  duration            ${duration.toFixed(2)}s`);
  } else {
    console.log(`  duration            ${YELLOW}absent${RESET}`);
    notes.push(
      'No container duration. Normal for a browser recording; the render step remuxes to fix it.',
    );
  }

  if (!video) {
    problems.push('No video stream found.');
  } else {
    console.log(`  video codec         ${video.codec_name ?? 'unknown'}`);
    console.log(`  declared size       ${video.width ?? '?'}×${video.height ?? '?'}`);
    const declaredFps = parseFrameRate(video.avg_frame_rate) ?? parseFrameRate(video.r_frame_rate);
    console.log(`  declared fps        ${declaredFps ? declaredFps.toFixed(2) : 'unknown'}`);
  }

  if (!audio) {
    problems.push('No audio stream found.');
  } else {
    console.log(`  audio codec         ${audio.codec_name ?? 'unknown'}`);
    console.log(
      `  audio              ${audio.sample_rate ?? '?'} Hz · ${audio.channels ?? '?'} ch`,
    );
    if (audio.sample_rate && Number.parseInt(audio.sample_rate, 10) !== 48_000) {
      notes.push(`Audio is ${audio.sample_rate} Hz, not the configured 48000 Hz.`);
    }
  }

  reportFrames(frames);

  // The check this script exists for.
  if (frames.runs.length === 0) {
    problems.push('No video frames could be read. The file is unusable.');
  } else if (frames.runs.length === 1) {
    const only = frames.runs[0];
    console.log(
      `  resolution          ${GREEN}stable${RESET} at ${only?.width}×${only?.height} for all ${only?.frames} frames`,
    );
  } else {
    console.log(`  resolution          ${RED}CHANGED ${frames.runs.length - 1} time(s)${RESET}`);
    for (const run of frames.runs) {
      console.log(
        `    ${DIM}at ${run.startSeconds.toFixed(3)}s${RESET}  ${run.width}×${run.height}  ${DIM}(${run.frames} frames)${RESET}`,
      );
    }
    problems.push(
      `Resolution changes mid-file (${frames.runs
        .map((run) => `${run.width}×${run.height}`)
        .join(' → ')}). Something reconfigured the camera while recording.`,
    );
  }

  if (frames.totalFrames > 0 && frames.firstPts !== null && frames.lastPts !== null) {
    const span = frames.lastPts - frames.firstPts;
    const measured = span > 0 ? frames.totalFrames / span : 0;
    if (measured > 0 && measured < 24) {
      notes.push(
        `Measured ${measured.toFixed(1)} fps, below the 30 fps target. The machine may have been dropping frames.`,
      );
    }
  }

  return { file, ok: problems.length === 0, problems, notes };
}

async function main(): Promise<void> {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('Usage: npm run verify -- path/to/track.mkv [more.mkv ...]');
    process.exit(2);
  }

  const verdicts: Verdict[] = [];
  for (const file of files) {
    try {
      verdicts.push(await verify(file));
    } catch (error) {
      if (error instanceof FfmpegMissingError) {
        console.error(`\n${RED}${error.message}${RESET}`);
        process.exit(2);
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`\n${basename(file)}\n  ${RED}could not be probed: ${message}${RESET}`);
      verdicts.push({ file, ok: false, problems: [message], notes: [] });
    }
  }

  console.log('\n─── summary ───');
  for (const verdict of verdicts) {
    const label = verdict.ok ? `${GREEN}PASS${RESET}` : `${RED}FAIL${RESET}`;
    console.log(`${label}  ${basename(verdict.file)}`);
    for (const problem of verdict.problems) console.log(`      ${RED}•${RESET} ${problem}`);
    for (const note of verdict.notes) console.log(`      ${YELLOW}•${RESET} ${note}`);
  }

  process.exit(verdicts.every((verdict) => verdict.ok) ? 0 : 1);
}

void main();
