#!/usr/bin/env tsx
/**
 * Phase 5: turn a recorded session into editable tracks and one finished grid.
 *
 * What comes out, in `renders/<sessionId>/` unless you say otherwise:
 *
 *   tracks/<name>.mp4   one continuous H.264 + AAC track per PERSON
 *   tracks/<name>.wav   the same person's audio, mono PCM
 *   final.mp4           everyone in a grid, 1080p
 *   report.txt          durations, offsets, nudges and anything broken
 *
 * The important word above is PERSON. A session can contain several segments
 * from the same participant — their browser crashed, they rejoined — and each
 * is its own object in R2. They are not separate tiles in the finished video.
 * Each person gets exactly one track, with their segments placed at the times
 * they were actually recorded and black and silence filling the time they were
 * away. Every output track is the same length and starts at the session's zero
 * point, so the set can be dropped onto one editor timeline with nothing to
 * align by hand.
 *
 * Alignment comes from the clock offset each browser measured against
 * /api/time, stored per segment. It is good to roughly +/-15 ms, which is
 * under half a frame at 30 fps — but it is an estimate, and `--nudge` exists
 * for the take where somebody still reads as slightly off by eye.
 *
 * Usage:
 *   npm run render -- <sessionId> [options]
 *
 * Options:
 *   --out <dir>            where to write (default renders/<sessionId>)
 *   --nudge "<name>=<ms>"  shift one person, e.g. --nudge "windows=+40ms".
 *                          Repeatable. Positive moves them later. Names are
 *                          the slugs shown in the report and the object keys.
 *   --fps <n>              output frame rate (default 30)
 *   --height <n>           output height (default 1080)
 *   --preset <name>        x264 preset (default medium). The biggest lever on
 *                          how long a render takes: "veryfast" is several
 *                          times quicker for a bigger file.
 *   --crf <n>              x264 quality, 0-51 (default 18). The grid uses
 *                          two steps lighter than this.
 *   --hw                   encode with Apple VideoToolbox instead of libx264.
 *                          Several times faster; falls back to libx264 with a
 *                          message if the hardware encoder is not usable.
 *
 * Per-person tracks keep each person's own recorded resolution -- 720p stays
 * 720p. --height and --fps shape final.mp4, which has to fit everybody into
 * one frame and so is the only output that scales.
 *   --tracks-only          skip the grid
 *   --purge                delete this session's objects from R2 afterwards
 *   --yes                  do not ask before purging
 *   --keep-downloads       keep the downloaded originals
 *   --dry-run              print the plan and stop
 *   --verbose              show ffmpeg's own output
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, writeFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { loadEnvLocal, requireEnv } from './lib/env';

loadEnvLocal();

import { FfmpegMissingError, probe } from './lib/ffprobe';
import { runFfmpeg } from './lib/ffmpeg';
import { r2Bucket, r2Client } from '../src/lib/r2';
import { loadSession } from '../src/lib/firebase/sessions-admin';
import { listSessionTracks } from '../src/lib/firebase/tracks-admin';
import { buildSessionTimeline } from '../src/lib/sessions/segments';
import {
  buildRenderPlan,
  resolveNudges,
  type ParticipantPlan,
  type RenderPlan,
} from '../src/lib/render/plan';
import {
  gridArgs,
  nativeCanvas,
  participantArgs,
  remuxArgs,
  HARDWARE_ENCODER,
  type GridTile,
  type ParticipantOutputs,
  type RenderGeometry,
} from '../src/lib/render/commands';
import { slugify } from '../src/lib/ids';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const YELLOW = '\u001b[33m';
const DIM = '\u001b[2m';
const BOLD = '\u001b[1m';
const RESET = '\u001b[0m';

interface Options {
  readonly sessionId: string;
  readonly outDir: string;
  readonly nudges: readonly string[];
  readonly fps: number;
  readonly height: number;
  readonly preset: string;
  readonly crf: number;
  readonly hardware: boolean;
  readonly tracksOnly: boolean;
  readonly purge: boolean;
  readonly assumeYes: boolean;
  readonly keepDownloads: boolean;
  readonly dryRun: boolean;
  readonly verbose: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  let sessionId: string | null = null;
  let outDir: string | null = null;
  const nudges: string[] = [];
  let fps = 30;
  let height = 1080;
  let preset = 'medium';
  let crf = 18;
  let hardware = false;
  let tracksOnly = false;
  let purge = false;
  let assumeYes = false;
  let keepDownloads = false;
  let dryRun = false;
  let verbose = false;

  const next = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    switch (arg) {
      case '--out':
        outDir = next(index, arg);
        index += 1;
        break;
      case '--nudge':
        nudges.push(next(index, arg));
        index += 1;
        break;
      case '--fps':
        fps = Number(next(index, arg));
        index += 1;
        break;
      case '--height':
        height = Number(next(index, arg));
        index += 1;
        break;
      case '--preset':
        preset = next(index, arg);
        index += 1;
        break;
      case '--crf':
        crf = Number(next(index, arg));
        index += 1;
        break;
      case '--hw':
        hardware = true;
        break;
      case '--tracks-only':
        tracksOnly = true;
        break;
      case '--purge':
        purge = true;
        break;
      case '--yes':
      case '-y':
        assumeYes = true;
        break;
      case '--keep-downloads':
        keepDownloads = true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--verbose':
        verbose = true;
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`);
        if (sessionId !== null) throw new Error(`Give one session id, got "${sessionId}" and "${arg}"`);
        sessionId = arg;
    }
  }

  if (sessionId === null) {
    throw new Error('Which session? Usage: npm run render -- <sessionId> [options]');
  }
  if (!Number.isFinite(fps) || fps <= 0) throw new Error('--fps must be a positive number');
  if (!Number.isFinite(height) || height <= 0) throw new Error('--height must be a positive number');
  if (!Number.isFinite(crf) || crf < 0 || crf > 51) throw new Error('--crf must be between 0 and 51');
  const presets = new Set([
    'ultrafast', 'superfast', 'veryfast', 'faster', 'fast',
    'medium', 'slow', 'slower', 'veryslow',
  ]);
  if (!presets.has(preset)) {
    throw new Error(`--preset must be one of: ${[...presets].join(', ')}`);
  }

  return {
    sessionId,
    outDir: outDir ?? path.join('renders', sessionId),
    nudges,
    fps: Math.round(fps),
    // 16:9, and even, because H.264 chroma subsampling needs even dimensions.
    height: Math.round(height / 2) * 2,
    preset,
    crf,
    hardware,
    tracksOnly,
    purge,
    assumeYes,
    keepDownloads,
    dryRun,
    verbose,
  };
}

/**
 * Is the VideoToolbox encoder actually usable here?
 *
 * Two checks, because being listed is not the same as working: ffmpeg is built
 * with the encoder on every mac, but it can still fail at run time — inside a
 * VM, or on a machine whose media engine is busy. A tenth of a second of real
 * encoding settles it before a multi-hour render finds out the hard way.
 */
