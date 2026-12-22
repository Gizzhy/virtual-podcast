/**
 * Measure a track's speech envelope by decoding it.
 *
 * The browser's own level readings are not used anywhere near this: a track
 * was once reported as clipped at +13.8 dBFS when the recording peaked at
 * −5.46. The file is the evidence. The arithmetic is in
 * src/lib/render/speech-level.ts; this just feeds it samples.
 *
 * Decoded at 8 kHz because an envelope only needs energy, not bandwidth —
 * which makes measuring an hour-long track take seconds rather than a minute.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ffmpegBinary } from './ffmpeg-path';
import { SpeechLevelTracker, type SpeechEnvelope } from '../../src/lib/render/speech-level';

const ENVELOPE_RATE = 8_000;

export async function measureEnvelope(
  wav: string,
  frameMs = 20,
): Promise<SpeechEnvelope> {
  const tracker = new SpeechLevelTracker(ENVELOPE_RATE, frameMs);
  const child = spawn(
    ffmpegBinary(),
    ['-v', 'error', '-i', wav, '-f', 's16le', '-ac', '1', '-ar', String(ENVELOPE_RATE), '-'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let leftover: Buffer = Buffer.alloc(0);
  child.stdout.on('data', (chunk: Buffer) => {
    const buffer = leftover.length > 0 ? Buffer.concat([leftover, chunk]) : chunk;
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
      code === 0
        ? resolve()
        : reject(new Error(`measuring ${path.basename(wav)}: ${stderr.slice(-500)}`)),
    );
  });

  return tracker.finish();
}

/**
 * Convert a track to what whisper wants: 16 kHz mono PCM.
 *
 * whisper.cpp will resample internally, but doing it here means the bytes that
 * are hashed for the transcript cache are exactly the bytes transcribed, so
 * the cache cannot be fooled by a resampler changing between versions.
 */
export function whisperInputArgs(source: string, destination: string): string[] {
  return [
    '-y',
    '-v', 'error',
    '-i', source,
    '-ac', '1',
    '-ar', '16000',
    '-c:a', 'pcm_s16le',
    destination,
  ];
}
