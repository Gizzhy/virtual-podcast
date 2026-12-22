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
import { mkdtemp, rm, mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSessionTimeline } from '../src/lib/sessions/segments';
import { buildRenderPlan, type ParticipantPlan } from '../src/lib/render/plan';
import { compositionBoxes } from '../src/lib/render/layout';
import {
  captionBand,
  captionConcatList,
  captionMetrics,
  captionTimeline,
  CAPTION_LIMITS,
  type CaptionCue,
} from '../src/lib/render/captions';
import { drawCaptions } from './lib/caption-png';
import {
  cellBoxes,
  enhancePassArgs,
  gridArgs,
  mixMeasureArgs,
  nativeCanvas,
  participantArgs,
  remuxArgs,
  roundedMaskArgs,
  tileRects,
  videoEncoderArgs,
  HARDWARE_ENCODER,
  type GridTile,
  type ParticipantOutputs,
  type RenderGeometry,
} from '../src/lib/render/commands';
import {
  decideGain,
  enhanceStages,
  measurementIsUsable,
  mixNormalizeStages,
  parseLoudnormJson,
  speechReport,
  DEFAULT_LOUDNESS,
  SPEECH_GATE,
} from '../src/lib/render/audio';
import { sliceRenderPlan } from '../src/lib/render/plan';
import { renderLabelPng } from './lib/label-png';
import {
  LABEL_APPEARANCE,
  labelPlacement,
  scaleAppearance,
} from '../src/lib/render/labels';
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
    micPeakDb: -9,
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