async function hardwareEncoderUsable(): Promise<{ usable: boolean; reason: string }> {
  if (process.platform !== 'darwin') {
    return { usable: false, reason: `VideoToolbox is macOS only, and this is ${process.platform}` };
  }
  try {
    const listed = await ffmpegEncoders();
    if (!listed.includes(HARDWARE_ENCODER)) {
      return { usable: false, reason: `this ffmpeg build has no ${HARDWARE_ENCODER}` };
    }
  } catch (cause) {
    return { usable: false, reason: cause instanceof Error ? cause.message : String(cause) };
  }
  try {
    await runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=128x128:r=30',
      '-t',
      '0.2',
      '-c:v',
      HARDWARE_ENCODER,
      '-allow_sw',
      '1',
      '-f',
      'null',
      '-',
    ]);
    return { usable: true, reason: '' };
  } catch (cause) {
    return {
      usable: false,
      reason: `a trial encode failed: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)}`,
    };
  }
}

function ffmpegEncoders(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-encoders']);
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.on('error', (cause: NodeJS.ErrnoException) => {
      reject(
        cause.code === 'ENOENT'
          ? new FfmpegMissingError('ffmpeg is not on your PATH. Install it with: brew install ffmpeg')
          : cause,
      );
    });
    child.on('close', () => resolve(stdout));
  });
}

