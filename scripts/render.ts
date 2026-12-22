#!/usr/bin/env tsx
/**
 * Phase 5/6b: turn a recorded session into editable tracks and one finished grid.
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
 *   --captions             burn captions into final.mp4 and write
 *                          captions.srt/.vtt plus one .srt per person.
 *                          Transcribed locally with whisper.cpp; off unless
 *                          asked for, because it is the slow step.
 *   --no-captions          override a session that has them on
 *   --caption-size <s>     small | medium | large
 *   --caption-position <p> auto | bottom | top (auto uses the free backdrop)
 *   --caption-names        prefix each caption with who said it
 *   --caption-language <l> ISO code, or auto (default) to detect
 *   --caption-model <id>   whisper model (default large-v3-turbo-q5_0);
 *                          install one with npm run captions:model
 *   --whisper <path>       the whisper-cli binary, if not on PATH
 *   --bleed-source <who>   a microphone known to have picked up the call;
 *                          it loses every contested phrase. Repeatable.
 *                          report.txt names the likely candidates.
 *   --enhance <level>      off | light | strong (default light). Writes
 *                          tracks/<name>.enhanced.wav alongside the raw wav
 *                          and uses it in final.mp4. Raw files are untouched.
 *   --lufs <n>             loudness target (default -16).
 *   --rnnoise-model <p>    a .rnnn model for arnndn; without one, afftdn.
 *   --sample <dur>         render only this much, e.g. 30s. For A/B-ing.
 *   --sample-at <time>     where the sample starts. Default a third in.
 *   --background <p|#hex>  image or colour behind the grid; tiles get padding
 *                          and rounded corners.
 *   --no-background        nothing behind the tiles, whatever the session says.
 *   --cell-padding <px>    gap around each tile (default 24).
 *   --corner-radius <px>   tile corner radius (default 24).
 *   --compose <kind>       grid (default), speaker (one large, a column of
 *                          small) or spotlight (one large, a strip beneath).
 *   --focus <name|uid>     who gets the large tile in those two.
 *   --layout fill|fit      crop tiles to fill their cell (default), or
 *                          letterbox them whole against the background.
 *                          Framing, not arrangement -- see --compose.
 *   --max-gain <db>        ceiling on the lift the enhancer may apply (20).
 *   --speech-gate <db>     what counts as speech, in dBFS (-40).
 *   --labels               draw each person's name on their tile.
 *   --no-labels            no names, whatever the session says.
 *   --labels-engine <e>    image (default, works anywhere) or drawtext.
 *   --label-font <path>    a font for the labels; defaults to the bundled one.
 *   --ffmpeg <path>        which ffmpeg to run. Also FFMPEG_PATH. Defaults to
 *                          Homebrew's if it is there, else whatever is on PATH.
 *   --ignore-settings      render from flags and defaults alone, ignoring what
 *                          the settings page saved on this session.
 *
 * Where the settings come from
 * ---------------------------
 * Layout, backdrop, labels and enhance are chosen on /sessions/<id>/settings
 * and stored on the session, so a re-render repeats them without anybody
 * having to remember what last time's command said. A flag typed here still
 * wins -- defaults, then the session, then your flags -- and the run prints
 * which of the three each value came from.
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
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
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
import { runFfmpeg, runFfmpegCapture } from './lib/ffmpeg';
import { parseDuration } from './lib/duration';
import { ffmpegBinary, resolveFfmpeg, useFfmpeg } from './lib/ffmpeg-path';
import { BUNDLED_FONT, renderLabelPng, useLabelFont } from './lib/label-png';
import { LABEL_APPEARANCE, scaleAppearance } from '../src/lib/render/labels';
import {
  eventSeconds,
  ClipTracker,
  type ClipSummary,
} from '../src/lib/render/clipping';
import type { RecordingTrack } from '../src/types';
import { r2Bucket, r2Client } from '../src/lib/r2';
import { loadSessionWithSettings } from '../src/lib/firebase/sessions-admin';
import { listSessionTracks } from '../src/lib/firebase/tracks-admin';
import { buildSessionTimeline } from '../src/lib/sessions/segments';
import {
  applyTranscriptEdits,
  cueRecordsOf,
  NO_TRANSCRIPT_EDITS,
  type TranscriptEdits,
} from '../src/lib/render/transcript';
import {
  loadTranscriptEdits,
  publishTranscript,
} from '../src/lib/firebase/transcripts-admin';
import {
  buildRenderPlan,
  defaultSampleStart,
  resolveNudges,
  sliceRenderPlan,
  downloadLabel,
  trackIsClipped,
  trackIsQuiet,
  uniqueSlugs,
  QUIET_TRACK_PEAK_DB,
  type ParticipantPlan,
  type RenderPlan,
} from '../src/lib/render/plan';
import {
  cellBoxes,
  tileRects,
  DEFAULT_TILE_FIT,
  enhancePassArgs,
  gridArgs,
  mixMeasureArgs,
  nativeCanvas,
  participantArgs,
  remuxArgs,
  roundedMaskArgs,
  HARDWARE_ENCODER,
  COMPOSITIONS,
  DEFAULT_COMPOSITION,
  isComposition,
  type Composition,
  type FrameStyle,
  type GridOptions,
  type GridTile,
  type LabelStyle,
  type TileFit,
  type ParticipantOutputs,
  type RenderGeometry,
} from '../src/lib/render/commands';
import type { CellBox } from '../src/lib/render/layout';
import {
  describeSettings,
  findPreset,
  frameGeometry,
  focusIndexFor,
  isBackdropColour,
  presetPath,
  DEFAULT_RENDER_SETTINGS,
  type Backdrop,
  type RenderSettings,
} from '../src/lib/render/settings';
import {
  decideGain,
  enhanceStages,
  isEnhanceLevel,
  measurementIsUsable,
  mixNormalizeStages,
  parseLoudnormJson,
  speechReport,
  DEFAULT_LOUDNESS,
  ENHANCE_LEVELS,
  SPEECH_GATE,
  type Denoiser,
  type EnhanceLevel,
  type GainVerdict,
  type SpeechReport,
} from '../src/lib/render/audio';
import { slugify } from '../src/lib/ids';
import {
  bandIntersects,
  buildCues,
  captionBand,
  captionConcatList,
  captionMetrics,
  captionTimeline,
  CAPTION_LIMITS,
  CAPTION_POSITIONS,
  CAPTION_SIZES,
  dropRepeatLoops,
  dropSilentWords,
  isCaptionPosition,
  mergeCues,
  normaliseTranscriptStyle,
  resolveBleed,
  toSrt,
  toVtt,
  type CaptionCue,
  type CaptionPosition,
  type CaptionSettings,
  type CaptionSize,
  type SpeakerTranscript,
  type TrackBleedScore,
} from '../src/lib/render/captions';
import {
  crossCorrelate,
  estimateLagModes,
  framesBetween,
  makeEnergyLookup,
  sampleLags,
  windowLevelDb,
  type LagModes,
  type SpeechEnvelope,
} from '../src/lib/render/speech-level';
import { labelPlacement, type LabelBox } from '../src/lib/render/labels';
import { drawCaptions } from './lib/caption-png';
import { measureEnvelope, whisperInputArgs } from './lib/energy';
import {
  DEFAULT_WHISPER_MODEL,
  findModel,
  modelInstalled,
  modelPath,
  STYLE_PROMPT,
  transcribeTrack,
  whisperBinary,
  whisperVersion,
} from './lib/whisper';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const YELLOW = '\u001b[33m';
const DIM = '\u001b[2m';
const BOLD = '\u001b[1m';
const RESET = '\u001b[0m';

interface Options {
  readonly sessionId: string;
  /**
   * Which flags were actually typed.
   *
   * Needed because a default and an explicitly chosen value are now different
   * things: `--layout fill` must beat a session that says `fit`, while the
   * fill that nobody asked for must not. Comparing against the default value
   * cannot tell them apart -- somebody typing the default would be ignored.
   */
  readonly provided: ReadonlySet<string>;
  readonly outDir: string;
  readonly nudges: readonly string[];
  readonly fps: number;
  readonly height: number;
  readonly preset: string;
  readonly crf: number;
  readonly hardware: boolean;
  readonly enhance: EnhanceLevel;
  readonly captions: boolean;
  readonly captionSize: CaptionSize;
  readonly captionPosition: CaptionPosition;
  readonly captionNames: boolean;
  readonly captionLanguage: string;
  readonly captionModel: string;
  readonly whisper: string | null;
  /** Tracks known to have been picking up the call. They lose every contest. */
  readonly bleedSources: readonly string[];
  readonly lufs: number;
  readonly maxGain: number;
  readonly layout: TileFit;
  readonly composition: Composition;
  readonly focus: string | null;
  readonly ignoreSettings: boolean;
  readonly speechGate: number;
  readonly rnnoiseModel: string | null;
  readonly sampleMs: number | null;
  readonly sampleAtMs: number | null;
  readonly background: string | null;
  readonly cellPadding: number;
  readonly cornerRadius: number;
  readonly labels: boolean;
  readonly labelEngine: LabelEngine;
  readonly labelFont: string | null;
  readonly ffmpegPath: string | null;
  readonly tracksOnly: boolean;
  readonly purge: boolean;
  readonly assumeYes: boolean;
  readonly keepDownloads: boolean;
  readonly dryRun: boolean;
  readonly verbose: boolean;
}

