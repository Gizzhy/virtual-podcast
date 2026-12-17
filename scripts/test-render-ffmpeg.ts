#!/usr/bin/env tsx
/**
 * End-to-end render test, with real ffmpeg and real files.
 *
 * test-render.ts checks the arithmetic. This checks that the arithmetic
 * survives contact with ffmpeg: that the filter graphs are valid, that the
 * outputs come out at the right size, frame rate and channel count, and — the
 * part that matters most — that the audio is actually where the plan says it
 * is. It does that by measuring the loudness of the finished track inside each
 * planned piece: a stretch that should be a crash gap must be silent, and a
 * stretch that should hold a recording must not be.
 *
 * That is the assertion worth having. A filter graph that runs without error
 * and places somebody two seconds out produces a file that plays perfectly and
 * is useless, and nothing short of measuring the output catches it.
 *
 * Synthetic sources, so it needs no recorded session and no network.
 *
 * Usage:  npm run test:render:ffmpeg
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSessionTimeline } from '../src/lib/sessions/segments';
import { buildRenderPlan, type ParticipantPlan } from '../src/lib/render/plan';
import {
  gridArgs,
  nativeCanvas,
  participantArgs,
  remuxArgs,
  videoEncoderArgs,
  HARDWARE_ENCODER,
  type GridTile,
  type ParticipantOutputs,
  type RenderGeometry,
} from '../src/lib/render/commands';
import { probe } from './lib/ffprobe';
import { runFfmpeg } from './lib/ffmpeg';
import type { RecordingTrack, Session } from '../src/types';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`${GREEN}PASS${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  } else {
    failed += 1;
    console.log(`${RED}FAIL${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  }
}

const ORIGIN = 1_700_000_000_000;

const GEOMETRY: RenderGeometry = { width: 1920, height: 1080, fps: 30, sampleRate: 48_000 };

function track(partial: Partial<RecordingTrack> & { id: string }): RecordingTrack {
  return {
    sessionId: 'session-1',
    roomId: 'room-1',
    hostUid: 'host',
    participantUid: 'uid-a',
    displayName: 'Alex',
    segmentIndex: 0,
    mimeType: 'video/x-matroska;codecs=avc1,opus',
    codecs: 'avc1,opus',
    extension: 'mkv',
    width: 1280,
    height: 720,
    frameRate: 30,
    audioSampleRate: 48_000,
    audioChannelCount: 1,
    r2Key: `sessions/session-1/${partial.id}.mkv`,
    uploadId: null,
    partsUploaded: 1,
    bytesUploaded: 10_000,
    sessionStartedAtServer: ORIGIN,
    startedAtServer: ORIGIN,
    firstFrameAtServer: null,
    endedAtServer: null,
    durationMs: null,
    clockOffsetMs: 0,
    clockUncertaintyMs: 10,
    measuredFrameRate: 30,
    minFrameRate: 29,
    resolutionDrifts: 0,
    state: 'complete',
    error: null,
    ...partial,
  };
}

/** Run ffmpeg and hand back stderr, which is where its measurements land. */
function ffmpegStderr(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', () => resolve(stderr));
  });
}

/**
 * Mean volume of one stretch of a file, in dBFS.
 *
 * Returns -Infinity for digital silence, which is exactly what a gap should
 * measure and what a misplaced segment will not.
 */
async function meanVolumeDb(file: string, startMs: number, durationMs: number): Promise<number> {
  const stderr = await ffmpegStderr([
    '-ss',
    (startMs / 1_000).toFixed(3),
    '-t',
    (durationMs / 1_000).toFixed(3),
    '-i',
    file,
    '-af',
    'volumedetect',
    '-f',
    'null',
    '-',
  ]);
  if (/mean_volume:\s*-inf/.test(stderr)) return Number.NEGATIVE_INFINITY;
  const match = /mean_volume:\s*(-?\d+(?:\.\d+)?) dB/.exec(stderr);
  if (!match?.[1]) throw new Error(`volumedetect said nothing useful:\n${stderr.slice(-800)}`);
  return Number(match[1]);
}

/** A synthetic "recording": colour bars and a tone, in the container we capture to. */
async function makeSource(
  file: string,
  durationSeconds: number,
  width: number,
  height: number,
  frequency: number,
): Promise<void> {
  await runFfmpeg([
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${width}x${height}:rate=30`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=${frequency}:sample_rate=48000`,
    '-t',
    String(durationSeconds),
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'libopus',
    '-y',
    file,
  ]);
}

