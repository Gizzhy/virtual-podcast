/**
 * Run whisper.cpp over one person's track and cache the result.
 *
 * Local only, on purpose: the recordings are the product and they are not
 * leaving this machine for a transcription API. whisper.cpp runs the encoder
 * on Metal, which on Apple silicon is several times faster than the CPU path
 * and free.
 *
 * Word timing comes from `--max-len 1 --split-on-word`, which makes whisper
 * emit one word per SEGMENT. The alternative is parsing the token arrays in
 * `--output-json-full`, which carries the same information in a shape that
 * changes more often between releases; the segment shape here — `offsets.from`,
 * `offsets.to`, `text` — has been stable for years. `--dtw` is passed as well,
 * which aligns those timestamps against the audio rather than inferring them
 * from decoder state, and is the difference between a caption that lands on
 * the word and one that lands near it.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TranscriptWord } from '../../src/lib/render/captions';

export interface WhisperModel {
  readonly id: string;
  readonly file: string;
  readonly url: string;
  readonly approxBytes: number;
  /** The alignment-head preset `--dtw` needs for this model. */
  readonly dtw: string;
  readonly note: string;
}

const HUGGING_FACE = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

function model(id: string, approxBytes: number, dtw: string, note: string): WhisperModel {
  return { id, file: `ggml-${id}.bin`, url: `${HUGGING_FACE}/ggml-${id}.bin`, approxBytes, dtw, note };
}

/**
 * The models worth offering.
 *
 * Deliberately short. `large-v3-turbo-q5_0` is the default because it is the
 * only one that is both accurate enough for names and small enough that
 * downloading it is not an event — the unquantised turbo is three times the
 * size for a difference you would struggle to find in a podcast.
 */
export const WHISPER_MODELS: readonly WhisperModel[] = [
  model('base', 148 * 1024 * 1024, 'base', 'fastest, misses names'),
  model('small', 488 * 1024 * 1024, 'small', 'decent, noticeably weaker on proper nouns'),
  model(
    'large-v3-turbo-q5_0',
    574 * 1024 * 1024,
    'large.v3.turbo',
    'recommended: large-v3 accuracy, quantised',
  ),
  model('large-v3-turbo', 1_670 * 1024 * 1024, 'large.v3.turbo', 'the same, unquantised'),
  model('large-v3', 3_200 * 1024 * 1024, 'large.v3', 'best, and slow enough to notice'),
];

export const DEFAULT_WHISPER_MODEL = 'large-v3-turbo-q5_0';

/**
 * Silero VAD, which whisper.cpp uses to skip silence.
 *
 * Worth having: Whisper's characteristic failure is inventing words over
 * near-silence, and the cheapest cure is not asking it about silence at all.
 * Small enough (about 1 MB) that it is downloaded alongside any model.
 */
export const VAD_MODEL: WhisperModel = {
  id: 'silero-v5.1.2',
  file: 'ggml-silero-v5.1.2.bin',
  url: `${HUGGING_FACE}/ggml-silero-v5.1.2.bin`,
  approxBytes: 1_300_000,
  dtw: '',
  note: 'voice activity detection, skips silence',
};

/**
 * The text whisper is told it has just transcribed, before it hears anything.
 *
 * Sentence case and punctuation are not something whisper does or does not do:
 * they are a STYLE it settles into while decoding the first window, and since
 * every later window is conditioned on the text of the one before it, that
 * first decision propagates through the whole file. On a real three-person
 * session two tracks came back ~17% capitalised and ~18% punctuated and the
 * third came back 0.0% and 0.0% — the same conversation, one speaker in lower
 * case with no full stops anywhere. The same audio decoded from ten minutes in
 * was punctuated, which is what rules out the microphone, the model and the
 * speaker, and leaves the first window.
 *
 * So the decode is seeded with a few lines of ordinary punctuated speech. It
 * says nothing about the subject on purpose: a prompt that describes the
 * CONTENT ("a podcast about...") biases the words, and this one is only
 * allowed to bias the typography. `--carry-initial-prompt` repeats it at every
 * window, so a long track cannot drift back out of the style halfway through.
 *
 * Verified on the track that failed: with this, "hi hello everybody so nice to
 * have you here" became "Hi, hello everybody. So nice to have you here." and
 * the track that was already punctuated was unchanged.
 */