function parseArgs(argv: readonly string[]): Options {
  const provided = new Set<string>();
  let sessionId: string | null = null;
  let outDir: string | null = null;
  const nudges: string[] = [];
  let fps = 30;
  let height = 1080;
  let preset = 'medium';
  let crf = 18;
  let hardware = false;
  let enhance: EnhanceLevel = 'light';
  let captions = false;
  let captionSize: CaptionSize = 'medium';
  let captionPosition: CaptionPosition = 'auto';
  let captionNames = false;
  let captionLanguage = 'auto';
  let captionModel = DEFAULT_WHISPER_MODEL;
  let whisper: string | null = null;
  const bleedSources: string[] = [];
  let lufs = DEFAULT_LOUDNESS.i;
  let maxGain: number = SPEECH_GATE.maxGainDb;
  let layout: TileFit = DEFAULT_TILE_FIT;
  let composition: Composition = DEFAULT_COMPOSITION;
  let focus: string | null = null;
  let ignoreSettings = false;
  let speechGate: number = SPEECH_GATE.thresholdDb;
  let rnnoiseModel: string | null = null;
  let sampleMs: number | null = null;
  let sampleAtMs: number | null = null;
  let background: string | null = null;
  let cellPadding = 24;
  let cornerRadius = 24;
  let labels = false;
  let labelEngine: LabelEngine = 'image';
  let labelFont: string | null = null;
  let ffmpegPath: string | null = null;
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
    if (arg.startsWith('--')) provided.add(arg.slice(2));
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
      case '--captions':
        captions = true;
        break;
      case '--no-captions':
        captions = false;
        break;
      case '--caption-names':
        captionNames = true;
        break;
      case '--no-caption-names':
        captionNames = false;
        break;
      case '--caption-position': {
        const value = next(index, arg);
        if (!isCaptionPosition(value)) {
          throw new Error(`--caption-position must be one of: ${CAPTION_POSITIONS.join(', ')}`);
        }
        captionPosition = value;
        index += 1;
        break;
      }
      case '--caption-size': {
        const value = next(index, arg);
        if (!(CAPTION_SIZES as readonly string[]).includes(value)) {
          throw new Error(`--caption-size must be one of: ${CAPTION_SIZES.join(', ')}`);
        }
        captionSize = value as CaptionSize;
        index += 1;
        break;
      }
      case '--caption-language':
        captionLanguage = next(index, arg);
        index += 1;
        break;
      case '--caption-model': {
        const value = next(index, arg);
        findModel(value); // throws, listing what is available
        captionModel = value;
        index += 1;
        break;
      }
      case '--whisper':
        whisper = next(index, arg);
        index += 1;
        break;
      case '--bleed-source':
        // A name or slug; resolved against the participants once they are known.
        bleedSources.push(next(index, arg));
        index += 1;
        break;
      case '--enhance': {
        const value = next(index, arg);
        if (!isEnhanceLevel(value)) {
          throw new Error(`--enhance must be one of: ${ENHANCE_LEVELS.join(', ')}`);
        }
        enhance = value;
        index += 1;
        break;
      }
      case '--lufs':
        lufs = Number(next(index, arg));
        index += 1;
        break;
      case '--rnnoise-model':
        rnnoiseModel = next(index, arg);
        index += 1;
        break;
      case '--sample':
        sampleMs = parseDuration(next(index, arg), arg);
        index += 1;
        break;
      case '--sample-at':
        sampleAtMs = parseDuration(next(index, arg), arg);
        index += 1;
        break;
      case '--background':
        background = next(index, arg);
        index += 1;
        break;
      case '--no-background':
        background = null;
        break;
      case '--no-labels':
        labels = false;
        break;
      case '--ignore-settings':
        ignoreSettings = true;
        break;
      case '--focus':
        focus = next(index, arg);
        index += 1;
        break;
      case '--compose': {
        const value = next(index, arg);
        if (!isComposition(value)) {
          throw new Error(`--compose must be one of: ${COMPOSITIONS.join(', ')}. Got "${value}".`);
        }
        composition = value;
        index += 1;
        break;
      }
      case '--cell-padding':
        cellPadding = Number(next(index, arg));
        index += 1;
        break;
      case '--corner-radius':
        cornerRadius = Number(next(index, arg));
        index += 1;
        break;
      case '--labels-engine': {
        const value = next(index, arg);
        if (value !== 'image' && value !== 'drawtext') {
          throw new Error(`--labels-engine must be image or drawtext, got "${value}"`);
        }
        labelEngine = value;
        labels = true;
        provided.add('labels');
        index += 1;
        break;
      }
      case '--labels':
        labels = true;
        break;
      case '--layout': {
        const value = next(index, arg);
        if (value !== 'fill' && value !== 'fit') {
          throw new Error(`--layout must be fill or fit, got "${value}"`);
        }
        layout = value;
        index += 1;
        break;
      }
      case '--max-gain': {
        const value = Number(next(index, arg));
        if (!Number.isFinite(value) || value < 0) {
          throw new Error(`--max-gain wants a positive number of dB, got "${next(index, arg)}"`);
        }
        maxGain = value;
        index += 1;
        break;
      }
      case '--speech-gate': {
        const value = Number(next(index, arg));
        if (!Number.isFinite(value) || value >= 0) {
          throw new Error(`--speech-gate wants a negative dBFS value, got "${next(index, arg)}"`);
        }
        speechGate = value;
        index += 1;
        break;
      }
      case '--ffmpeg':
        ffmpegPath = next(index, arg);
        index += 1;
        break;
      case '--label-font':
        labelFont = next(index, arg);
        labels = true;
        provided.add('labels');
        index += 1;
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
  if (!Number.isFinite(lufs) || lufs < -70 || lufs > -5) {
    throw new Error('--lufs must be between -70 and -5 (podcast delivery is usually -16)');
  }
  if (!Number.isFinite(cellPadding) || cellPadding < 0) {
    throw new Error('--cell-padding must be zero or more');
  }
  if (!Number.isFinite(cornerRadius) || cornerRadius < 0) {
    throw new Error('--corner-radius must be zero or more');
  }
  if (provided.has('background') && provided.has('no-background')) {
    throw new Error('--background and --no-background contradict each other; pass one of them');
  }
  if (provided.has('labels') && provided.has('no-labels')) {
    throw new Error('--labels and --no-labels contradict each other; pass one of them');
  }
  if (provided.has('captions') && provided.has('no-captions')) {
    throw new Error('--captions and --no-captions contradict each other; pass one of them');
  }
  if (provided.has('caption-names') && provided.has('no-caption-names')) {
    throw new Error(
      '--caption-names and --no-caption-names contradict each other; pass one of them',
    );
  }
  if (provided.has('no-background')) provided.add('background');
  if (provided.has('no-labels')) provided.add('labels');
  if (provided.has('no-captions')) provided.add('captions');
  if (provided.has('no-caption-names')) provided.add('caption-names');
  if (sampleAtMs !== null && sampleMs === null) {
    throw new Error('--sample-at needs --sample, which says how long the sample should be');
  }
  // Purging after a sample would delete the originals having rendered a few
  // seconds of them. Nothing about the flags says that is wrong, so it has to
  // be said here.
  if (purge && sampleMs !== null) {
    throw new Error(
      '--purge with --sample would delete the recordings after rendering only a sample of them. ' +
        'Render the whole session first, check it, then purge.',
    );
  }

  return {
    sessionId,
    provided,
    outDir: outDir ?? path.join('renders', sessionId),
    nudges,
    fps: Math.round(fps),
    // 16:9, and even, because H.264 chroma subsampling needs even dimensions.
    height: Math.round(height / 2) * 2,
    preset,
    crf,
    hardware,
    enhance,
    captions,
    captionSize,
    captionPosition,
    captionNames,
    captionLanguage,
    captionModel,
    whisper,
    bleedSources,
    lufs,
    maxGain,
    layout,
    composition,
    focus,
    ignoreSettings,
    speechGate,
    rnnoiseModel,
    sampleMs,
    sampleAtMs,
    background,
    cellPadding,
    cornerRadius,
    labels,
    labelEngine,
    labelFont,
    ffmpegPath,
    tracksOnly,
    purge,
    assumeYes,
    keepDownloads,
    dryRun,
    verbose,
  };
}

/**
 * Pick the noise reducer.
 *
 * RNNoise is better than spectral subtraction on the things that actually
 * bother a recording — fan noise, room tone, a distant fridge — but ffmpeg
 * ships arnndn with no model, so it only exists here if a .rnnn file does.
 * Looked for where the flag says, then in models/ beside the project.
 */
async function resolveDenoiser(
  level: EnhanceLevel,
  explicitModel: string | null,
): Promise<{ denoiser: Denoiser; note: string }> {
  if (level === 'off') return { denoiser: { kind: 'none' }, note: '' };

  const candidates = explicitModel
    ? [explicitModel]
    : ['models/sh.rnnn', 'models/bd.rnnn', 'models/cb.rnnn', 'models/mp.rnnn'];

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    try {
      await stat(resolved);
    } catch {
      continue;
    }
    const works = await runFfmpeg([
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=48000',
      '-t', '0.2', '-af', `arnndn=m='${resolved.replace(/'/g, "\\'")}'`, '-f', 'null', '-',
    ]).then(() => true).catch(() => false);
    if (works) {
      return { denoiser: { kind: 'rnnoise', modelPath: resolved }, note: `RNNoise (${candidate})` };
    }
    console.log(`${YELLOW}${candidate} is not a usable arnndn model; ignoring it.${RESET}`);
  }

  if (explicitModel) {
    throw new Error(
      `--rnnoise-model "${explicitModel}" could not be read or is not a valid arnndn model.`,
    );
  }
  return { denoiser: { kind: 'afftdn' }, note: 'afftdn (no RNNoise model found)' };
}

const FONT_CANDIDATES = [
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/System/Library/Fonts/Supplemental/Verdana.ttf',
  '/Library/Fonts/Arial.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
];

export type LabelEngine = 'image' | 'drawtext';

/**
 * What --labels settled on, decided before anything is downloaded.
 *
 * Checked this early because everything else optional here degrades safely --
 * a missing hardware encoder just means a slower render -- but a name silently
 * missing from a video you are about to publish is a different kind of
 * problem, and it is cheaper to find out now than after the encode.
 */
type LabelSetup =
  | { readonly engine: 'image'; readonly fontFile: string }
  | { readonly engine: 'drawtext'; readonly fontFile: string; readonly fontSize: number };

async function resolveLabels(engine: LabelEngine, explicit: string | null): Promise<LabelSetup> {
  if (engine === 'image') {
    const fontFile = explicit ?? BUNDLED_FONT;
    // Load it now. A font that cannot be parsed should say so before the
    // download, not forty minutes later with the tracks already encoded.
    useLabelFont(fontFile);
    return { engine: 'image', fontFile };
  }
  return resolveDrawtextFont(explicit);
}