async function probeFile(file: string): Promise<{ durationMs: number; width: number; height: number }> {
  const result = await probe(file);
  const video = result.streams.find((stream) => stream.codec_type === 'video');
  return {
    durationMs: Math.round(Number(result.format.duration) * 1_000),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
  };
}

function pieceRegions(
  participant: ParticipantPlan,
): { kind: 'gap' | 'segment'; startMs: number; durationMs: number }[] {
  const regions: { kind: 'gap' | 'segment'; startMs: number; durationMs: number }[] = [];
  let cursor = 0;
  for (const piece of participant.pieces) {
    regions.push({ kind: piece.kind, startMs: cursor, durationMs: piece.durationMs });
    cursor += piece.durationMs;
  }
  return regions;
}

async function main(): Promise<void> {
  const workDir = await mkdtemp(path.join(tmpdir(), 'studio-render-'));
  const outDir = path.join(workDir, 'out');
  await mkdir(path.join(outDir, 'tracks'), { recursive: true });

  try {
    // ── Build three synthetic segments ────────────────────────────────────
    // Alex records 4 s, crashes, comes back 6 s in and records 3 s more.
    // Sam joins a second late and records straight through, from a 4:3 camera
    // so the letterboxing path is exercised too.
    const sources = {
      alex0: path.join(workDir, 'alex-0.mkv'),
      alex1: path.join(workDir, 'alex-1.mkv'),
      sam0: path.join(workDir, 'sam-0.mkv'),
    };
    await makeSource(sources.alex0, 4, 1280, 720, 440);
    await makeSource(sources.alex1, 3, 1280, 720, 440);
    await makeSource(sources.sam0, 8, 640, 480, 880);
    console.log(`${DIM}built three synthetic segments${RESET}`);

    // ── Remux, exactly as the render script does ──────────────────────────
    const files = new Map<string, string>();
    const durations = new Map<string, number>();
    const measured = new Map<string, { durationMs: number; width: number; height: number }>();
    for (const [id, source] of [
      ['t-alex-0', sources.alex0],
      ['t-alex-1', sources.alex1],
      ['t-sam-0', sources.sam0],
    ] as const) {
      const remuxed = path.join(workDir, `${id}.remux.mkv`);
      await runFfmpeg(remuxArgs(source, remuxed));
      files.set(id, remuxed);
      const probed = await probeFile(remuxed);
      files.set(id, remuxed);
      durations.set(id, probed.durationMs);
      measured.set(id, probed);
    }
    check('remux: every segment survived and has a duration', durations.size === 3,
      [...durations.values()].map((ms) => `${ms}ms`).join(', '));

    // ── Plan ──────────────────────────────────────────────────────────────
    const session: Pick<Session, 'id' | 'startedAtServer' | 'stoppedAtServer'> = {
      id: 'session-1',
      startedAtServer: ORIGIN,
      stoppedAtServer: ORIGIN + 9_000,
    };
    const timeline = buildSessionTimeline(session, [
      track({ id: 't-alex-0', participantUid: 'uid-a', displayName: 'Alex' }),
      track({
        id: 't-alex-1',
        participantUid: 'uid-a',
        displayName: 'Alex',
        segmentIndex: 1,
        startedAtServer: ORIGIN + 6_000,
      }),
      track({
        id: 't-sam-0',
        participantUid: 'uid-b',
        displayName: 'Sam',
        startedAtServer: ORIGIN + 1_000,
        width: 640,
        height: 480,
      }),
    ]);
    const plan = buildRenderPlan(timeline, durations);

    const alex = plan.participants.find((p) => p.slug === 'alex');
    const sam = plan.participants.find((p) => p.slug === 'sam');
    if (!alex || !sam) throw new Error('The plan lost a participant');

    check('plan: Alex is one track made of three pieces', alex.pieces.length === 3,
      alex.pieces.map((p) => p.kind).join(' '));
    check('plan: Sam is padded at the head', sam.pieces[0]?.kind === 'gap');

    // ── Render ────────────────────────────────────────────────────────────
    const outputs = new Map<string, ParticipantOutputs>();
    const canvases = new Map<string, { width: number; height: number }>();
    const tiles: GridTile[] = [];
    for (const participant of [alex, sam]) {
      const result: ParticipantOutputs = {
        mp4: path.join(outDir, 'tracks', `${participant.slug}.mp4`),
        wav: path.join(outDir, 'tracks', `${participant.slug}.wav`),
      };
      // Each person's own recorded resolution, not the grid's.
      const canvas = nativeCanvas(
        participant.pieces
          .filter((piece) => piece.kind === 'segment')
          .map((piece) => measured.get(piece.trackId))
          .filter((probed): probed is { durationMs: number; width: number; height: number } =>
            probed !== undefined,
          ),
        GEOMETRY,
      );
      canvases.set(participant.slug, canvas);
      await runFfmpeg(
        participantArgs(participant, files, result, {
          ...GEOMETRY,
          width: canvas.width,
          height: canvas.height,
        }),
        { label: `rendering ${participant.slug}` },
      );
      outputs.set(participant.slug, result);
      tiles.push({ slug: participant.slug, mp4: result.mp4 });
      console.log(`${DIM}rendered ${participant.slug} at ${canvas.width}x${canvas.height}${RESET}`);
    }

    // ── The outputs themselves ────────────────────────────────────────────
    for (const participant of [alex, sam]) {
      const result = outputs.get(participant.slug);
      if (!result) throw new Error('missing output');
      const probed = await probe(result.mp4);
      const video = probed.streams.find((stream) => stream.codec_type === 'video');
      const audio = probed.streams.find((stream) => stream.codec_type === 'audio');
      const durationMs = Math.round(Number(probed.format.duration) * 1_000);

      const canvas = canvases.get(participant.slug);
      check(
        `${participant.slug}: keeps its native recorded resolution`,
        video?.width === canvas?.width && video?.height === canvas?.height,
        `${video?.width}x${video?.height}, recorded at ${canvas?.width}x${canvas?.height}`,
      );
      check(`${participant.slug}: H.264`, video?.codec_name === 'h264', video?.codec_name ?? '');
      check(`${participant.slug}: 30 fps constant`, video?.avg_frame_rate === '30/1', video?.avg_frame_rate ?? '');
      check(`${participant.slug}: AAC mono`, audio?.codec_name === 'aac' && audio?.channels === 1,
        `${audio?.codec_name} ${audio?.channels}ch`);
      // Within one frame of the plan.
      check(
        `${participant.slug}: length matches the plan`,
        Math.abs(durationMs - plan.durationMs) <= 40,
        `${durationMs}ms vs planned ${plan.durationMs}ms`,
      );

      const wav = await probe(result.wav);
      const wavAudio = wav.streams.find((stream) => stream.codec_type === 'audio');
      check(
        `${participant.slug}: wav is mono 48 kHz PCM`,
        wavAudio?.codec_name === 'pcm_s16le' && wavAudio?.channels === 1 && wavAudio?.sample_rate === '48000',
        `${wavAudio?.codec_name} ${wavAudio?.channels}ch ${wavAudio?.sample_rate}Hz`,
      );
      const wavSize = (await stat(result.wav)).size;
      check(`${participant.slug}: wav is not empty`, wavSize > 100_000, `${wavSize} bytes`);
    }

    // ── The assertion that matters: is the audio where the plan says? ─────
    for (const participant of [alex, sam]) {
      const result = outputs.get(participant.slug);
      if (!result) throw new Error('missing output');
      for (const region of pieceRegions(participant)) {
        // Measure just inside the region, so a one-frame boundary error does
        // not decide the result either way.
        const margin = Math.min(200, region.durationMs / 4);
        const startMs = region.startMs + margin;
        const durationMs = region.durationMs - margin * 2;
        if (durationMs <= 100) continue;
        const db = await meanVolumeDb(result.wav, startMs, durationMs);
        const label = `${participant.slug}: ${region.kind} at ${Math.round(region.startMs)}ms`;
        if (region.kind === 'gap') {
          check(`${label} is silent`, db < -80, `${db} dBFS`);
        } else {
          check(`${label} carries the recording`, db > -30, `${db} dBFS`);
        }
      }
    }

    // ── The grid ──────────────────────────────────────────────────────────
    const final = path.join(outDir, 'final.mp4');
    await runFfmpeg(gridArgs(tiles, plan.durationMs, final, GEOMETRY), { label: 'grid' });
    const probedFinal = await probe(final);
    const finalVideo = probedFinal.streams.find((stream) => stream.codec_type === 'video');
    const finalDurationMs = Math.round(Number(probedFinal.format.duration) * 1_000);
    check(
      'grid: 1920x1080',
      finalVideo?.width === 1920 && finalVideo?.height === 1080,
      `${finalVideo?.width}x${finalVideo?.height}`,
    );
    check('grid: 30 fps', finalVideo?.avg_frame_rate === '30/1', finalVideo?.avg_frame_rate ?? '');
    check(
      'grid: length matches the plan',
      Math.abs(finalDurationMs - plan.durationMs) <= 60,
      `${finalDurationMs}ms vs planned ${plan.durationMs}ms`,
    );
    // Both people are in the mix: at 4.5 s Alex is in his crash gap and Sam is
    // still talking, so the grid audio must be loud even though one tile is
    // silent.
    const mixDuringGap = await meanVolumeDb(final, 4_600, 800);
    check('grid: the mix keeps the person who was still recording', mixDuringGap > -30,
      `${mixDuringGap} dBFS`);
    // The point of rendering tracks natively: only the grid is 1080p.
    const samCanvas = canvases.get('sam');
    check(
      'grid: scales to 1080p even though the tracks did not',
      finalVideo?.height === 1080 && samCanvas?.height !== 1080,
      `grid ${finalVideo?.height}p, sam's track ${samCanvas?.height}p`,
    );

    // ── Hardware encoding ─────────────────────────────────────────────────
    const hwProbe = await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=black:s=128x128:r=30', '-t', '0.2',
      '-c:v', HARDWARE_ENCODER, '-allow_sw', '1', '-f', 'null', '-',
    ]).then(() => true).catch(() => false);

    if (!hwProbe) {
      console.log(`${DIM}skipping --hw checks: ${HARDWARE_ENCODER} is not usable here${RESET}`);
    } else {
      const canvas = canvases.get('alex');
      if (!canvas) throw new Error('no canvas for alex');
      const hwGeometry: RenderGeometry = {
        ...GEOMETRY,
        width: canvas.width,
        height: canvas.height,
        hardware: true,
      };
      const hwOut: ParticipantOutputs = {
        mp4: path.join(outDir, 'tracks', 'alex-hw.mp4'),
        wav: path.join(outDir, 'tracks', 'alex-hw.wav'),
      };
      const started = Date.now();
      await runFfmpeg(participantArgs(alex, files, hwOut, hwGeometry), { label: 'alex (hw)' });
      const hwMs = Date.now() - started;

      const hwProbed = await probe(hwOut.mp4);
      const hwVideo = hwProbed.streams.find((stream) => stream.codec_type === 'video');
      check('hw: produces H.264', hwVideo?.codec_name === 'h264', hwVideo?.codec_name ?? '');
      check(
        'hw: same resolution as the software render',
        hwVideo?.width === canvas.width && hwVideo?.height === canvas.height,
        `${hwVideo?.width}x${hwVideo?.height}`,
      );
      check(
        'hw: same length as the software render',
        Math.abs(Math.round(Number(hwProbed.format.duration) * 1_000) - plan.durationMs) <= 60,
      );
      // Alignment must survive the encoder swap: the gap is still a gap.
      for (const region of pieceRegions(alex)) {
        const margin = Math.min(200, region.durationMs / 4);
        const durationMs = region.durationMs - margin * 2;
        if (durationMs <= 100) continue;
        const db = await meanVolumeDb(hwOut.wav, region.startMs + margin, durationMs);
        check(
          `hw: ${region.kind} at ${Math.round(region.startMs)}ms is placed the same`,
          region.kind === 'gap' ? db < -80 : db > -30,
          `${db} dBFS`,
        );
      }
      console.log(`${DIM}hardware encode of alex took ${hwMs}ms${RESET}`);

      check(
        'hw: the argument list carries no x264-only options',
        !videoEncoderArgs(hwGeometry, 18).includes('-crf'),
      );
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
  if (failed > 0) process.exit(1);
}

main().catch((cause: unknown) => {
  console.error(`${RED}${cause instanceof Error ? cause.message : String(cause)}${RESET}`);
  process.exit(1);
});