function formatMs(ms: number): string {
  const sign = ms < 0 ? '-' : '';
  const total = Math.abs(Math.round(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1_000);
  const millis = total % 1_000;
  const head = hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}` : `${minutes}`;
  return `${sign}${head}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

async function downloadObject(key: string, destination: string): Promise<number> {
  const response = await r2Client().send(
    new GetObjectCommand({ Bucket: r2Bucket(), Key: key }),
  );
  if (!response.Body) throw new Error(`R2 returned no body for ${key}`);
  await pipeline(response.Body as Readable, createWriteStream(destination));
  const info = await stat(destination);
  return info.size;
}

async function remux(source: string, destination: string, verbose: boolean): Promise<void> {
  await runFfmpeg(remuxArgs(source, destination), {
    label: `remuxing ${path.basename(source)}`,
    verbose,
  });
}

interface ProbedFile {
  readonly durationMs: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Measure a downloaded file.
 *
 * Dimensions come from the file rather than the track document because the
 * document records what capture asked for, and a camera that dropped
 * resolution mid-session will have delivered something else.
 */
async function probeFile(file: string): Promise<ProbedFile | null> {
  const result = await probe(file);
  const duration = Number(result.format.duration);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const video = result.streams.find((stream) => stream.codec_type === 'video');
  return {
    durationMs: Math.round(duration * 1_000),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
  };
}

async function renderParticipant(
  participant: ParticipantPlan,
  files: ReadonlyMap<string, string>,
  outDir: string,
  geometry: RenderGeometry,
  verbose: boolean,
): Promise<ParticipantOutputs> {
  const outputs: ParticipantOutputs = {
    mp4: path.join(outDir, 'tracks', `${participant.slug}.mp4`),
    wav: path.join(outDir, 'tracks', `${participant.slug}.wav`),
  };
  await runFfmpeg(participantArgs(participant, files, outputs, geometry), {
    label: `rendering ${participant.slug}`,
    verbose,
  });
  return outputs;
}

/** Stack the finished per-person tracks into one grid. */
async function renderGrid(
  tiles: readonly GridTile[],
  outDir: string,
  geometry: RenderGeometry,
  durationMs: number,
  verbose: boolean,
): Promise<string> {
  const final = path.join(outDir, 'final.mp4');
  await runFfmpeg(gridArgs(tiles, durationMs, final, geometry), {
    label: 'rendering the grid',
    verbose,
  });
  return final;
}

function buildReport(
  plan: RenderPlan,
  originServer: number,
  rendered: readonly string[],
  sizes: ReadonlyMap<string, number>,
  canvases: ReadonlyMap<string, { width: number; height: number }> = new Map(),
): string {
  const lines: string[] = [];
  lines.push(`Session ${plan.sessionId}`);
  lines.push(`Zero point (server time): ${new Date(originServer).toISOString()}`);
  lines.push(`Length: ${formatMs(plan.durationMs)}`);
  lines.push(`Participants: ${plan.participants.length}`);
  lines.push('');

  for (const participant of plan.participants) {
    lines.push(`${participant.displayName}  [${participant.slug}]`);
    const segments = participant.pieces.filter((piece) => piece.kind === 'segment');
    const canvas = canvases.get(participant.slug);
    lines.push(
      `  recorded ${formatMs(participant.recordedMs)} · black ${formatMs(participant.blackMs)} · ` +
        `${segments.length} segment(s)` +
        (canvas ? ` · track rendered at ${canvas.width}x${canvas.height}` : ''),
    );
    lines.push(
      `  clock uncertainty +/-${participant.uncertaintyMs}ms` +
        (participant.nudgeMs !== 0
          ? ` · manual nudge ${participant.nudgeMs > 0 ? '+' : ''}${participant.nudgeMs}ms`
          : ''),
    );
    let cursor = 0;
    for (const piece of participant.pieces) {
      if (piece.kind === 'gap') {
        lines.push(`    ${formatMs(cursor)}  black and silence for ${formatMs(piece.durationMs)}`);
      } else {
        const size = sizes.get(piece.trackId);
        lines.push(
          `    ${formatMs(cursor)}  segment ${piece.segmentIndex} for ${formatMs(piece.durationMs)}` +
            (piece.trimStartMs > 0 ? ` (head trimmed by ${Math.round(piece.trimStartMs)}ms)` : '') +
            (size !== undefined ? ` · ${formatBytes(size)}` : ''),
        );
      }
      cursor += piece.durationMs;
    }
    for (const dropped of participant.dropped) {
      lines.push(`    DROPPED segment ${dropped.segmentIndex}: ${dropped.reason}`);
    }
    lines.push('');
  }

  if (plan.skipped.length > 0) {
    lines.push('Broken or unusable segments, left out:');
    for (const skipped of plan.skipped) {
      lines.push(`  ${skipped.trackId} (segment ${skipped.segmentIndex}): ${skipped.reason}`);
    }
    lines.push('');
  }

  lines.push('Written:');
  for (const file of rendered) lines.push(`  ${file}`);
  lines.push('');
  lines.push(
    'If one person reads as slightly early or late by eye, re-run with ' +
      '--nudge "<name>=+40ms" using the name in brackets above. Positive moves them later.',
  );
  return lines.join('\n');
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes';
  } finally {
    rl.close();
  }
}

async function purgeSession(sessionId: string, assumeYes: boolean): Promise<void> {
  const client = r2Client();
  const Bucket = r2Bucket();
  const prefix = `sessions/${sessionId}/`;
  const keys: string[] = [];
  let token: string | undefined;

  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const object of page.Contents ?? []) {
      if (object.Key) keys.push(object.Key);
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);

  if (keys.length === 0) {
    console.log(`${DIM}Nothing under ${prefix} to purge.${RESET}`);
    return;
  }

  console.log(`\n${YELLOW}--purge will delete ${keys.length} object(s) from R2:${RESET}`);
  for (const key of keys) console.log(`  ${key}`);
  console.log(
    `${YELLOW}The rendered files stay on disk. The originals do not — this cannot be undone.${RESET}`,
  );

  if (!assumeYes && !(await confirm('Delete them?'))) {
    console.log(`${DIM}Left the originals in R2.${RESET}`);
    return;
  }

  for (let index = 0; index < keys.length; index += 1000) {
    const batch = keys.slice(index, index + 1000);
    await client.send(
      new DeleteObjectsCommand({
        Bucket,
        Delete: { Objects: batch.map((Key) => ({ Key })) },
      }),
    );
  }
  console.log(`${GREEN}Purged ${keys.length} object(s) from R2.${RESET}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  requireEnv([
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET',
    'FIREBASE_PROJECT_ID',
    'FIREBASE_CLIENT_EMAIL',
    'FIREBASE_PRIVATE_KEY',
  ]);

  // Settle the encoder before anything is downloaded: finding out that
  // VideoToolbox is unusable should cost a fifth of a second, not a render.
  let hardware = false;
  if (options.hardware) {
    const probed = await hardwareEncoderUsable();
    hardware = probed.usable;
    if (hardware) {
      console.log(`${GREEN}--hw${RESET} encoding with ${HARDWARE_ENCODER}`);
    } else {
      console.log(
        `${YELLOW}--hw requested but unavailable: ${probed.reason}.${RESET}\n` +
          `${DIM}Falling back to libx264 at preset ${options.preset}. ` +
          `The render will still finish, it will just take longer.${RESET}`,
      );
    }
  }

  const geometry: RenderGeometry = {
    width: Math.round((options.height * 16) / 9 / 2) * 2,
    height: options.height,
    fps: options.fps,
    sampleRate: 48_000,
    preset: options.preset,
    crf: options.crf,
    hardware,
  };

  console.log(`${BOLD}Session ${options.sessionId}${RESET}`);

  const session = await loadSession(options.sessionId);
  const tracks = await listSessionTracks(options.sessionId);
  if (tracks.length === 0) throw new Error('That session has no track documents.');

  const timeline = buildSessionTimeline(session, tracks);
  console.log(
    `${DIM}${timeline.participants.length} participant(s), ${tracks.length} segment(s), ` +
      `${formatMs(timeline.durationMs)} long${RESET}`,
  );

  const nudges = resolveNudges(
    options.nudges,
    timeline.participants.map((participant) => ({
      slug: slugify(participant.displayName),
      displayName: participant.displayName,
    })),
  );
  for (const [slug, offsetMs] of nudges) {
    console.log(`${YELLOW}nudge${RESET} ${slug} by ${offsetMs > 0 ? '+' : ''}${offsetMs}ms`);
  }

  if (options.dryRun) {
    // No downloads, so segment lengths come from the recorded timestamps
    // rather than the files. Good enough to check placement and names.
    const plan = buildRenderPlan(timeline, new Map(), { nudges });
    console.log(`\n${buildReport(plan, timeline.originServer, ['(dry run: nothing written)'], new Map())}`);

    // A segment that was interrupted never recorded its own end, so its length
    // is unknown until the file is measured. A dry run measures nothing, so it
    // reports such a segment as dropped — which is an artefact of the dry run,
    // not a verdict on the recording. Say so, rather than let it read as a
    // broken take.
    const unmeasured = tracks.filter(
      (candidate) =>
        candidate.state === 'complete' &&
        candidate.bytesUploaded > 0 &&
        candidate.durationMs === null,
    );
    if (unmeasured.length > 0) {
      console.log(
        `\n${YELLOW}${unmeasured.length} segment(s) have no recorded length${RESET} ` +
          `${DIM}(${unmeasured.map((candidate) => candidate.id).join(', ')})${RESET}\n` +
          'Their recording was interrupted before it could stamp an end time, so a dry run\n' +
          'cannot place them and lists them as dropped. A real run downloads and measures\n' +
          'each file, and will place them from what is actually in the file.',
      );
    }
    return;
  }

  const downloadDir = path.join(options.outDir, 'downloads');
  await mkdir(path.join(options.outDir, 'tracks'), { recursive: true });
  await mkdir(downloadDir, { recursive: true });

  // Download and remux every usable segment, then measure what actually
  // arrived rather than trusting the recorded duration.
  const files = new Map<string, string>();
  const sizes = new Map<string, number>();
  const durations = new Map<string, number>();
  const measured = new Map<string, ProbedFile>();
  const usable = tracks.filter(
    (track) => track.state === 'complete' && track.bytesUploaded > 0 && track.r2Key.length > 0,
  );

  for (const track of usable) {
    const label = `${slugify(track.displayName)}-${track.segmentIndex}`;
    const raw = path.join(downloadDir, `${label}.${track.extension}`);
    process.stdout.write(`${DIM}downloading ${track.r2Key}${RESET}\n`);
    const size = await downloadObject(track.r2Key, raw);
    sizes.set(track.id, size);

    const remuxed = path.join(downloadDir, `${label}.remux.mkv`);
    await remux(raw, remuxed, options.verbose);
    const probed = await probeFile(remuxed);
    if (probed === null) {
      console.log(`${RED}  ${label}: ffprobe found no duration; skipping this segment${RESET}`);
      continue;
    }
    files.set(track.id, remuxed);
    durations.set(track.id, probed.durationMs);
    measured.set(track.id, probed);
    console.log(
      `${DIM}  ${label}: ${formatBytes(size)}, ${formatMs(probed.durationMs)}, ` +
        `${probed.width}x${probed.height}${RESET}`,
    );
  }

  const plan = buildRenderPlan(timeline, durations, { nudges });

  // Somebody with no usable segment at all gets no tile: a named black
  // rectangle for the whole session helps nobody.
  const renderable = plan.participants.filter((participant) => participant.recordedMs > 0);
  if (renderable.length === 0) throw new Error('No usable segments in this session.');

  const written: string[] = [];
  const rendered: GridTile[] = [];
  const canvases = new Map<string, { width: number; height: number }>();
  for (const participant of renderable) {
    // Their own recorded resolution, not the output height: 720p stays 720p.
    // These are the files that get edited, and upscaling invents detail while
    // tripling the size. Only the grid scales, because it has to fit everybody
    // into one frame.
    const canvas = nativeCanvas(
      participant.pieces
        .filter((piece) => piece.kind === 'segment')
        .map((piece) => measured.get(piece.trackId))
        .filter((probed): probed is ProbedFile => probed !== undefined),
      geometry,
    );
    canvases.set(participant.slug, canvas);
    console.log(
      `${BOLD}rendering ${participant.slug}${RESET} ` +
        `${DIM}(${participant.pieces.length} piece(s), ${canvas.width}x${canvas.height})${RESET}`,
    );
    const output = await renderParticipant(
      participant,
      files,
      options.outDir,
      { ...geometry, width: canvas.width, height: canvas.height },
      options.verbose,
    );
    rendered.push({ slug: participant.slug, mp4: output.mp4 });
    written.push(output.mp4, output.wav);
  }

  if (!options.tracksOnly) {
    console.log(`${BOLD}rendering the grid${RESET} ${DIM}(${rendered.length} tile(s))${RESET}`);
    written.push(await renderGrid(rendered, options.outDir, geometry, plan.durationMs, options.verbose));
  }

  const reportPath = path.join(options.outDir, 'report.txt');
  const report = buildReport(plan, timeline.originServer, written, sizes, canvases);
  await writeFile(reportPath, `${report}\n`, 'utf8');
  console.log(`\n${report}`);
  console.log(`\n${GREEN}Done.${RESET} Report written to ${reportPath}`);

  if (!options.keepDownloads) {
    await rm(downloadDir, { recursive: true, force: true });
  } else {
    console.log(`${DIM}Originals kept in ${downloadDir}${RESET}`);
  }

  if (options.purge) await purgeSession(options.sessionId, options.assumeYes);
}

main().catch((cause: unknown) => {
  if (cause instanceof FfmpegMissingError) {
    console.error(`${RED}${cause.message}${RESET}`);
    process.exit(1);
  }
  console.error(`${RED}${cause instanceof Error ? cause.message : String(cause)}${RESET}`);
  process.exit(1);
});