/** Find a font and prove drawtext can actually use it. */
async function resolveDrawtextFont(explicit: string | null): Promise<LabelSetup> {
  const candidates = explicit ? [explicit] : [BUNDLED_FONT, ...FONT_CANDIDATES];
  for (const candidate of candidates) {
    try {
      await stat(candidate);
    } catch {
      continue;
    }
    const works = await runFfmpeg([
      '-f', 'lavfi', '-i', 'color=c=black:s=320x80:r=5', '-t', '0.2',
      '-vf', `drawtext=fontfile='${candidate.replace(/'/g, "\\'")}':text='x':fontsize=24:fontcolor=white`,
      '-f', 'null', '-',
    ]).then(() => true).catch(() => false);
    if (works) return { engine: 'drawtext', fontFile: candidate, fontSize: 36 };
  }

  const hasDrawtext = await ffmpegFilters()
    .then((list) => / drawtext /.test(list))
    .catch(() => false);
  if (!hasDrawtext) {
    throw new Error(
      '--labels-engine drawtext needs ffmpeg\'s drawtext filter, and this build does not ' +
        'have it (it was compiled without freetype).\n' +
        'Either drop --labels-engine drawtext to draw the labels here instead, which ' +
        'works on any build,\n' +
        'or install a full ffmpeg with:  brew install ffmpeg',
    );
  }
  throw new Error(
    `--labels-engine drawtext could not find a usable font. Tried: ${candidates.join(', ')}.\n` +
      'Point at one with --label-font /path/to/Font.ttf',
  );
}

/**
 * Draw the name labels, now that the tiles and their sizes are known.
 *
 * Deferred to here because a label's pixel size depends on the name in it, and
 * its position depends on the grid shape -- neither of which is known until
 * every track has been rendered and counted.
 */
async function drawLabels(
  setup: LabelSetup,
  tiles: readonly GridTile[],
  geometry: RenderGeometry,
  style: FrameStyle | undefined,
  outDir: string,
): Promise<LabelStyle> {
  if (setup.engine === 'drawtext') {
    return { engine: 'drawtext', fontFile: setup.fontFile, fontSize: setup.fontSize };
  }
  const appearance = scaleAppearance(LABEL_APPEARANCE, geometry.height);
  const boxes = cellBoxes(tiles.length, geometry, style?.cellPadding ?? 0);
  const dir = path.join(outDir, 'labels');
  await mkdir(dir, { recursive: true });

  const images = await Promise.all(
    tiles.map((tile, index) =>
      renderLabelPng({
        text: tile.displayName ?? tile.slug,
        outPath: path.join(dir, `${tile.slug}.png`),
        tileWidth: boxes[index]?.width ?? geometry.width,
        frameHeight: geometry.height,
        fontFile: setup.fontFile,
      }),
    ),
  );
  return { engine: 'image', images, inset: appearance.inset };
}

/**
 * The name labels already placed on the frame, as rectangles.
 *
 * Captions are kept clear of these. Placed from the same `tileRects` the
 * overlay arguments use, by the same `labelPlacement` call, rather than being
 * passed along from drawLabels, so the two can never describe different
 * frames: if a label moves, the caption band moves with it.
 */
function labelBoxesOf(
  labels: LabelStyle | undefined,
  tileBoxes: readonly CellBox[],
): LabelBox[] {
  if (labels?.engine !== 'image') return [];
  const placed: LabelBox[] = [];
  tileBoxes.forEach((box, index) => {
    const image = labels.images[index];
    if (!image) return;
    const at = labelPlacement(box, image, labels.inset);
    placed.push({ x: at.x, y: at.y, width: image.width, height: image.height });
  });
  return placed;
}

export interface CaptionBuild {
  readonly track: { readonly concatList: string; readonly x: number; readonly y: number };
  readonly cues: readonly CaptionCue[];
  readonly files: readonly string[];
  readonly language: string;
  readonly transcribedSeconds: number;
  readonly cachedTracks: number;
  readonly bleedDropped: number;
  readonly overlapsResolved: number;
  readonly loopsDropped: number;
  readonly silentDropped: number;
  readonly unsureDropped: number;
  readonly unresolved: number;
  readonly scores: readonly TrackBleedScore[];
  readonly shrunkCues: number;
  /** What was asked for, and where the band ended up. */
  readonly requested: CaptionPosition;
  readonly placement: string;
  readonly bandOverTile: boolean;
  /** Tracks whisper returned unformatted, which were given sentence case here. */
  readonly restyled: number;
}

/**
 * Transcribe everybody, merge them into one caption track, and write it out.
 *
 * Order matters here and is not obvious. Transcription happens per person on
 * their OWN track, which is what makes attribution free -- there is no speaker
 * diarisation to get wrong, because each file contains one person by
 * construction. The price is that each file also contains everybody else,
 * quietly, through the microphone; so bleed is resolved after transcription
 * and before cues are built, since a word removed afterwards would leave a
 * hole in a line that had already been wrapped around it.
 */