export const STYLE_PROMPT =
  "Okay, so here's the thing. Well, I think it's like that, you know? Yes, exactly.";

export function findModel(id: string): WhisperModel {
  const found = WHISPER_MODELS.find((entry) => entry.id === id);
  if (!found) {
    throw new Error(
      `Unknown whisper model "${id}". Known: ${WHISPER_MODELS.map((m) => m.id).join(', ')}`,
    );
  }
  return found;
}

/** Where models live. Gitignored; one copy serves every session. */
export function modelDirectory(): string {
  return process.env.WHISPER_MODEL_DIR ?? path.resolve(process.cwd(), 'models');
}

export function modelPath(entry: WhisperModel): string {
  return path.join(modelDirectory(), entry.file);
}

export async function modelInstalled(entry: WhisperModel): Promise<boolean> {
  const info = await stat(modelPath(entry)).catch(() => null);
  // A partial download is worse than none: it loads and produces nonsense.
  // Anything far below the published size is treated as not installed.
  return info !== null && info.size > entry.approxBytes * 0.5;
}

/**
 * The whisper binary.
 *
 * `whisper-cli` is what Homebrew installs. The older name was `main`, which is
 * useless to look for on a PATH, so it is not searched for.
 */
export function whisperBinary(explicit?: string | null): string {
  return explicit ?? process.env.WHISPER_PATH ?? 'whisper-cli';
}

export async function whisperVersion(binary: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(binary, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on('error', () => resolve('unknown'));
    child.on('close', () => resolve(output.trim().split('\n')[0] ?? 'unknown'));
  });
}

export class WhisperMissingError extends Error {}

/** Download a model, reporting progress. The caller has already confirmed. */
export async function downloadModel(
  entry: WhisperModel,
  onProgress: (receivedBytes: number, totalBytes: number | null) => void,
): Promise<string> {
  await mkdir(modelDirectory(), { recursive: true });
  const destination = modelPath(entry);
  const response = await fetch(entry.url);
  if (!response.ok || !response.body) {
    throw new Error(`Could not download ${entry.id}: HTTP ${response.status}`);
  }
  const total = Number(response.headers.get('content-length')) || null;
  const chunks: Uint8Array[] = [];
  let received = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      onProgress(received, total);
    }
  }
  await writeFile(destination, Buffer.concat(chunks));
  return destination;
}

async function sha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

export interface TranscriptionRequest {
  /** 16 kHz mono wav. Prepared by the caller. */
  readonly wav: string;
  readonly trackId: string;
  readonly model: WhisperModel;
  /** 'auto' to detect. */
  readonly language: string;
  readonly binary: string;
  readonly cacheDir: string;
  readonly threads?: number;
  /** Path to the Silero VAD model, when it is installed. */
  readonly vadModel?: string | null;
  /** Seeds the decode's punctuation style. See STYLE_PROMPT. */
  readonly stylePrompt?: string | null;
  readonly onLog?: (line: string) => void;
}

export interface TranscriptionResult {
  readonly words: readonly TranscriptWord[];
  readonly language: string;
  readonly cached: boolean;
  readonly cachePath: string;
}

interface CachedTranscript {
  readonly version: number;
  readonly key: string;
  readonly language: string;
  readonly words: readonly TranscriptWord[];
}

/**
 * Bumped when anything that would change the OUTPUT changes.
 *
 * The cache key already covers the audio, the model and the language. It
 * cannot cover a change to this file's own parsing, so that is what this is
 * for: without it, fixing a bug in word assembly would leave every existing
 * session still reading its wrong answer out of the cache.
 */