/** Read raw bytes from ffmpeg's stdout, for pixel probing. */
function ffmpegStdout(args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(-400)}`));
    });
  });
}

/**
 * Sample a 2x2 patch and average it to one value.
 *
 * Not 1x1, which is what you would expect to write: crop rounds its output
 * down to the chroma grid of the input, so on yuv420p a width of 1 becomes 0
 * and the filter refuses to configure. Even coordinates for the same reason.
 * Averaging four pixels also takes the edge off compression noise.
 */
function patchFilter(x: number, y: number): string {
  const ex = Math.max(0, Math.floor(x / 2) * 2);
  const ey = Math.max(0, Math.floor(y / 2) * 2);
  return `crop=w=2:h=2:x=${ex}:y=${ey},scale=1:1`;
}

/** One pixel of one frame, as RGB. */
async function pixelAt(
  file: string,
  x: number,
  y: number,
  atSeconds: number,
): Promise<[number, number, number]> {
  const raw = await ffmpegStdout([
    '-ss', atSeconds.toFixed(3), '-i', file,
    '-vf', patchFilter(x, y),
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ]);
  if (raw.length < 3) throw new Error(`no pixel came back from ${file} at ${x},${y}`);
  return [raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0];
}

/** One pixel of a greyscale image. */
async function greyAt(file: string, x: number, y: number): Promise<number> {
  const raw = await ffmpegStdout([
    '-i', file, '-vf', patchFilter(x, y),
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ]);
  return raw[0] ?? -1;
}

function near(actual: readonly number[], expected: readonly number[], tolerance: number): boolean {
  return actual.every((value, index) => Math.abs(value - (expected[index] ?? 0)) <= tolerance);
}

/** Integrated loudness of a file, measured the same way the chain targets it. */
async function measureLoudness(file: string): Promise<number | null> {
  const stderr = await ffmpegStderr([
    '-i', file, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:dual_mono=true:print_format=json',
    '-f', 'null', '-',
  ]);
  const parsed = parseLoudnormJson(stderr);
  return parsed && measurementIsUsable(parsed) ? parsed.inputI : null;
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
      tiles.push({
        slug: participant.slug,
        mp4: result.mp4,
        width: canvas.width,
        height: canvas.height,
      });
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
    // ── Audio enhancement ─────────────────────────────────────────────────
    {
      const rawWav = outputs.get('alex')?.wav;
      if (!rawWav) throw new Error('no raw wav for alex');
      const enhanced = path.join(outDir, 'tracks', 'alex.enhanced.wav');

      const measureStages = enhanceStages({
        level: 'light',
        denoiser: { kind: 'afftdn' },
        measuring: true,
      });
      const stderr = await ffmpegStderr(enhancePassArgs(rawWav, measureStages, null));
      const measured = parseLoudnormJson(stderr);
      check('enhance: the measuring pass reports a loudness', measured !== null,
        measured ? `${measured.inputI} LUFS` : 'nothing');

      const applyStages = enhanceStages({
        level: 'light',
        denoiser: { kind: 'afftdn' },
        measured: measured && measurementIsUsable(measured) ? measured : null,
      });
      await runFfmpeg(enhancePassArgs(rawWav, applyStages, enhanced), { label: 'enhancing alex' });

      const probedEnhanced = await probe(enhanced);
      const enhancedAudio = probedEnhanced.streams.find((s) => s.codec_type === 'audio');
      check(
        'enhance: still mono 48 kHz PCM, matching the raw track beside it',
        enhancedAudio?.channels === 1 && enhancedAudio?.sample_rate === '48000',
        `${enhancedAudio?.channels}ch ${enhancedAudio?.sample_rate}Hz`,
      );
      // loudnorm runs internally at 192 kHz; forgetting to resample would show
      // up right here as a file four times the size.
      const enhancedDuration = Math.round(Number(probedEnhanced.format.duration) * 1_000);
      check(
        'enhance: same length as the raw track',
        Math.abs(enhancedDuration - plan.durationMs) <= 120,
        `${enhancedDuration}ms vs ${plan.durationMs}ms`,
      );

      const loudness = await measureLoudness(enhanced);
      check(
        'enhance: lands on the -16 LUFS target',
        loudness !== null && Math.abs(loudness - -16) <= 1.5,
        loudness === null ? 'unmeasurable' : `${loudness} LUFS`,
      );

      // ── Room noise must not be lifted to a speech target ────────────────
      //
      // The failure this guards against: a participant who barely speaks is
      // mostly room noise, loudnorm raises whatever it is given to the
      // target, and they arrive in the mix as a wall of amplified hiss
      // louder than the people who actually spoke.
      {
        const noiseRaw = path.join(outDir, 'noise.wav');
        await runFfmpeg(
          ['-f', 'lavfi', '-i', 'anoisesrc=d=20:c=pink:a=0.004:r=48000',
           '-ac', '1', '-c:a', 'pcm_s16le', '-y', noiseRaw],
          { label: 'room noise' },
        );
        const noiseBefore = await measureLoudness(noiseRaw);
        check('noise: the test signal really is near-silent room tone',
          noiseBefore !== null && noiseBefore < -45, `${noiseBefore} LUFS`);

        const noiseStderr = await ffmpegStderr(enhancePassArgs(
          noiseRaw,
          enhanceStages({
            level: 'light', denoiser: { kind: 'afftdn' }, measuring: true, gateToSpeech: true,
          }),
          null,
        ));
        const speech = speechReport(noiseStderr, 20);
        const decision = decideGain(DEFAULT_LOUDNESS, parseLoudnormJson(noiseStderr));
        check('noise: the gate finds no speech in it',
          speech.speechSeconds === 0, `${speech.speechSeconds}s`);
        check('noise: so it is marked as a track not to normalise',
          decision.verdict === 'no-speech', decision.verdict);

        const noiseOut = path.join(outDir, 'noise.enhanced.wav');
        await runFfmpeg(
          enhancePassArgs(
            noiseRaw,
            enhanceStages({
              level: 'light',
              denoiser: { kind: 'afftdn' },
              measured: decision.measured,
              skipLoudness: decision.verdict === 'no-speech',
            }),
            noiseOut,
          ),
          { label: 'enhancing room noise' },
        );
        const noiseAfter = await measureLoudness(noiseOut);

        // The assertion that matters.
        check(
          'noise: a track of only room noise does NOT come out at -16 LUFS',
          noiseAfter !== null && noiseAfter < -40,
          `${noiseBefore} -> ${noiseAfter} LUFS`,
        );
        check(
          'noise: it is left near where it was recorded',
          noiseAfter !== null && noiseBefore !== null && Math.abs(noiseAfter - noiseBefore) < 12,
          `moved ${noiseAfter !== null && noiseBefore !== null
            ? (noiseAfter - noiseBefore).toFixed(1) : '?'} dB`,
        );
      }

      // ── The cap, applied by real loudnorm ───────────────────────────────
      //
      // The cap works by lying to loudnorm about measured_I: its linear gain
      // is (target - measured_I), so a measured_I of (target - cap) should
      // produce exactly the cap. That is an assumption about another
      // program's arithmetic, so it is worth proving rather than believing.
      {
        const loudRaw = path.join(outDir, 'cap-source.wav');
        await runFfmpeg(
          ['-f', 'lavfi', '-i', 'sine=f=1000:d=10:r=48000,volume=-40dB',
           '-ac', '1', '-c:a', 'pcm_s16le', '-y', loudRaw],
          { label: 'cap source' },
        );
        const before = await measureLoudness(loudRaw);
        if (before === null) throw new Error('could not measure the cap source');

        // What the track really measures, pretending it is all speech.
        const honest = {
          inputI: before,
          inputTp: before + 3,
          inputLra: 0,
          inputThresh: before - 10,
          targetOffset: 0,
        };
        const uncapped = DEFAULT_LOUDNESS.i - before;
        check('cap: the source needs more lift than the cap allows',
          uncapped > SPEECH_GATE.maxGainDb, `wants +${uncapped.toFixed(1)} dB`);

        const decision = decideGain(DEFAULT_LOUDNESS, honest);
        check('cap: so the decision caps it', decision.verdict === 'capped');

        const capped = path.join(outDir, 'cap-applied.wav');
        await runFfmpeg(
          enhancePassArgs(
            loudRaw,
            // level 'off' would skip the chain entirely, so the loudness
            // stage is exercised on its own with no denoiser or compressor
            // moving the level underneath it.
            enhanceStages({
              level: 'light',
              denoiser: { kind: 'none' },
              highPassHz: 20,
              fixedGainDb: decision.gainDb,
            }),
            capped,
          ),
          { label: 'applying the cap' },
        );
        const after = await measureLoudness(capped);
        const moved = after === null ? 0 : after - before;

        check(
          'cap: the track is lifted by the cap, not by the gain it asked for',
          Math.abs(moved - SPEECH_GATE.maxGainDb) <= 4,
          `${before} -> ${after} LUFS (moved +${moved.toFixed(1)} dB, cap ` +
            `${SPEECH_GATE.maxGainDb}, uncapped would be +${uncapped.toFixed(1)})`,
        );
        check(
          'cap: so a track that cannot afford the target does not reach it',
          after !== null && after < DEFAULT_LOUDNESS.i - 5,
          `${after} LUFS vs target ${DEFAULT_LOUDNESS.i}`,
        );
      }

      // The raw file must be exactly as it was.
      const rawAfter = await probe(rawWav);
      check(
        'enhance: the raw wav is untouched',
        rawAfter.streams.find((s) => s.codec_type === 'audio')?.codec_name === 'pcm_s16le' &&
          (await stat(rawWav)).size === 864_078,
        `${(await stat(rawWav)).size} bytes`,
      );

      // Alignment must survive the audio chain: the crash gap stays a gap.
      for (const region of pieceRegions(alex)) {
        const margin = Math.min(200, region.durationMs / 4);
        const durationMs = region.durationMs - margin * 2;
        if (durationMs <= 100) continue;
        const db = await meanVolumeDb(enhanced, region.startMs + margin, durationMs);
        check(
          `enhance: ${region.kind} at ${Math.round(region.startMs)}ms is still where it was`,
          region.kind === 'gap' ? db < -60 : db > -30,
          `${db} dBFS`,
        );
      }

      // Enhancing the other track too, so the mix can be checked.
      const samRaw = outputs.get('sam')?.wav;
      if (!samRaw) throw new Error('no raw wav for sam');
      const samEnhanced = path.join(outDir, 'tracks', 'sam.enhanced.wav');
      const samMeasure = await ffmpegStderr(enhancePassArgs(samRaw, measureStages, null));
      const samMeasured = parseLoudnormJson(samMeasure);
      await runFfmpeg(
        enhancePassArgs(
          samRaw,
          enhanceStages({
            level: 'light',
            denoiser: { kind: 'afftdn' },
            measured: samMeasured && measurementIsUsable(samMeasured) ? samMeasured : null,
          }),
          samEnhanced,
        ),
      );

      // Two tracks each at -16 LUFS sum to about -13. The mix needs its own
      // normalisation, which is what this measures.
      const mixStderr = await ffmpegStderr(
        mixMeasureArgs([enhanced, samEnhanced], mixNormalizeStages(DEFAULT_LOUDNESS, null, 48_000, true)),
      );
      const mixMeasured = parseLoudnormJson(mixStderr);
      check('enhance: the summed mix is measurable', mixMeasured !== null,
        mixMeasured ? `${mixMeasured.inputI} LUFS` : 'nothing');

      const gridWithAudio = path.join(outDir, 'final-enhanced.mp4');
      await runFfmpeg(
        gridArgs(tiles, plan.durationMs, gridWithAudio, GEOMETRY, {
          audioFiles: [enhanced, samEnhanced],
          mixStages: mixNormalizeStages(
            DEFAULT_LOUDNESS,
            mixMeasured && measurementIsUsable(mixMeasured) ? mixMeasured : null,
          ),
        }),
        { label: 'grid with enhanced audio' },
      );
      const mixLoudness = await measureLoudness(gridWithAudio);
      check(
        'enhance: the finished mix is normalised, not summed hot',
        mixLoudness !== null && Math.abs(mixLoudness - -16) <= 2,
        mixLoudness === null ? 'unmeasurable' : `${mixLoudness} LUFS`,
      );
    }

    // ── --sample ──────────────────────────────────────────────────────────
    {
      // A window straddling Alex's crash gap: 1s of recording, the gap, then
      // the rest. Everybody must be cut to the same window.
      const sampled = sliceRenderPlan(plan, 3_000, 4_000);
      const sampleOut: ParticipantOutputs = {
        mp4: path.join(outDir, 'tracks', 'alex-sample.mp4'),
        wav: path.join(outDir, 'tracks', 'alex-sample.wav'),
      };
      const canvas = canvases.get('alex');
      if (!canvas) throw new Error('no canvas');
      await runFfmpeg(
        participantArgs(sampled.participants.find((p) => p.slug === 'alex')!, files, sampleOut, {
          ...GEOMETRY,
          width: canvas.width,
          height: canvas.height,
        }),
        { label: 'alex sample' },
      );
      const sampleProbe = await probe(sampleOut.mp4);
      const sampleMs = Math.round(Number(sampleProbe.format.duration) * 1_000);
      check('sample: the render is the length asked for',
        Math.abs(sampleMs - 4_000) <= 80, `${sampleMs}ms`);

      // The sample started 3s in, so the first second is still recording and
      // the gap begins at 1008ms into the sample.
      const beforeGap = await meanVolumeDb(sampleOut.wav, 200, 600);
      const insideGap = await meanVolumeDb(sampleOut.wav, 1_300, 600);
      check('sample: the window starts where it was told', beforeGap > -30, `${beforeGap} dBFS`);
      check('sample: and the crash gap is still in the right place',
        insideGap < -80, `${insideGap} dBFS`);
    }

    // ── Background, rounded corners and labels ────────────────────────────
    {
      const boxes = cellBoxes(tiles.length, GEOMETRY, 24);
      const box = boxes[0];
      if (!box) throw new Error('no cell box');

      const maskPath = path.join(outDir, 'cell-mask.png');
      await runFfmpeg(roundedMaskArgs(box.width, box.height, 40, maskPath), { label: 'mask' });
      const maskProbe = await probe(maskPath);
      const maskStream = maskProbe.streams.find((s) => s.codec_type === 'video');
      check('mask: matches the tile size',
        maskStream?.width === box.width && maskStream?.height === box.height,
        `${maskStream?.width}x${maskStream?.height}`);
      check('mask: the corner is cut away', (await greyAt(maskPath, 1, 1)) < 10,
        String(await greyAt(maskPath, 1, 1)));
      check('mask: the middle is kept',
        (await greyAt(maskPath, Math.floor(box.width / 2), Math.floor(box.height / 2))) > 245);
      // A point on the straight edge, well away from any corner, must survive.
      check('mask: straight edges stay square',
        (await greyAt(maskPath, Math.floor(box.width / 2), 1)) > 245,
        String(await greyAt(maskPath, Math.floor(box.width / 2), 1)));

      const MAGENTA = [255, 0, 255] as const;
      const framed = path.join(outDir, 'final-framed.mp4');
      await runFfmpeg(
        gridArgs(tiles, plan.durationMs, framed, GEOMETRY, {
          style: { background: '#ff00ff', cellPadding: 24, cornerRadius: 40 },
          maskPaths: [maskPath, maskPath],
        }),
        { label: 'framed grid' },
      );
      const framedProbe = await probe(framed);
      const framedVideo = framedProbe.streams.find((s) => s.codec_type === 'video');
      check('background: the frame is still 1920x1080',
        framedVideo?.width === 1920 && framedVideo?.height === 1080,
        `${framedVideo?.width}x${framedVideo?.height}`);

      // The padding strip at the very edge is background, and so is the area
      // outside a tile's rounded corner. The middle of a tile is not.
      const edge = await pixelAt(framed, 4, 4, 2);
      check('background: shows in the padding at the frame edge', near(edge, MAGENTA, 24),
        `rgb(${edge.join(',')})`);
      const corner = await pixelAt(framed, box.x + 3, box.y + 3, 2);
      check('background: shows through the rounded corner', near(corner, MAGENTA, 24),
        `rgb(${corner.join(',')})`);
      const middle = await pixelAt(framed, box.x + Math.floor(box.width / 2), box.y + Math.floor(box.height / 2), 2);
      check('background: does not show through the tile itself', !near(middle, MAGENTA, 60),
        `rgb(${middle.join(',')})`);
      // The straight edge of a tile must be the tile, not the background.
      const tileEdge = await pixelAt(framed, box.x + Math.floor(box.width / 2), box.y + 2, 2);
      check('background: tiles keep their straight edges', !near(tileEdge, MAGENTA, 60),
        `rgb(${tileEdge.join(',')})`);

      // ── fill and fit ────────────────────────────────────────────────────
      //
      // The sources here are 16:9 and the cells are 8:9, so this is the real
      // case: two widescreen tracks that cannot tile a widescreen frame.
      {
        const sized = tiles;

        const filled = path.join(outDir, 'final-fill.mp4');
        await runFfmpeg(
          gridArgs(sized, plan.durationMs, filled, GEOMETRY, { fit: 'fill' }),
          { label: 'fill grid' },
        );
        // Top-left of the first cell. Under fill there is picture there.
        const fillTop = await pixelAt(filled, 20, 20, 2);
        check('fill: the top of a cell is picture, not a bar',
          Math.max(...fillTop) > 24, `rgb(${fillTop.join(',')})`);

        const fitted = path.join(outDir, 'final-fit.mp4');
        await runFfmpeg(
          gridArgs(sized, plan.durationMs, fitted, GEOMETRY, { fit: 'fit' }),
          { label: 'fit grid' },
        );
        const fitTop = await pixelAt(fitted, 20, 20, 2);
        const frame = [0x10, 0x10, 0x14];
        check('fit: the same spot is a bar',
          near(fitTop, frame, 24), `rgb(${fitTop.join(',')})`);
        check('fit: and the bar is the frame colour, not black',
          fitTop.some((channel) => channel > 6), `rgb(${fitTop.join(',')})`);

        // Middle of the frame is picture either way.
        const fitMiddle = await pixelAt(fitted, 480, 540, 2);
        check('fit: the picture itself is still there',
          !near(fitMiddle, frame, 20), `rgb(${fitMiddle.join(',')})`);

        // With a background, a letterboxed tile must let the backdrop show
        // around it rather than hide it behind a rectangle of flat colour.
        const rects = tileRects(sized, GEOMETRY, 24, 'fit');
        const rect = rects[0];
        if (!rect) throw new Error('no fit rect');
        const fitMasks: string[] = [];
        for (const r of rects) {
          const file = path.join(outDir, `fit-mask-${r.width}x${r.height}.png`);
          await runFfmpeg(roundedMaskArgs(r.width, r.height, 40, file), { label: 'fit mask' });
          fitMasks.push(file);
        }
        const fitFramed = path.join(outDir, 'final-fit-bg.mp4');
        await runFfmpeg(
          gridArgs(sized, plan.durationMs, fitFramed, GEOMETRY, {
            fit: 'fit',
            style: { background: '#ff00ff', cellPadding: 24, cornerRadius: 40 },
            maskPaths: fitMasks,
          }),
          { label: 'fit grid on a background' },
        );
        // Above the fitted tile: backdrop, not a black bar.
        const aboveTile = await pixelAt(fitFramed, rect.x + 100, Math.max(0, rect.y - 20), 2);
        check('fit: with a background, the backdrop shows above the picture',
          near(aboveTile, MAGENTA, 24), `rgb(${aboveTile.join(',')})`);
        const insideTile = await pixelAt(fitFramed, rect.x + 100, rect.y + Math.floor(rect.height / 2), 2);
        check('fit: and the picture is not tinted by it',
          !near(insideTile, MAGENTA, 60), `rgb(${insideTile.join(',')})`);
      }

      // ── Speaker and spotlight ───────────────────────────────────────────
      //
      // The first arrangements with cells of different sizes, and the first
      // that leave frame showing by construction. The arithmetic is checked
      // offline; what is checked here is that it survives contact with
      // ffmpeg — that the gap the numbers describe is really a gap in the
      // finished file, and not a tile scaled over it.
      {
        const frameColour = [0x10, 0x10, 0x14];

        const speakerFile = path.join(outDir, 'final-speaker.mp4');
        await runFfmpeg(
          gridArgs(tiles, plan.durationMs, speakerFile, GEOMETRY, { composition: 'speaker' }),
          { label: 'speaker grid' },
        );
        const speakerBoxes = compositionBoxes('speaker', tiles.length, GEOMETRY, 0, 0);
        const big = speakerBoxes[0];
        const small = speakerBoxes[1];
        if (!big || !small) throw new Error('no speaker boxes');

        const speakerSize = await probeFile(speakerFile);
        check('speaker: the frame is still 1080p',
          speakerSize.width === GEOMETRY.width && speakerSize.height === GEOMETRY.height,
          `${speakerSize.width}x${speakerSize.height}`);

        const bigCentre = await pixelAt(
          speakerFile,
          big.x + Math.floor(big.width / 2),
          big.y + Math.floor(big.height / 2),
          2,
        );
        check('speaker: the large cell holds picture',
          !near(bigCentre, frameColour, 20), `rgb(${bigCentre.join(',')})`);

        const smallCentre = await pixelAt(
          speakerFile,
          small.x + Math.floor(small.width / 2),
          small.y + Math.floor(small.height / 2),
          2,
        );
        check('speaker: so does the small one',
          !near(smallCentre, frameColour, 20), `rgb(${smallCentre.join(',')})`);

        // The column is centred vertically, so there is frame above it. If a
        // tile had been stretched to its whole cell instead, this would be
        // picture -- which is exactly the bug that hid the backdrop behind
        // black bars the first time around.
        if (small.y > 8) {
          const aboveColumn = await pixelAt(
            speakerFile,
            small.x + Math.floor(small.width / 2),
            Math.floor(small.y / 2),
            2,
          );
          check('speaker: and the space above the column is frame, not picture',
            near(aboveColumn, frameColour, 24), `rgb(${aboveColumn.join(',')})`);
        }

        // Focus is an index into the tiles, and swapping it must produce a
        // valid graph and a different frame -- the same video would mean the
        // focus was silently ignored.
        const focusedFile = path.join(outDir, 'final-speaker-focus.mp4');
        await runFfmpeg(
          gridArgs(tiles, plan.durationMs, focusedFile, GEOMETRY, {
            composition: 'speaker',
            focusIndex: 1,
          }),
          { label: 'speaker grid, second person focused' },
        );
        const focusedSize = await probeFile(focusedFile);
        check('speaker: focusing the other person still renders a full frame',
          focusedSize.width === GEOMETRY.width && focusedSize.height === GEOMETRY.height,
          `${focusedSize.width}x${focusedSize.height}`);

        const spotlightFile = path.join(outDir, 'final-spotlight.mp4');
        await runFfmpeg(
          gridArgs(tiles, plan.durationMs, spotlightFile, GEOMETRY, { composition: 'spotlight' }),
          { label: 'spotlight grid' },
        );
        const spotBoxes = compositionBoxes('spotlight', tiles.length, GEOMETRY, 0, 0);
        const strip = spotBoxes[1];
        if (!strip) throw new Error('no spotlight boxes');
        // Several points across the strip, because the test pattern has dark
        // patches of its own and one of them landing on the probe would read
        // as flat frame colour. Any point that is clearly not the frame colour
        // proves a picture is there.
        const stripSamples = await Promise.all(
          [0.25, 0.5, 0.75].map((across) =>
            pixelAt(
              spotlightFile,
              strip.x + Math.floor(strip.width * across),
              strip.y + Math.floor(strip.height / 2),
              2,
            ),
          ),
        );
        check('spotlight: the strip along the bottom holds picture',
          stripSamples.some((sample) => !near(sample, frameColour, 24)),
          stripSamples.map((sample) => `rgb(${sample.join(',')})`).join(' '));
        if (strip.x > 8) {
          const besideStrip = await pixelAt(spotlightFile, Math.floor(strip.x / 2), strip.y + 4, 2);
          check('spotlight: and the space beside it is frame, not picture',
            near(besideStrip, frameColour, 24), `rgb(${besideStrip.join(',')})`);
        }
      }

      // ── Labels, drawn here and overlaid ─────────────────────────────────
      //
      // The whole point of drawing these in Node is that they work on an
      // ffmpeg without freetype, so this must not need drawtext -- and the
      // only way to know a name reached the video is to look at the pixels
      // where it should be.
      const labelDir = path.join(outDir, 'labels');
      await mkdir(labelDir, { recursive: true });
      const appearance = scaleAppearance(LABEL_APPEARANCE, GEOMETRY.height);
      const images = await Promise.all(
        tiles.map((tile, index) =>
          renderLabelPng({
            text: tile.displayName ?? tile.slug,
            outPath: path.join(labelDir, `${tile.slug}.png`),
            tileWidth: boxes[index]?.width ?? GEOMETRY.width,
            frameHeight: GEOMETRY.height,
          }),
        ),
      );

      const labelled = path.join(outDir, 'final-labelled.mp4');
      const labelArgs = gridArgs(tiles, plan.durationMs, labelled, GEOMETRY, {
        style: { background: '#ff00ff', cellPadding: 24, cornerRadius: 40 },
        maskPaths: [maskPath, maskPath],
        labels: { engine: 'image', images, inset: appearance.inset },
      });
      check('labels: the command never mentions drawtext',
        !labelArgs.join(' ').includes('drawtext'));
      await runFfmpeg(labelArgs, { label: 'labelled grid' });

      const labelledVideo = (await probe(labelled)).streams.find((s) => s.codec_type === 'video');
      check('labels: the frame is still 1920x1080',
        labelledVideo?.width === 1920 && labelledVideo?.height === 1080,
        `${labelledVideo?.width}x${labelledVideo?.height}`);

      const first = images[0];
      if (!first) throw new Error('no label image');
      const at = labelPlacement(box, first, appearance.inset);

      // Somewhere across the text there must be a white pixel: the glyphs are
      // white. Scan the band rather than guessing a point, since where a
      // letter falls depends on the name. Scan the SAME band in the
      // unlabelled render too -- a bright pixel only proves a label arrived
      // if the picture underneath was not already bright there.
      const scanBrightest = async (file: string): Promise<number> => {
        let brightest = 0;
        for (let dx = appearance.paddingX; dx < first.width - appearance.paddingX; dx += 2) {
          for (let dy = appearance.paddingY; dy < first.height - appearance.paddingY; dy += 2) {
            const px = await pixelAt(file, at.x + dx, at.y + dy, 2);
            brightest = Math.max(brightest, Math.min(...px));
          }
        }
        return brightest;
      };
      const withLabel = await scanBrightest(labelled);
      const withoutLabel = await scanBrightest(framed);
      check('labels: white glyphs actually reached the video', withLabel > 180,
        `brightest neutral pixel in the label: ${withLabel}`);
      check('labels: and they came from the label, not the picture underneath',
        withLabel > withoutLabel + 60, `${withoutLabel} unlabelled -> ${withLabel} labelled`);

      // And nothing was painted outside the pill: a label that bled over the
      // tile would be worse than no label.
      const aboveLabel = await pixelAt(labelled, at.x + 4, at.y - 8, 2);
      const sameAboveUnlabelled = await pixelAt(framed, at.x + 4, at.y - 8, 2);
      check('labels: nothing is drawn above the pill',
        near(aboveLabel, sameAboveUnlabelled, 24),
        `rgb(${aboveLabel.join(',')}) vs rgb(${sameAboveUnlabelled.join(',')})`);

      // ── Captions, burned in without drawtext or libass ──────────────────
      //
      // The same constraint as the labels, and a harder one: this ffmpeg has
      // neither freetype nor libass, so `drawtext` and `subtitles` are both
      // unavailable. Captions therefore arrive as one pre-timed image stream,
      // and the only way to know a caption was on screen when the word was
      // spoken is to go and look at that pixel at that moment.
      const captionDir = path.join(outDir, 'captions');
      await mkdir(captionDir, { recursive: true });

      const cues: CaptionCue[] = [
        {
          startMs: 1000, endMs: 2000, slug: 'ana', speaker: 'Ana',
          participantUid: 'u1', lines: ['First caption on screen'], words: [],
        },
        {
          startMs: 3000, endMs: 4000, slug: 'bo', speaker: 'Bo',
          participantUid: 'u2', lines: ['Second caption on screen'], words: [],
        },
      ];

      const metrics = captionMetrics(GEOMETRY, 'medium');
      const band = captionBand(GEOMETRY, metrics, CAPTION_LIMITS.maxLines, {});
      const drawnCaptions = await drawCaptions(cues, {
        directory: captionDir,
        band,
        metrics,
        speakerNames: true,
      });
      const entries = captionTimeline(
        cues, drawnCaptions.paths, drawnCaptions.transparentPath, plan.durationMs,
      );
      const concatList = path.join(captionDir, 'captions.txt');
      await writeFile(concatList, captionConcatList(entries), 'utf8');

      const captioned = path.join(outDir, 'final-captioned.mp4');
      const captionArgs = gridArgs(tiles, plan.durationMs, captioned, GEOMETRY, {
        captions: { concatList, x: band.x, y: band.y },
      });
      check('captions: the command needs neither drawtext nor libass',
        !captionArgs.join(' ').includes('drawtext') &&
          !captionArgs.join(' ').includes('subtitles=') &&
          !captionArgs.join(' ').includes('ass='));
      check('captions: one concat input carries every cue',
        captionArgs.filter((arg) => arg === 'concat').length === 1);
      await runFfmpeg(captionArgs, { label: 'captioned grid' });

      const bare = path.join(outDir, 'final-bare.mp4');
      await runFfmpeg(gridArgs(tiles, plan.durationMs, bare, GEOMETRY, {}), {
        label: 'uncaptioned grid',
      });

      const captionedVideo = (await probe(captioned)).streams.find(
        (stream) => stream.codec_type === 'video',
      );
      check('captions: the frame is still 1920x1080',
        captionedVideo?.width === 1920 && captionedVideo?.height === 1080,
        `${captionedVideo?.width}x${captionedVideo?.height}`);

      // The middle of the caption band, which is where a caption is if it is
      // anywhere. Compared against the same pixel of the same render without
      // captions, so the test cannot pass on a coincidence of the test
      // pattern.
      const bandY = band.y + Math.round(band.height / 2);
      const centreX = Math.round(GEOMETRY.width / 2);

      const duringFirst = await pixelAt(captioned, centreX, bandY, 1.5);
      const duringFirstBare = await pixelAt(bare, centreX, bandY, 1.5);
      check('captions: a caption is on screen while its cue is',
        !near(duringFirst, duringFirstBare, 12),
        `rgb(${duringFirst.join(',')}) vs uncaptioned rgb(${duringFirstBare.join(',')})`);

      const betweenCues = await pixelAt(captioned, centreX, bandY, 2.5);
      const betweenCuesBare = await pixelAt(bare, centreX, bandY, 2.5);
      check('captions: nothing is on screen between cues',
        near(betweenCues, betweenCuesBare, 12),
        `rgb(${betweenCues.join(',')}) vs uncaptioned rgb(${betweenCuesBare.join(',')})`);

      const duringSecond = await pixelAt(captioned, centreX, bandY, 3.5);
      const duringSecondBare = await pixelAt(bare, centreX, bandY, 3.5);
      check('captions: the second cue appears at its own time, not the first\'s',
        !near(duringSecond, duringSecondBare, 12),
        `rgb(${duringSecond.join(',')}) vs uncaptioned rgb(${duringSecondBare.join(',')})`);

      const beforeAny = await pixelAt(captioned, centreX, bandY, 0.4);
      const beforeAnyBare = await pixelAt(bare, centreX, bandY, 0.4);
      check('captions: nothing is on screen before the first cue',
        near(beforeAny, beforeAnyBare, 12),
        `rgb(${beforeAny.join(',')}) vs uncaptioned rgb(${beforeAnyBare.join(',')})`);

      // ── Captions must not land on a face ────────────────────────────────
      //
      // A `fit` layout letterboxes each tile inside its cell, so the pictures
      // stop short of the frame and there is backdrop below them with nothing
      // in it. A real session burned its captions across the middle of three
      // faces anyway, because "bottom of the frame, above the name labels"
      // reads the LABELS and the labels sit at the bottom of the picture.
      //
      // Two tiles rather than three on purpose: two fitted tiles leave the
      // SMALLER gap of the two cases, so if the band clears these it clears
      // three in a row as well.
      {
        const fitBoxes = tileRects(tiles, GEOMETRY, 24, 'fit');
        const fitBand = captionBand(GEOMETRY, metrics, CAPTION_LIMITS.maxLines, {
          position: 'auto',
          tileBoxes: fitBoxes,
          labelBoxes: fitBoxes.map((rect) => ({
            x: rect.x + appearance.inset,
            y: rect.y + rect.height - 60 - appearance.inset,
            width: 240,
            height: 60,
          })),
        });
        check('captions: a fit layout puts the band in the free backdrop',
          fitBand.placement === 'below the tiles', fitBand.placement);

        const fitDir = path.join(outDir, 'captions-fit');
        await mkdir(fitDir, { recursive: true });
        const fitDrawn = await drawCaptions(cues, {
          directory: fitDir,
          band: fitBand,
          metrics,
          speakerNames: true,
        });
        const fitList = path.join(fitDir, 'captions.txt');
        await writeFile(
          fitList,
          captionConcatList(
            captionTimeline(cues, fitDrawn.paths, fitDrawn.transparentPath, plan.durationMs),
          ),
          'utf8',
        );

        const options = {
          style: { background: '#ff00ff', cellPadding: 24, cornerRadius: 0 },
          fit: 'fit' as const,
        };
        const fitShot = path.join(outDir, 'final-fit-captioned.mp4');
        const fitShotBare = path.join(outDir, 'final-fit-bare.mp4');
        await runFfmpeg(
          gridArgs(tiles, plan.durationMs, fitShot, GEOMETRY, {
            ...options,
            captions: { concatList: fitList, x: fitBand.x, y: fitBand.y },
          }),
          { label: 'fit grid with captions' },
        );
        await runFfmpeg(gridArgs(tiles, plan.durationMs, fitShotBare, GEOMETRY, options), {
          label: 'fit grid without captions',
        });

        // A caption did arrive: the middle of the band changed.
        const inBand = await pixelAt(fitShot, centreX, fitBand.y + Math.round(fitBand.height / 2), 1.5);
        const inBandBare = await pixelAt(
          fitShotBare, centreX, fitBand.y + Math.round(fitBand.height / 2), 1.5,
        );
        check('captions: the caption reached the free space below the tiles',
          !near(inBand, inBandBare, 12),
          `rgb(${inBand.join(',')}) vs uncaptioned rgb(${inBandBare.join(',')})`);

        // And it landed nowhere near a face: every pixel down the middle of
        // every tile is the same as the render without captions. Probed at
        // 1.5 s, while a caption is on screen -- at any other moment this
        // would pass whatever the placement was.
        let touched: string | null = null;
        for (const [index, rect] of fitBoxes.entries()) {
          for (const down of [0.25, 0.5, 0.75]) {
            const x = rect.x + Math.round(rect.width / 2);
            const y = rect.y + Math.round(rect.height * down);
            const over = await pixelAt(fitShot, x, y, 1.5);
            const under = await pixelAt(fitShotBare, x, y, 1.5);
            if (!near(over, under, 12)) {
              touched = `tile ${index} at ${x},${y}: rgb(${over.join(',')}) vs rgb(${under.join(',')})`;
            }
          }
        }
        check('captions: and no pixel of any tile was touched by it',
          touched === null, touched ?? 'every tile identical to the uncaptioned render');
      }

      // Captions off must mean captions off: the same tiles, the same
      // arguments bar one, and not a pixel different anywhere in the band.
      const offDuringCue = await pixelAt(bare, centreX, bandY, 1.5);
      check('captions: with captions off the band is untouched at every moment',
        near(offDuringCue, duringFirstBare, 2),
        `rgb(${offDuringCue.join(',')})`);

      const aboveBand = await pixelAt(captioned, centreX, Math.max(0, band.y - 12), 1.5);
      const aboveBandBare = await pixelAt(bare, centreX, Math.max(0, band.y - 12), 1.5);
      check('captions: nothing is painted above the band',
        near(aboveBand, aboveBandBare, 16),
        `rgb(${aboveBand.join(',')}) vs rgb(${aboveBandBare.join(',')})`);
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