async function buildCaptions(params: {
  readonly tiles: readonly GridTile[];
  readonly participants: readonly { readonly slug: string; readonly displayName: string; readonly participantUid: string }[];
  readonly outDir: string;
  readonly geometry: RenderGeometry;
  readonly settings: CaptionSettings;
  readonly options: Options;
  readonly durationMs: number;
  readonly labelBoxes: readonly LabelBox[];
  /** Where the pictures actually are, which is what `auto` placement reads. */
  readonly tileBoxes: readonly CellBox[];
  readonly enhanced: boolean;
  readonly sessionId: string;
  readonly edits: TranscriptEdits;
}): Promise<CaptionBuild> {
  const model = findModel(params.options.captionModel);
  if (!(await modelInstalled(model))) {
    throw new Error(
      `The whisper model "${model.id}" is not installed.\n` +
        `Expected it at ${modelPath(model)} (about ${formatBytes(model.approxBytes)}).\n` +
        'Install it with:  npm run captions:model -- ' + model.id,
    );
  }

  const binary = whisperBinary(params.options.whisper);
  const version = await whisperVersion(binary);
  console.log(
    `${DIM}captions: ${model.id} via ${binary} (${version}), ` +
      `language ${params.options.captionLanguage}${RESET}`,
  );

  const workDir = path.join(params.outDir, 'captions');
  const cacheDir = path.join(params.outDir, 'transcripts');
  await mkdir(workDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  const transcripts: SpeakerTranscript[] = [];
  const envelopes = new Map<string, SpeechEnvelope>();
  let transcribedSeconds = 0;
  let cachedTracks = 0;
  let loopsDropped = 0;
  let silentDropped = 0;
  let unsureDropped = 0;
  let restyled = 0;
  let language = params.options.captionLanguage;

  // --bleed-source accepts a name or a slug, like --focus does, because a slug
  // is not what anybody reads off the report.
  const declaredBleedSources = new Set<string>();
  for (const wanted of params.options.bleedSources) {
    const match = params.participants.find(
      (person) =>
        person.slug === wanted ||
        person.displayName.toLowerCase() === wanted.toLowerCase() ||
        slugify(person.displayName) === slugify(wanted),
    );
    if (!match) {
      throw new Error(
        `--bleed-source "${wanted}" matches nobody in this session. ` +
          `Known: ${params.participants.map((person) => person.slug).join(', ')}`,
      );
    }
    declaredBleedSources.add(match.slug);
  }
  if (declaredBleedSources.size > 0) {
    console.log(
      `${YELLOW}declared bleed source(s): ${[...declaredBleedSources].join(', ')}` +
        ` — these lose every contested phrase${RESET}`,
    );
  }

  for (const participant of params.participants) {
    // The enhanced track when there is one: it is the same audio with the
    // room taken off it, which is easier to transcribe as well as to listen
    // to. The raw track is the fallback when --enhance off was asked for.
    const source = path.join(
      params.outDir,
      'tracks',
      params.enhanced ? `${participant.slug}.enhanced.wav` : `${participant.slug}.wav`,
    );
    const prepared = path.join(workDir, `${participant.slug}.16k.wav`);
    await runFfmpeg(whisperInputArgs(source, prepared), {
      label: `preparing ${participant.slug} for transcription`,
      verbose: params.options.verbose,
    });

    // Measured on the RAW track, not the enhanced one. The enhanced tracks
    // have each been normalised to -16 LUFS, which is precisely the
    // information needed here destroyed: after normalisation the levels say
    // what the normaliser did. 10 ms frames because these are cross-correlated
    // to find a call latency measured in tens of milliseconds.
    const rawWav = path.join(params.outDir, 'tracks', `${participant.slug}.wav`);
    const envelope = await measureEnvelope(rawWav, 10);
    envelopes.set(participant.slug, envelope);

    process.stdout.write(`${DIM}transcribing ${participant.slug}${RESET}\n`);
    const started = Date.now();
    const result = await transcribeTrack({
      wav: prepared,
      trackId: participant.slug,
      model,
      language: params.options.captionLanguage,
      binary,
      cacheDir,
      stylePrompt: STYLE_PROMPT,
      onLog: params.options.verbose ? (line) => console.log(`${DIM}  ${line}${RESET}`) : undefined,
    });
    if (result.cached) cachedTracks += 1;
    else transcribedSeconds += (Date.now() - started) / 1000;
    if (result.language !== 'unknown') language = result.language;

    const cleaned = dropRepeatLoops(result.words);
    loopsDropped += cleaned.dropped;

    // Every speaker reads the same way, whatever whisper felt like doing on
    // this one track. STYLE_PROMPT makes this a no-op on a fresh transcript;
    // it is here for the ones it cannot reach — a cached transcript from
    // before the prompt, a different model, a build without the flag.
    const styled = normaliseTranscriptStyle(
      {
        participantUid: participant.participantUid,
        slug: participant.slug,
        displayName: participant.displayName,
        language: result.language,
        words: cleaned.words,
      },
      CAPTION_LIMITS,
    );
    if (styled.changed > 0) {
      restyled += 1;
      console.log(
        `${YELLOW}  ${participant.slug}: came back without sentence case or punctuation; ` +
          `${styled.changed} word(s) given it here${RESET}`,
      );
    }

    console.log(
      `${DIM}  ${participant.slug}: ${cleaned.words.length} words` +
        `${result.cached ? ' (cached)' : ''}` +
        `${cleaned.dropped > 0 ? `, dropped ${cleaned.dropped} looped` : ''}` +
        `, speech level ${envelope.medianSpeechDb.toFixed(1)} dBFS${RESET}`,
    );

    transcripts.push(styled.speaker);
  }

  // Pairwise lag modes, measured once per pair over the whole session. This is
  // the signal that decides attribution; see estimateLagModes for why one lag
  // measurement cannot and two can.
  const modeCache = new Map<string, LagModes | null>();
  const pairKey = (a: string, b: string): string => `${a}|${b}`;
  for (let x = 0; x < transcripts.length; x += 1) {
    for (let y = x + 1; y < transcripts.length; y += 1) {
      const a = transcripts[x]?.slug;
      const b = transcripts[y]?.slug;
      const envA = a ? envelopes.get(a) : undefined;
      const envB = b ? envelopes.get(b) : undefined;
      if (!a || !b || !envA || !envB) continue;
      const samples = sampleLags(envA, envB);
      const modes = estimateLagModes(samples.map((entry) => entry.lagMs));
      modeCache.set(pairKey(a, b), modes);
      console.log(
        `${DIM}  lag ${a} vs ${b}: ${samples.length} correlated window(s)` +
          (modes
            ? `, modes ${Math.round(modes.sourceFirstMs)}ms / ${Math.round(modes.sourceSecondMs)}ms` +
              ` (separation ${Math.round(modes.separationMs)}ms)`
            : ', no usable separation — timing cannot decide for this pair') +
          `${RESET}`,
      );
    }
  }

  const evidence = {
    lagFor: (a: string, b: string, startMs: number, endMs: number) => {
      const envA = envelopes.get(a);
      const envB = envelopes.get(b);
      if (!envA || !envB) return null;
      return crossCorrelate(
        framesBetween(envA, startMs, endMs),
        framesBetween(envB, startMs, endMs),
        600,
        envA.frameMs,
      );
    },
    modesFor: (a: string, b: string) => modeCache.get(pairKey(a, b)) ?? null,
    rawLevelDb: (slug: string, startMs: number, endMs: number) => {
      const envelope = envelopes.get(slug);
      return envelope ? windowLevelDb(envelope, startMs, endMs) : null;
    },
    speechLevelDb: (slug: string) => envelopes.get(slug)?.medianSpeechDb ?? null,
    bleedSources: declaredBleedSources,
  };

  // Hallucinations first: a word invented over silence is nobody's speech, and
  // letting it reach the bleed stage invites it to be matched against a real
  // word on another track and used as evidence about who was talking.
  const cleanedTranscripts = transcripts.map((speaker) => {
    const filtered = dropSilentWords(speaker, evidence);
    if (filtered.droppedSilent > 0 || filtered.droppedUnsure > 0) {
      console.log(
        `${DIM}  ${speaker.slug}: dropped ${filtered.droppedSilent} word(s) in its own silence` +
          `${filtered.droppedUnsure > 0 ? `, ${filtered.droppedUnsure} low-confidence` : ''}${RESET}`,
      );
    }
    silentDropped += filtered.droppedSilent;
    unsureDropped += filtered.droppedUnsure;
    return { ...speaker, words: filtered.words };
  });

  const energy = makeEnergyLookup(envelopes);
  const deduped = resolveBleed(cleanedTranscripts, evidence);
  for (const drop of deduped.dropped) {
    console.log(
      `${DIM}  bleed: "${drop.text.slice(0, 48)}" at ${formatMs(drop.startMs)} ` +
        `→ ${drop.keptSlug}, not ${drop.slug} [${drop.reason}: ${drop.detail}]${RESET}`,
    );
  }
  for (const open of deduped.unresolved) {
    console.log(
      `${YELLOW}  no clear owner: "${open.text.slice(0, 48)}" at ${formatMs(open.startMs)} ` +
        `(${open.slugs.join(' / ')}) — ${open.why}${RESET}`,
    );
  }

  // The host's corrections, applied per speaker and BEFORE the merge, so the
  // per-person .srt carries the same words the burn-in does. Keys are
  // (slug, startMs) and merging changes neither, so a key taken from the
  // merged list the settings page shows still matches a cue here.
  const built = deduped.speakers.map((speaker) => buildCues(speaker, CAPTION_LIMITS));
  const edited = built.map((cues) => applyTranscriptEdits(cues, params.edits, CAPTION_LIMITS));
  const perSpeaker = edited.map((entry) => entry.cues);
  const corrected = edited.reduce((sum, entry) => sum + entry.corrected, 0);
  const removedByHost = edited.reduce((sum, entry) => sum + entry.removed, 0);
  const stale = edited.flatMap((entry) => entry.stale);
  if (corrected > 0 || removedByHost > 0) {
    console.log(
      `${GREEN}  transcript: ${corrected} cue(s) corrected, ` +
        `${removedByHost} removed, as saved on the settings page${RESET}`,
    );
  }
  if (stale.length > 0) {
    // Named rather than applied to whatever is nearest: the transcript was
    // rebuilt (a different --enhance or model moves every start time), so these
    // corrections no longer point at a cue that exists.
    console.log(
      `${YELLOW}  transcript: ${stale.length} correction(s) no longer match any cue ` +
        `and were NOT applied — the transcript was rebuilt since they were saved.${RESET}`,
    );
  }
  const merged = mergeCues(perSpeaker, energy, CAPTION_LIMITS);

  const metrics = captionMetrics(params.geometry, params.settings.size);
  const band = captionBand(params.geometry, metrics, CAPTION_LIMITS.maxLines, {
    labelBoxes: params.labelBoxes,
    tileBoxes: params.tileBoxes,
    position: params.settings.position,
  });
  console.log(
    `${DIM}  caption band: ${params.settings.position} → ${band.placement}, ` +
      `y=${band.y}..${band.y + band.height}` +
      `${bandIntersects(band, params.tileBoxes) ? ' — OVER a tile' : ', clear of every tile'}` +
      `${RESET}`,
  );

  const drawn = await drawCaptions(merged.cues, {
    directory: workDir,
    band,
    metrics,
    speakerNames: params.settings.speakerNames,
  });

  const entries = captionTimeline(
    merged.cues,
    drawn.paths,
    drawn.transparentPath,
    params.durationMs,
  );
  const concatList = path.join(workDir, 'captions.txt');
  await writeFile(concatList, captionConcatList(entries), 'utf8');

  // The sidecar files, which are the point of the feature as much as the
  // burned-in version: one of each for the session, one .srt per person so a
  // single speaker can be dropped onto their own clip in an editor.
  const files: string[] = [];
  const subtitleOptions = { speakerNames: params.settings.speakerNames };
  const srtPath = path.join(params.outDir, 'captions.srt');
  const vttPath = path.join(params.outDir, 'captions.vtt');
  await writeFile(srtPath, toSrt(merged.cues, subtitleOptions), 'utf8');
  await writeFile(vttPath, toVtt(merged.cues, subtitleOptions), 'utf8');
  files.push(srtPath, vttPath);

  for (const [index, speaker] of deduped.speakers.entries()) {
    const cues = perSpeaker[index] ?? [];
    const perPath = path.join(params.outDir, 'captions', `${speaker.slug}.srt`);
    await writeFile(perPath, toSrt(cues, { speakerNames: false }), 'utf8');
    files.push(perPath);
  }

  // Publish what actually ends up on screen, so the settings page edits the
  // same list the viewer sees. Per-person cues the merge dropped are left out:
  // nobody can usefully correct a caption that is not shown, and their words
  // are still in that person's own .srt.
  try {
    const result = await publishTranscript(params.sessionId, cueRecordsOf(merged.cues));
    console.log(
      `${DIM}  transcript: published ${result.written} cue(s) ` +
        `(${(result.bytes / 1000).toFixed(0)} kB) for editing at ` +
        `/sessions/${params.sessionId}/settings${RESET}`,
    );
  } catch (error) {
    // Publishing is a convenience for the NEXT render. The captions for this
    // one are already written, so this must not take the render down.
    console.log(
      `${YELLOW}  transcript: could not publish the cue list for editing: ` +
        `${error instanceof Error ? error.message : String(error)}${RESET}`,
    );
  }

  console.log(
    `${GREEN}captions: ${merged.cues.length} cue(s)${RESET} ${DIM}` +
      `${deduped.dropped.length} bleed run(s) reattributed, ` +
      `${deduped.unresolved.length} settled without direct evidence, ` +
      `${merged.resolutions.length} simultaneous cue(s) dropped for the band, `+
      `band ${band.placement} at y=${band.y}${RESET}`,
  );
  for (const score of deduped.scores) {
    if (!score.likelyNoHeadphones) continue;
    console.log(
      `${YELLOW}  ${score.slug} likely was NOT wearing headphones${RESET} ${DIM}` +
        `(${(score.bleedShare * 100).toFixed(1)}% of its words belonged to someone else, ` +
        `judged the copy ${score.timesCopy}× vs source ${score.timesSource}×). ` +
        `--bleed-source ${score.slug} makes that decisive.${RESET}`,
    );
  }

  return {
    track: { concatList, x: band.x, y: band.y },
    cues: merged.cues,
    files,
    language,
    transcribedSeconds,
    cachedTracks,
    bleedDropped: deduped.dropped.length,
    overlapsResolved: merged.resolutions.length,
    loopsDropped,
    silentDropped,
    unsureDropped,
    unresolved: deduped.unresolved.length,
    requested: params.settings.position,
    placement: band.placement,
    bandOverTile: bandIntersects(band, params.tileBoxes),
    restyled,
    scores: deduped.scores,
    shrunkCues: drawn.shrunk,
  };
}

/**
 * A one-line summary of what this build can do.
 *
 * Printed every run because the three optional features here all depend on how
 * ffmpeg was compiled, and "which ffmpeg am I actually running" is the first
 * question when one of them is missing.
 */
async function describeFfmpeg(): Promise<string> {
  let version = 'unknown version';
  let filters = '';
  try {
    version = (await ffmpegVersion()).split('\n')[0]?.replace(/^ffmpeg version /, '') ?? version;
    filters = await ffmpegFilters();
  } catch (cause) {
    return cause instanceof Error ? cause.message : String(cause);
  }
  const has = (name: string): string => (filters.includes(` ${name} `) ? name : `no ${name}`);
  return `${version.split(' ')[0]} · ${has('drawtext')} · ${has('arnndn')} · ${has('loudnorm')}`;
}

function ffmpegVersion(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBinary(), ['-hide_banner', '-version']);
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.on('error', (cause: NodeJS.ErrnoException) => {
      reject(
        cause.code === 'ENOENT'
          ? new FfmpegMissingError(
              `${ffmpegBinary()} could not be run. Install ffmpeg, or point at one with --ffmpeg.`,
            )
          : cause,
      );
    });
    child.on('close', () => resolve(stdout));
  });
}