const CACHE_VERSION = 1;

export async function cacheKeyFor(request: {
  readonly wav: string;
  readonly model: WhisperModel;
  readonly language: string;
  readonly vadModel?: string | null;
  readonly stylePrompt?: string | null;
}): Promise<string> {
  const audio = await sha256(request.wav);
  // The VAD marker is appended only when VAD is ON, so that turning it on
  // invalidates a transcript while leaving every existing one addressable.
  // An hour of GPU time is not worth discarding to record a setting that was
  // already the default, and a word that arrives without a confidence figure
  // degrades to "cannot tell", which is handled everywhere it is read.
  const vad = request.vadModel ? '|vad:on' : '';
  // The prompt changes the transcript, so it has to change the key — and it is
  // hashed rather than embedded so that editing a comma in STYLE_PROMPT cannot
  // quietly leave every session reading the old transcript back.
  const prompt = request.stylePrompt
    ? `|p:${createHash('sha256').update(request.stylePrompt).digest('hex').slice(0, 12)}`
    : '';
  return createHash('sha256')
    .update(`${CACHE_VERSION}|${audio}|${request.model.id}|${request.language}${vad}${prompt}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Transcribe one track, or return the cached transcript.
 *
 * Keyed on the hash of the audio actually fed to whisper, not on the track id
 * alone — so re-rendering the same session is free, while re-rendering it at a
 * different `--enhance` level correctly transcribes the new audio instead of
 * captioning it from the old.
 */
export async function transcribeTrack(
  request: TranscriptionRequest,
): Promise<TranscriptionResult> {
  await mkdir(request.cacheDir, { recursive: true });
  const key = await cacheKeyFor(request);
  const cachePath = path.join(request.cacheDir, `${request.trackId}-${key}.json`);

  const cached = await readFile(cachePath, 'utf8')
    .then((text) => JSON.parse(text) as CachedTranscript)
    .catch(() => null);
  if (cached && cached.key === key && Array.isArray(cached.words)) {
    return {
      words: cached.words,
      language: cached.language,
      cached: true,
      cachePath,
    };
  }

  const outBase = path.join(request.cacheDir, `${request.trackId}-${key}`);
  const args = [
    '-m', modelPath(request.model),
    '-f', request.wav,
    '-of', outBase,
    '-oj',
    '-np',
    '-l', request.language,
    '-ml', '1',
    '-sow',
    '-dtw', request.model.dtw,
    '-sns',
    '-t', String(request.threads ?? 8),
  ];

  // Token probabilities ride along in the full JSON, and they are what lets a
  // word Whisper was unsure of be left out rather than captioned.
  args.push('-ojf');

  // Seed the style, and keep seeding it: without --carry-initial-prompt the
  // prompt only reaches the first window and a half-hour track is free to
  // drift back out of sentence case somewhere in the middle.
  if (request.stylePrompt) {
    args.push('--prompt', request.stylePrompt, '--carry-initial-prompt');
  }

  // Voice activity detection when the model is there. Not required, because
  // demanding a second download to caption anything would be a poor trade, but
  // it is the difference between transcribing silence and skipping it.
  if (request.vadModel) {
    args.push('--vad', '--vad-model', request.vadModel, '-vt', '0.5');
  }

  await runWhisper(request.binary, args, request.onLog);

  const raw = await readFile(`${outBase}.json`, 'utf8').catch(() => null);
  if (raw === null) {
    throw new Error(
      `whisper produced no JSON for ${request.trackId}. Expected ${outBase}.json`,
    );
  }
  const parsed = parseWhisperJson(raw);
  const payload: CachedTranscript = {
    version: CACHE_VERSION,
    key,
    language: parsed.language,
    words: parsed.words,
  };
  await writeFile(cachePath, JSON.stringify(payload));
  return { ...parsed, cached: false, cachePath };
}

function runWhisper(
  binary: string,
  args: readonly string[],
  onLog?: (line: string) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => onLog?.(chunk.toString().trimEnd()));
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      onLog?.(text.trimEnd());
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(
          new WhisperMissingError(
            `Could not run "${binary}". Install it with \`brew install whisper-cpp\`, ` +
              'or point --whisper at the binary.',
          ),
        );
        return;
      }
      reject(error);
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`whisper exited ${code}\n${stderr.slice(-2000)}`));
    });
  });
}