function ffmpegFilters(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBinary(), ['-hide_banner', '-filters']);
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', () => resolve(stdout));
  });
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
    const child = spawn(ffmpegBinary(), ['-hide_banner', '-encoders']);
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
  options: GridOptions = {},
): Promise<string> {
  const final = path.join(outDir, 'final.mp4');
  await runFfmpeg(gridArgs(tiles, durationMs, final, geometry, options), {
    label: 'rendering the grid',
    verbose,
  });
  return final;
}

/**
 * Enhance one track: measure, then apply.
 *
 * Writes a new file beside the raw one and never touches the raw one. That is
 * the contract for everything in this step — the unprocessed wav stays the
 * reference, because noise reduction and compression are judgement calls and a
 * judgement call should never be the only copy.
 */
/**
 * Scan a written track for clipping, by decoding it rather than trusting a
 * number measured in a browser three hours earlier.
 *
 * ffmpeg decodes to raw mono s16 on stdout and the samples are scanned as
 * they arrive, so a sixty-minute track costs no more memory than a short one.
 */
async function scanClipping(wav: string, sampleRate = 48_000): Promise<ClipSummary> {
  const tracker = new ClipTracker(sampleRate);
  const child = spawn(
    ffmpegBinary(),
    ['-v', 'error', '-i', wav, '-f', 's16le', '-ac', '1', '-ar', String(sampleRate), '-'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let leftover: Buffer = Buffer.alloc(0);
  child.stdout.on('data', (chunk: Buffer) => {
    const buffer = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
    // A 16-bit sample can straddle two chunks; carry the odd byte over.
    const usable = buffer.length - (buffer.length % 2);
    for (let offset = 0; offset < usable; offset += 2) {
      tracker.add(buffer.readInt16LE(offset) / 32_768);
    }
    leftover = usable === buffer.length ? Buffer.alloc(0) : buffer.subarray(usable);
  });

  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  await new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`scanning ${path.basename(wav)}: ${stderr}`)),
    );
  });

  return tracker.summary();
}

/** SHA-256 of a file, streamed so a 300 MB recording never lands in memory. */
async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * Stop if two tracks resolved to the same source.
 *
 * This is the check that would have caught the display-name collision on the
 * day it was introduced instead of two sessions later. It fires on two
 * different conditions because they fail differently: two track ids pointing
 * at one PATH is a bug in this script, while two different paths holding
 * identical BYTES means the same recording reached R2 under two track ids.
 * Neither should ever produce a grid, because in both cases somebody's camera
 * is missing from a video that looks complete.
 */
function assertDistinctSources(
  files: ReadonlyMap<string, string>,
  hashes: ReadonlyMap<string, string>,
  tracks: readonly RecordingTrack[],
): void {
  const describe = (trackId: string): string => {
    const track = tracks.find((candidate) => candidate.id === trackId);
    return track ? `${track.displayName} (${track.id}, ${track.r2Key})` : trackId;
  };

  const byPath = new Map<string, string[]>();
  for (const [trackId, file] of files) {
    byPath.set(file, [...(byPath.get(file) ?? []), trackId]);
  }
  for (const [file, ids] of byPath) {
    if (ids.length > 1) {
      throw new Error(
        `${ids.length} tracks all point at ${path.basename(file)}:\n` +
          ids.map((id) => `  ${describe(id)}`).join('\n') +
          '\nThey would all render the same person. This is a bug in the render script.',
      );
    }
  }

  const byHash = new Map<string, string[]>();
  for (const [trackId, digest] of hashes) {
    if (!files.has(trackId)) continue;
    byHash.set(digest, [...(byHash.get(digest) ?? []), trackId]);
  }
  for (const [digest, ids] of byHash) {
    if (ids.length > 1) {
      throw new Error(
        `${ids.length} tracks downloaded byte-for-byte identical files ` +
          `(sha256 ${digest.slice(0, 16)}):\n` +
          ids.map((id) => `  ${describe(id)}`).join('\n') +
          '\nTwo cameras cannot produce the same bytes, so the same recording ' +
          'reached R2 under two track ids and one person is missing from this session.',
      );
    }
  }
}

/** What the enhancer did to one track, for the report. */
export interface EnhanceResult {
  readonly verdict: GainVerdict;
  /** Loudness of the speech alone, or null if none was found. */
  readonly speechLufs: number | null;
  readonly gainDb: number;
  readonly wantedDb: number;
  readonly speech: SpeechReport;
}

async function enhanceTrack(
  rawWav: string,
  output: string,
  level: EnhanceLevel,
  denoiser: Denoiser,
  lufs: number,
  durationSeconds: number,
  maxGainDb: number,
  gateThresholdDb: number,
  verbose: boolean,
): Promise<EnhanceResult> {
  const target = { ...DEFAULT_LOUDNESS, i: lufs };

  // One measuring pass, gated to speech. silencedetect rides along in the
  // same chain and logs what it skipped, so the speech duration comes back
  // without a second trip through the audio.
  const measureStages = enhanceStages({
    level,
    denoiser,
    target,
    measuring: true,
    gateToSpeech: true,
    gateThresholdDb,
  });
  const stderr = await runFfmpegCapture(enhancePassArgs(rawWav, measureStages, null), {
    label: `measuring ${path.basename(rawWav)}`,
  });

  const speech = speechReport(stderr, durationSeconds);
  const decision = decideGain(target, parseLoudnormJson(stderr), maxGainDb);

  const applyStages = enhanceStages({
    level,
    denoiser,
    target,
    measured: decision.measured,
    // Nothing to normalise towards. Clean the track up and leave its level
    // exactly where it was recorded.
    skipLoudness: decision.verdict === 'no-speech',
    // Capped: lift by a known amount rather than towards the target, because
    // loudnorm cannot be told to stop short of it.
    fixedGainDb: decision.verdict === 'capped' ? decision.gainDb : undefined,
  });
  await runFfmpegCapture(enhancePassArgs(rawWav, applyStages, output), {
    label: `enhancing ${path.basename(rawWav)}`,
    verbose,
  });

  return {
    verdict: decision.verdict,
    speechLufs: decision.speechLufs,
    gainDb: decision.gainDb,
    wantedDb: decision.wantedDb,
    speech,
  };
}

/**
 * What the recorded audio actually contains, which outranks what the browser
 * reported about it.
 *
 * The browser figure is kept in view rather than dropped, because when the
 * two disagree badly that is itself worth knowing -- and it is what stops a
 * phantom reading from sending somebody to change settings that were fine.
 */
function clippingLines(clip: ClipSummary, reportedDb: number | null): string[] {
  const lines: string[] = [];
  const peak = Number.isFinite(clip.peakDb) ? `${clip.peakDb.toFixed(1)} dBFS` : 'silence';
  const headroom = Number.isFinite(clip.peakDb) ? ` (${(-clip.peakDb).toFixed(1)} dB of headroom)` : '';

  if (clip.verdict === 'none') {
    lines.push(`  recorded audio peaks at ${peak}${headroom}, nothing clipped`);
    if (reportedDb !== null && trackIsClipped(reportedDb)) {
      lines.push(
        `  *** NOTE: the browser reported ${reportedDb.toFixed(1)} dBFS but the recording ` +
          `peaks at ${peak} and has no saturated samples.`,
        '      Trust the recording. Do not change your input level on the strength of ' +
          'the browser figure.',
      );
    }
    return lines;
  }

  const share = ((clip.clippedSamples / Math.max(1, clip.totalSamples)) * 100).toFixed(4);
  const label = clip.verdict === 'sustained' ? '*** CLIPPED TRACK' : '*** CLIPPING';
  lines.push(
    `${label}: ${clip.clippedSamples} saturated samples (${share}% of the track) in ` +
      `${clip.events.length} event(s); recorded peak ${peak}.`,
  );

  // Where they are, so it can be listened to rather than guessed about.
  const worst = [...clip.events]
    .sort((a, b) => b.samples - a.samples)
    .slice(0, 6);
  for (const event of worst) {
    const { atSeconds, durationMs } = eventSeconds(event, clip.sampleRate);
    lines.push(
      `      ${formatMs(atSeconds * 1000)} for ${durationMs.toFixed(1)}ms ` +
        `(${event.samples} samples)`,
    );
  }
  if (clip.events.length > worst.length) {
    lines.push(`      ... and ${clip.events.length - worst.length} more`);
  }

  if (clip.verdict === 'isolated') {
    lines.push(
      '      Isolated, and short. This reads as a knock, a cough or the microphone ' +
        'being handled, not as a level that needs changing.',
    );
  } else if (clip.verdict === 'occasional') {
    lines.push(
      '      Occasional. Worth a few dB off the input if it happens again next time.',
    );
  } else {
    lines.push(
      `      Sustained, longest ${clip.longestEventMs.toFixed(0)}ms. The input level was ` +
        'too high; this cannot be repaired afterwards.',
    );
  }
  return lines;
}

/** One line for the console, while the render runs. */
function describeEnhancement(result: EnhanceResult): string {
  const speech = `${result.speech.speechSeconds.toFixed(1)}s speech`;
  switch (result.verdict) {
    case 'no-speech':
      return `no speech found, level left alone (${speech})`;
    case 'capped':
      return (
        `speech at ${result.speechLufs?.toFixed(2)} LUFS, ` +
        `gain CAPPED at +${result.gainDb.toFixed(1)} dB of +${result.wantedDb.toFixed(1)} ` +
        `(${speech})`
      );
    default:
      return (
        `speech at ${result.speechLufs?.toFixed(2)} LUFS, ` +
        `+${result.gainDb.toFixed(1)} dB (${speech})`
      );
  }
}

/**
 * What the enhancer did, for the report.
 *
 * Both unusual outcomes get a *** marker, because both mean the track in
 * final.mp4 is not where the loudness target says it should be, and finding
 * that out by ear halfway through an edit is expensive.
 */
function enhancementLines(result: EnhanceResult): string[] {
  const lines: string[] = [];
  const share = (result.speech.fraction * 100).toFixed(1);
  const speech = `${formatMs(result.speech.speechSeconds * 1000)} of speech (${share}% of the track)`;

  switch (result.verdict) {
    case 'no-speech':
      lines.push(
        `  *** NO SPEECH DETECTED above ${SPEECH_GATE.thresholdDb} dBFS. The track was cleaned ` +
          'but NOT normalised: it stays at the level it was recorded.',
        '      Normalising room noise to the speech target is how a silent participant ' +
          'ends up louder than the people who spoke.',
        `      If they did speak and were simply very quiet, re-run with ` +
          `--speech-gate ${SPEECH_GATE.thresholdDb - 15}.`,
      );
      break;
    case 'capped':
      lines.push(
        `  *** GAIN CAPPED: speech measured ${result.speechLufs?.toFixed(1)} LUFS and wanted ` +
          `+${result.wantedDb.toFixed(1)} dB; applied +${result.gainDb.toFixed(1)} dB.`,
        `      This track is about ${(result.wantedDb - result.gainDb).toFixed(1)} dB below ` +
          'the others in the mix. Raise it by hand if the voice is clean enough to take it.',
        `      ${speech}`,
      );
      break;
    default:
      lines.push(
        `  speech at ${result.speechLufs?.toFixed(1)} LUFS, lifted +${result.gainDb.toFixed(1)} dB · ${speech}`,
      );
      break;
  }

  if (result.verdict !== 'no-speech' && result.speech.little) {
    lines.push(
      `  *** LITTLE SPEECH: only ${formatMs(result.speech.speechSeconds * 1000)} of this track ` +
        'is above the gate, so its level was set from very little evidence.',
    );
  }
  return lines;
}