/**
 * Read whisper.cpp's JSON into words.
 *
 * With `-ml 1 -sow` each entry in `transcription` is one word, so this is
 * mostly bookkeeping — but it is deliberately tolerant about which of the two
 * time fields is present (`offsets`, in ms, or `timestamps`, as text), because
 * that is the part of the format most likely to move, and a caption run should
 * not die at the last step over a field name.
 */
export function parseWhisperJson(raw: string): {
  words: TranscriptWord[];
  language: string;
} {
  const document = JSON.parse(raw) as {
    result?: { language?: unknown };
    transcription?: readonly {
      offsets?: { from?: unknown; to?: unknown };
      timestamps?: { from?: unknown; to?: unknown };
      text?: unknown;
      tokens?: readonly { p?: unknown; text?: unknown }[];
    }[];
  };

  const language =
    typeof document.result?.language === 'string' ? document.result.language : 'unknown';
  const words: TranscriptWord[] = [];

  for (const entry of document.transcription ?? []) {
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (text.length === 0) continue;
    // Whisper marks non-speech with bracketed tags. They are not words.
    if (/^[[(<].*[\])>]$/.test(text)) continue;

    let startMs: number | null = null;
    let endMs: number | null = null;
    if (typeof entry.offsets?.from === 'number' && typeof entry.offsets?.to === 'number') {
      startMs = entry.offsets.from;
      endMs = entry.offsets.to;
    } else if (
      typeof entry.timestamps?.from === 'string' &&
      typeof entry.timestamps?.to === 'string'
    ) {
      startMs = parseWhisperClock(entry.timestamps.from);
      endMs = parseWhisperClock(entry.timestamps.to);
    }
    if (startMs === null || endMs === null) continue;

    words.push({
      text,
      startMs,
      endMs: Math.max(endMs, startMs + 1),
      confidence: confidenceOf(entry.tokens),
    });
  }

  if (words.length === 0 && (document.transcription?.length ?? 0) > 0) {
    throw new Error(
      'whisper returned segments with no readable timestamps. ' +
        'Check the whisper.cpp version — this expects `offsets` in milliseconds.',
    );
  }

  return { words, language };
}

/**
 * How sure Whisper was about this word.
 *
 * Averaged over the tokens that make it up, skipping the special markers,
 * which always carry a probability and never carry meaning. Null when the
 * build did not report any, so a missing figure never reads as a low one.
 */
function confidenceOf(
  tokens: readonly { p?: unknown; text?: unknown }[] | undefined,
): number | null {
  if (!tokens || tokens.length === 0) return null;
  const probabilities: number[] = [];
  for (const token of tokens) {
    const text = typeof token.text === 'string' ? token.text : '';
    if (/^\[_|^<\|/.test(text)) continue;
    if (typeof token.p === 'number' && Number.isFinite(token.p)) probabilities.push(token.p);
  }
  if (probabilities.length === 0) return null;
  return probabilities.reduce((total, value) => total + value, 0) / probabilities.length;
}

/** "00:00:01,234" or "00:00:01.234" -> milliseconds. */
export function parseWhisperClock(value: string): number | null {
  const match = /^(\d+):(\d{2}):(\d{2})[.,](\d{1,3})$/.exec(value.trim());
  if (!match) return null;
  const [, hours, minutes, seconds, fraction] = match;
  return (
    Number(hours) * 3_600_000 +
    Number(minutes) * 60_000 +
    Number(seconds) * 1000 +
    Number((fraction ?? '0').padEnd(3, '0'))
  );
}