function buildReport(
  plan: RenderPlan,
  originServer: number,
  rendered: readonly string[],
  sizes: ReadonlyMap<string, number>,
  canvases: ReadonlyMap<string, { width: number; height: number }> = new Map(),
  sample: { readonly startMs: number; readonly sessionMs: number } | null = null,
  enhancement: ReadonlyMap<string, EnhanceResult> = new Map(),
  sources: ReadonlyMap<string, { readonly r2Key: string; readonly sha256: string }> = new Map(),
  clipping: ReadonlyMap<string, ClipSummary> = new Map(),
  settings: RenderSettings | null = null,
  captions: CaptionBuild | null = null,
): string {
  const lines: string[] = [];
  lines.push(`Session ${plan.sessionId}`);
  lines.push(`Zero point (server time): ${new Date(originServer).toISOString()}`);
  lines.push(
    sample
      ? `Length: ${formatMs(plan.durationMs)}  (SAMPLE, taken ${formatMs(sample.startMs)} into ` +
          `a ${formatMs(sample.sessionMs)} session -- not the full render)`
      : `Length: ${formatMs(plan.durationMs)}`,
  );
  lines.push(`Participants: ${plan.participants.length}`);
  // What the grid was built from, written down because "which settings made
  // this file" is the first question when comparing two renders of the same
  // session, and a shell history does not answer it once the settings live on
  // the session rather than in the command.
  if (settings) {
    lines.push(`Look: ${describeSettings(settings)}`);
    if (settings.composition !== 'grid') {
      const focused = settings.focusParticipantUid
        ? plan.participants.find(
            (participant) => participant.participantUid === settings.focusParticipantUid,
          )
        : plan.participants[0];
      lines.push(`Large tile: ${focused?.displayName ?? 'the first person'}`);
    }
  }
  if (captions) {
    lines.push(
      `Captions: ${captions.cues.length} cues, language ${captions.language}` +
        `, ${captions.cachedTracks} track(s) from cache`,
    );
    lines.push(
      `  placed ${captions.requested} → ${captions.placement}` +
        (captions.bandOverTile
          ? ' — the frame had no clear space, so the band sits over a tile'
          : ', clear of every tile'),
    );
    if (captions.restyled > 0) {
      lines.push(
        `  ${captions.restyled} track(s) came back from whisper without sentence case or`,
      );
      lines.push(
        '  punctuation and were given it here, so every speaker reads the same way.',
      );
    }
    // Written down because these are judgements the render made on your behalf
    // and will not make the same way next time if the audio changes.
    lines.push(
      `  removed ${captions.bleedDropped} bleed run(s), ` +
        `${captions.unresolved} of them settled by track record or by who had it first, ` +
        `and dropped ${captions.overlapsResolved} cue(s) that collided with a cue carrying more speech`,
    );
    lines.push(
      '  A dropped cue is off the SCREEN only — captions.srt and every per-person',
    );
    lines.push(
      '  .srt still carry its words, because the band holds two lines and a cue may',
    );
    lines.push(
      "  not be shown for less time than its words take to say.",
    );
    lines.push(
      `  dropped ${captions.loopsDropped} looped word(s), ` +
        `${captions.silentDropped} word(s) in a track's own silence, ` +
        `${captions.unsureDropped} low-confidence` +
        (captions.shrunkCues > 0 ? `; shrank ${captions.shrunkCues} cue(s) to fit` : ''),
    );
    lines.push('');
    // Per track, because "whose microphone was hearing the call" is the
    // question behind every caption that ends up on the wrong person, and it
    // is a fact about the room that no amount of arithmetic can settle on its
    // own. Printed whether or not anything was dropped.
    lines.push('Microphones');
    for (const score of captions.scores) {
      lines.push(
        `  ${score.slug}  ${score.words} words, ` +
          `${score.wordsLostToBleed} reattributed (${(score.bleedShare * 100).toFixed(1)}%), ` +
          `judged the copy ${score.timesCopy}× and the source ${score.timesSource}×` +
          (score.peakCorrelation !== null
            ? `, peak correlation with another track ${score.peakCorrelation.toFixed(2)}`
            : ', never correlated with another track') +
          (score.wordsInSilence > 0 ? `, ${score.wordsInSilence} word(s) in its own silence` : ''),
      );
      if (score.likelyNoHeadphones) {
        lines.push(
          `    LIKELY NOT WEARING HEADPHONES — this microphone picked up the call. ` +
            `Re-render with --bleed-source ${score.slug} to hand every contested ` +
            `phrase to whoever else was speaking.`,
        );
      }
    }
  }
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
    if (participant.micPeakDb === null) {
      lines.push('  microphone level: not measured (recorded before levels were tracked)');
    } else if (trackIsClipped(participant.micPeakDb)) {
      lines.push(
        `  microphone reported ${participant.micPeakDb.toFixed(1)} dBFS in the browser, ` +
          'at or above full scale',
      );
    } else if (trackIsQuiet(participant.micPeakDb)) {
      lines.push(
        `  *** QUIET TRACK: microphone peaked at ${participant.micPeakDb.toFixed(1)} dBFS, ` +
          `below ${QUIET_TRACK_PEAK_DB}. Reaching the loudness target means amplifying ` +
          'the room along with the voice.',
      );
    } else {
      lines.push(`  microphone peaked at ${participant.micPeakDb.toFixed(1)} dBFS`);
    }
    const clip = clipping.get(participant.slug);
    if (clip) lines.push(...clippingLines(clip, participant.micPeakDb));
    const enhanced = enhancement.get(participant.slug);
    if (enhanced) lines.push(...enhancementLines(enhanced));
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
        // The object this tile actually came from, and proof of what was in
        // it. Two participants showing the same sha256 means one of them is
        // missing from the render, however complete it looks.
        const source = sources.get(piece.trackId);
        if (source) {
          lines.push(`              from ${source.r2Key}`);
          lines.push(`              sha256 ${source.sha256}`);
        }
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

/**
 * Settle what this render should look like.
 *
 * Three sources, in order of increasing authority: this script's defaults,
 * what the settings page saved on the session, and the flags actually typed on
 * this command line. The third beats the second on purpose — the page is where
 * the decision is made and remembered, the command line is where it is
 * questioned, and a flag that could not override a saved setting would make
 * A/B-ing anything impossible.
 */
function effectiveSettings(
  options: Options,
  stored: RenderSettings | null,
): { settings: RenderSettings; sources: Map<keyof RenderSettings, 'default' | 'session' | 'flag'> } {
  const base = stored ?? DEFAULT_RENDER_SETTINGS;
  const origin = stored ? 'session' : 'default';
  const sources = new Map<keyof RenderSettings, 'default' | 'session' | 'flag'>();

  const pick = <K extends keyof RenderSettings>(
    key: K,
    flag: string,
    fromFlag: RenderSettings[K],
  ): RenderSettings[K] => {
    if (options.provided.has(flag)) {
      sources.set(key, 'flag');
      return fromFlag;
    }
    sources.set(key, origin);
    return base[key];
  };

  const backdropFromFlag: Backdrop =
    options.background === null
      ? { kind: 'none' }
      : isBackdropColour(options.background)
        ? { kind: 'colour', colour: options.background.toLowerCase() }
        // A path on the command line is used as given: not a preset, not an
        // uploaded asset, and deliberately not something the settings page can
        // ever produce, since it only exists on this machine.
        : { kind: 'file', path: options.background };

  // Captions are three flags over one stored object, so they cannot go
  // through `pick`: typing only --caption-size must change the size and leave
  // the saved on/off alone, and typing only --captions must turn them on at
  // the saved size.
  const captionFlags = ['captions', 'caption-size', 'caption-position', 'caption-names'];
  const captions: CaptionSettings = {
    enabled: options.provided.has('captions') ? options.captions : base.captions.enabled,
    speakerNames: options.provided.has('caption-names')
      ? options.captionNames
      : base.captions.speakerNames,
    size: options.provided.has('caption-size') ? options.captionSize : base.captions.size,
    position: options.provided.has('caption-position')
      ? options.captionPosition
      : base.captions.position,
  };

  const settings: RenderSettings = {
    composition: pick('composition', 'compose', options.composition),
    fit: pick('fit', 'layout', options.layout),
    labels: pick('labels', 'labels', options.labels),
    enhance: pick('enhance', 'enhance', options.enhance),
    cellPadding: pick('cellPadding', 'cell-padding', options.cellPadding),
    cornerRadius: pick('cornerRadius', 'corner-radius', options.cornerRadius),
    backdrop: pick('backdrop', 'background', backdropFromFlag),
    // --focus names a person, who has to be matched against this session's
    // participants; that happens once the timeline is built.
    focusParticipantUid: base.focusParticipantUid,
    captions,
  };
  sources.set('focusParticipantUid', origin);
  sources.set('captions', captionFlags.some((flag) => options.provided.has(flag)) ? 'flag' : origin);

  return { settings, sources };
}

/**
 * Turn a chosen backdrop into something ffmpeg can be handed.
 *
 * Returns a #rrggbb colour, a path on this machine, or null for no backdrop at
 * all. An uploaded image lives only in R2, so it is downloaded next to the
 * render's other working files — once per run, not once per tile.
 */
async function resolveBackdrop(
  backdrop: Backdrop,
  outDir: string,
): Promise<{ value: string | null; description: string }> {
  switch (backdrop.kind) {
    case 'none':
      return { value: null, description: 'none' };

    case 'colour':
      return { value: backdrop.colour, description: backdrop.colour };

    case 'file': {
      try {
        await stat(backdrop.path);
      } catch {
        throw new Error(
          `--background "${backdrop.path}" is neither a readable file nor a #rrggbb colour.`,
        );
      }
      return { value: backdrop.path, description: backdrop.path };
    }

    case 'preset': {
      const preset = findPreset(backdrop.id);
      if (!preset) {
        console.log(
          `${YELLOW}This session asks for backdrop preset "${backdrop.id}", which this build ` +
            `does not have. Rendering without a backdrop.${RESET}`,
        );
        return { value: null, description: `missing preset ${backdrop.id}` };
      }
      const file = path.resolve(presetPath(preset));
      try {
        await stat(file);
      } catch {
        throw new Error(
          `Backdrop preset "${preset.id}" should be at ${presetPath(preset)} and is not there.`,
        );
      }
      return { value: file, description: `preset ${preset.id}` };
    }

    case 'image': {
      const extension = path.extname(backdrop.r2Key) || '.jpg';
      const file = path.join(outDir, `backdrop-${backdrop.backdropId}${extension}`);
      try {
        await downloadObject(backdrop.r2Key, file);
      } catch (cause) {
        throw new Error(
          `This session's backdrop (${backdrop.r2Key}) could not be read from R2: ` +
            `${cause instanceof Error ? cause.message : String(cause)}\n` +
            'It may have been deleted from your backdrop library. Choose another on the ' +
            'settings page, or render with --no-background.',
        );
      }
      return { value: file, description: backdrop.r2Key };
    }
  }
}

/**
 * Match a --focus value against the people in this session.
 *
 * Accepts a uid, a slug or a display name, because at a terminal you have the
 * report in front of you and not a uid. Resolving to a uid here, rather than
 * carrying the name forward, is what keeps the rest of the pipeline free of
 * display names -- two people called the same thing would otherwise focus
 * whichever one happened to be first.
 */
function resolveFocus(
  value: string,
  participants: readonly { readonly participantUid: string; readonly slug: string; readonly displayName: string }[],
): string {
  const byUid = participants.find((person) => person.participantUid === value);
  if (byUid) return byUid.participantUid;

  const wanted = slugify(value);
  const matches = participants.filter((person) => person.slug === wanted);
  if (matches.length === 1 && matches[0]) return matches[0].participantUid;
  if (matches.length > 1) {
    throw new Error(
      `--focus "${value}" matches ${matches.length} people in this session. ` +
        `Use a uid instead: ${matches.map((person) => person.participantUid).join(', ')}`,
    );
  }
  const names = participants.map((person) => person.slug).sort().join(', ');
  throw new Error(`--focus "${value}" names nobody in this session. Names are: ${names}`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  // Before any other ffmpeg call. A shell with conda or another environment
  // manager active can put a different, usually minimal, ffmpeg first on PATH,
  // and the symptom is a filter mysteriously missing rather than anything that
  // names the binary. So it is chosen explicitly and printed.
  const chosen = resolveFfmpeg(options.ffmpegPath);
  useFfmpeg(chosen);
  const capabilities = await describeFfmpeg();
  console.log(
    `${DIM}ffmpeg: ${chosen.ffmpeg} (${chosen.reason})${RESET}\n` +
      `${DIM}        ${capabilities}${RESET}`,
  );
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

  console.log(`${BOLD}Session ${options.sessionId}${RESET}`);

  // The session is read before anything optional is resolved, because what is
  // optional now depends on it: whether labels get drawn, and which audio
  // chain to prove works, are the session's decisions unless a flag overrode
  // them.
  const { session, settingsProblems } = await loadSessionWithSettings(options.sessionId);
  const stored = options.ignoreSettings ? null : session.renderSettings;
  if (options.ignoreSettings && session.renderSettings) {
    console.log(`${YELLOW}--ignore-settings${RESET} ${DIM}this session's saved settings are being skipped${RESET}`);
  }
  for (const problem of settingsProblems) {
    console.log(`${YELLOW}saved settings:${RESET} ${problem}`);
  }
  const { settings, sources: settingSources } = effectiveSettings(options, stored);
  const fromFlags = [...settingSources.entries()]
    .filter(([, source]) => source === 'flag')
    .map(([key]) => String(key));
  console.log(
    `${DIM}settings: ${describeSettings(settings)}${RESET}\n` +
      `${DIM}          ${stored ? 'from this session' : 'built-in defaults'}` +
      `${fromFlags.length > 0 ? `, overridden by flags for ${fromFlags.join(', ')}` : ''}${RESET}`,
  );

  // Everything optional is settled before the first byte is downloaded. A
  // missing font or an unreadable model should cost a second, not a render.
  const { denoiser, note: denoiseNote } = await resolveDenoiser(
    settings.enhance,
    options.rnnoiseModel,
  );
  if (settings.enhance !== 'off') {
    console.log(
      `${GREEN}--enhance ${settings.enhance}${RESET} ${DIM}${denoiseNote}, ` +
        `loudness ${options.lufs} LUFS${RESET}`,
    );
  }
  if (settings.captions.enabled) {
    console.log(
      `${GREEN}--captions ${settings.captions.size}${RESET} ${DIM}` +
        `${settings.captions.speakerNames ? 'with speaker names' : 'no speaker names'}, ` +
        `${options.captionModel}, language ${options.captionLanguage}${RESET}`,
    );
  }
  const labelSetup = settings.labels
    ? await resolveLabels(options.labelEngine, options.labelFont)
    : null;
  if (labelSetup) {
    const bundled = labelSetup.fontFile === BUNDLED_FONT ? ' (bundled)' : '';
    console.log(
      `${GREEN}--labels${RESET} ${DIM}${labelSetup.engine}, ` +
        `${path.basename(labelSetup.fontFile)}${bundled}${RESET}`,
    );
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

  const tracks = await listSessionTracks(options.sessionId);
  if (tracks.length === 0) throw new Error('That session has no track documents.');

  const timeline = buildSessionTimeline(session, tracks);
  console.log(
    `${DIM}${timeline.participants.length} participant(s), ${tracks.length} segment(s), ` +
      `${formatMs(timeline.durationMs)} long${RESET}`,
  );

  // Who gets the large tile. A flag names a person and has to be matched; a
  // saved setting already holds a uid and needs no lookup.
  const slugsInOrder = uniqueSlugs(timeline.participants.map((p) => slugify(p.displayName)));
  let focusUid = settings.focusParticipantUid;
  if (options.focus !== null) {
    focusUid = resolveFocus(
      options.focus,
      timeline.participants.map((participant, index) => ({
        participantUid: participant.participantUid,
        slug: slugsInOrder[index] ?? slugify(participant.displayName),
        displayName: participant.displayName,
      })),
    );
    console.log(`${YELLOW}--focus${RESET} ${DIM}the large tile goes to ${focusUid}${RESET}`);
  }
  const composed: RenderSettings = { ...settings, focusParticipantUid: focusUid };

  const nudges = resolveNudges(
    options.nudges,
    uniqueSlugs(timeline.participants.map((p) => slugify(p.displayName))).map((slug, index) => ({
      slug,
      displayName: timeline.participants[index]?.displayName ?? slug,
    })),
  );
  for (const [slug, offsetMs] of nudges) {
    console.log(`${YELLOW}nudge${RESET} ${slug} by ${offsetMs > 0 ? '+' : ''}${offsetMs}ms`);
  }

  if (options.dryRun) {
    // No downloads, so segment lengths come from the recorded timestamps
    // rather than the files. Good enough to check placement and names.
    const plan = buildRenderPlan(timeline, new Map(), { nudges });
    console.log(
      `\n${buildReport(
        plan,
        timeline.originServer,
        ['(dry run: nothing written)'],
        new Map(),
        new Map(),
        null,
        new Map(),
        new Map(),
        new Map(),
        composed,
      )}`,
    );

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

  // Local file names END in the track id, never in the display name alone.
  //
  // They used to be `<slug>-<segmentIndex>`, and two participants called
  // "Gideon Akinlotan" both produced `gideon-akinlotan-0`: the second
  // download overwrote the first, both track ids were then mapped to that one
  // file, and every tile in the grid rendered the same person's camera. The
  // slug stays for readability when --keep-downloads is on, but the track id
  // is what makes the name unique, because it is unique by construction.
  const usedPaths = new Map<string, string>();
  const hashes = new Map<string, string>();

  for (const track of usable) {
    const label = downloadLabel(track.displayName, track.segmentIndex, track.id);
    const raw = path.join(downloadDir, `${label}.${track.extension}`);

    const clash = usedPaths.get(raw);
    if (clash !== undefined) {
      throw new Error(
        `Two tracks want the same local file: ${path.basename(raw)}\n` +
          `  ${clash}\n  ${track.id}\n` +
          'One would overwrite the other and both people would get the same video.',
      );
    }
    usedPaths.set(raw, track.id);

    process.stdout.write(`${DIM}downloading ${track.r2Key}${RESET}\n`);
    const size = await downloadObject(track.r2Key, raw);
    sizes.set(track.id, size);

    // Hash what came out of R2, not what ffmpeg made of it: this is evidence
    // about the object, and it is what proves two tiles are different takes
    // rather than one file used twice.
    const digest = await hashFile(raw);
    hashes.set(track.id, digest);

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
        `${probed.width}x${probed.height}, ${digest.slice(0, 12)}${RESET}`,
    );
  }

  assertDistinctSources(files, hashes, tracks);

  let plan = buildRenderPlan(timeline, durations, { nudges });
  let sample: { startMs: number; sessionMs: number } | null = null;

  if (options.sampleMs !== null) {
    const startMs = options.sampleAtMs ?? defaultSampleStart(plan.durationMs, options.sampleMs);
    sample = { startMs, sessionMs: plan.durationMs };
    plan = sliceRenderPlan(plan, startMs, options.sampleMs);
    console.log(
      `${YELLOW}--sample${RESET} ${DIM}rendering ${formatMs(plan.durationMs)} from ` +
        `${formatMs(startMs)} into the session${RESET}`,
    );
  }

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
    rendered.push({
      slug: participant.slug,
      mp4: output.mp4,
      displayName: participant.displayName,
      // The track's own size, which is what --layout fit needs to work out
      // the rectangle the picture actually fills. Without it a fitted tile
      // falls back to its whole cell and the bars end up INSIDE the rounded
      // corners, hiding the background instead of letting it through.
      width: canvas.width,
      height: canvas.height,
    });
    written.push(output.mp4, output.wav);
  }

  let captionBuild: CaptionBuild | null = null;

  // Enhanced audio, written beside the raw wavs and never over them.
  const enhancedWavs: string[] = [];
  const enhancement = new Map<string, EnhanceResult>();
  if (composed.enhance !== 'off') {
    for (const participant of renderable) {
      const raw = path.join(options.outDir, 'tracks', `${participant.slug}.wav`);
      const enhanced = path.join(options.outDir, 'tracks', `${participant.slug}.enhanced.wav`);
      process.stdout.write(`${DIM}enhancing ${participant.slug}${RESET}\n`);
      const result = await enhanceTrack(
        raw,
        enhanced,
        composed.enhance,
        denoiser,
        options.lufs,
        plan.durationMs / 1000,
        options.maxGain,
        options.speechGate,
        options.verbose,
      );
      enhancedWavs.push(enhanced);
      written.push(enhanced);
      enhancement.set(participant.slug, result);
      console.log(`${DIM}  ${participant.slug}: ${describeEnhancement(result)}${RESET}`);
    }
  }

  if (!options.tracksOnly) {
    console.log(`${BOLD}rendering the grid${RESET} ${DIM}(${rendered.length} tile(s))${RESET}`);

    // Which tile gets the large cell, as an index into the tiles actually
    // being rendered -- somebody with no usable segment has no tile, so this
    // cannot be read off the session's participant list.
    const focusIndex = focusIndexFor(
      composed,
      renderable.map((participant) => participant.participantUid),
    );
    if (composed.composition !== 'grid') {
      const focused = renderable[focusIndex];
      console.log(
        `${DIM}  ${composed.composition} layout, large tile: ` +
          `${focused?.displayName ?? 'the first person'}${RESET}`,
      );
      if (composed.focusParticipantUid !== null && focused?.participantUid !== composed.focusParticipantUid) {
        console.log(
          `${YELLOW}  the focused participant has no usable track in this session; ` +
            `${focused?.displayName ?? 'the first person'} gets the large tile instead${RESET}`,
        );
      }
    }

    // Background and rounded corners, when asked for.
    const backdrop = await resolveBackdrop(composed.backdrop, options.outDir);
    let style: FrameStyle | undefined;
    let maskPaths: string[] | undefined;
    // Where the pictures land. Computed once and handed to everything that
    // needs to know — masks, labels, the caption band — so a tile cannot be
    // in one place for the mask and another for the caption under it.
    let tileBoxes = tileRects(rendered, geometry, 0, composed.fit, {
      composition: composed.composition,
      focusIndex,
    });
    if (backdrop.value !== null) {
      console.log(`${DIM}  backdrop: ${backdrop.description}${RESET}`);
      const look = frameGeometry(composed);
      style = {
        background: backdrop.value,
        cellPadding: Math.round(look.padding),
        cornerRadius: Math.round(look.radius),
      };
      // A mask per tile, drawn once per distinct size. Under `fill` in a grid
      // every tile is its cell and there is only ever one; under `fit`, or in
      // an arrangement with a large tile, the rectangles genuinely differ and
      // each needs its own.
      tileBoxes = tileRects(rendered, geometry, style.cellPadding, composed.fit, {
        composition: composed.composition,
        focusIndex,
      });
      const rects = tileBoxes;
      const drawn = new Map<string, string>();
      maskPaths = [];
      for (const rect of rects) {
        const key = `${rect.width}x${rect.height}`;
        let file = drawn.get(key);
        if (!file) {
          file = path.join(options.outDir, `cell-mask-${key}.png`);
          await runFfmpeg(roundedMaskArgs(rect.width, rect.height, style.cornerRadius, file), {
            label: `drawing the ${key} rounded-corner mask`,
            verbose: options.verbose,
          });
          drawn.set(key, file);
        }
        maskPaths.push(file);
      }
    }

    // The mix is normalised as its own programme. Each track was taken to the
    // target on its own, so summing them lands about 10*log10(N) dB hotter --
    // four voices at -16 LUFS mix to roughly -10 and can clip.
    let mixStages: string[] | undefined;
    if (enhancedWavs.length > 0) {
      const target = { ...DEFAULT_LOUDNESS, i: options.lufs };
      const stderr = await runFfmpegCapture(
        mixMeasureArgs(enhancedWavs, mixNormalizeStages(target, null, 48_000, true)),
        { label: 'measuring the mix' },
      );
      const measured = parseLoudnormJson(stderr);
      const usable = measured !== null && measurementIsUsable(measured);
      mixStages = mixNormalizeStages(target, usable ? measured : null);
      console.log(
        `${DIM}  mix measured ${measured?.inputI ?? 'nothing usable'} LUFS, ` +
          `normalising to ${options.lufs}${RESET}`,
      );
    }

    const labels = labelSetup
      ? await drawLabels(labelSetup, rendered, geometry, style, options.outDir)
      : undefined;

    if (composed.captions.enabled) {
      // Read leniently: a saved transcript that cannot be parsed costs the
      // corrections, not the render. Part 2 of captions is a convenience laid
      // over a pipeline that worked without it.
      let edits = NO_TRANSCRIPT_EDITS;
      try {
        const stored = await loadTranscriptEdits(options.sessionId);
        edits = stored.edits;
        for (const problem of stored.problems) {
          console.log(`${YELLOW}  transcript: ${problem}${RESET}`);
        }
      } catch (error) {
        console.log(
          `${YELLOW}  transcript: could not read saved corrections: ` +
            `${error instanceof Error ? error.message : String(error)}${RESET}`,
        );
      }

      captionBuild = await buildCaptions({
        sessionId: options.sessionId,
        edits,
        tiles: rendered,
        participants: renderable,
        outDir: options.outDir,
        geometry,
        settings: composed.captions,
        options,
        durationMs: plan.durationMs,
        labelBoxes: labelBoxesOf(labels, tileBoxes),
        tileBoxes,
        enhanced: enhancedWavs.length > 0,
      });
      written.push(...captionBuild.files);
    }

    written.push(
      await renderGrid(rendered, options.outDir, geometry, plan.durationMs, options.verbose, {
        style,
        maskPaths,
        labels,
        fit: composed.fit,
        composition: composed.composition,
        focusIndex,
        audioFiles: enhancedWavs.length > 0 ? enhancedWavs : undefined,
        mixStages,
        captions: captionBuild?.track,
      }),
    );
  }

  const reportPath = path.join(options.outDir, 'report.txt');
  // Scan what was actually written, not what a browser said at the time.
  const clipping = new Map<string, ClipSummary>();
  for (const participant of renderable) {
    const wav = path.join(options.outDir, 'tracks', `${participant.slug}.wav`);
    try {
      const summary = await scanClipping(wav, geometry.sampleRate);
      clipping.set(participant.slug, summary);
      if (summary.verdict !== 'none') {
        console.log(
          `${YELLOW}  ${participant.slug}: ${summary.clippedSamples} clipped sample(s) in ` +
            `${summary.events.length} event(s)${RESET}`,
        );
      }
    } catch (error) {
      console.log(`${DIM}  could not scan ${participant.slug} for clipping: ` +
        `${(error as Error).message}${RESET}`);
    }
  }

  const sources = new Map<string, { r2Key: string; sha256: string }>();
  for (const track of usable) {
    const digest = hashes.get(track.id);
    if (digest) sources.set(track.id, { r2Key: track.r2Key, sha256: digest });
  }

  const report = buildReport(
    plan, timeline.originServer, written, sizes, canvases, sample, enhancement, sources, clipping,
    composed, captionBuild);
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
