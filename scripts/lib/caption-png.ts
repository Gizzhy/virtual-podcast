/**
 * Draw one caption as a transparent PNG strip.
 *
 * The same decision as the name labels, for the same reason: this Homebrew
 * ffmpeg has neither freetype nor libass, so neither `drawtext` nor
 * `subtitles` exists to burn captions in. Drawing them here means the feature
 * does not depend on how somebody's ffmpeg happened to be built, and the
 * bundled Inter lays a line out identically on every machine.
 *
 * Every strip is the full width of the frame and a fixed height, because they
 * are the frames of one concat stream and that demuxer requires identical
 * dimensions. The pill is centred within the strip; everything else is
 * transparent.
 */
import { createCanvas, type SKRSContext2D } from '@napi-rs/canvas';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { useLabelFont, BUNDLED_FONT } from './label-png';
import {
  CAPTION_APPEARANCE,
  type CaptionAppearance,
  type CaptionBand,
  type CaptionCue,
  type CaptionMetrics,
} from '../../src/lib/render/captions';

export interface CaptionImageRequest {
  readonly lines: readonly string[];
  /** Drawn before the first line, in its own colour, when names are shown. */
  readonly speaker: string | null;
  readonly band: CaptionBand;
  readonly metrics: CaptionMetrics;
  readonly outPath: string;
  readonly fontFile?: string;
  readonly appearance?: CaptionAppearance;
}

function roundedRect(
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

/**
 * Draw one cue. Returns the pill's box, so a caller can prove where it landed.
 *
 * The font shrinks for a cue whose longest line measures wider than the pill is
 * allowed to be. The pure layer wraps by character count, which is what was
 * asked for and is close enough for prose, but 42 characters of "WILLIAM
 * MMMM" is far wider than 42 of "illiniili" — so the count decides the line
 * breaks and the measurement decides whether the result still fits. Shrinking
 * keeps the break positions the caller computed; re-wrapping here would move
 * them and leave the .srt and the burned-in captions reading differently.
 */
export async function renderCaptionPng(request: CaptionImageRequest): Promise<{
  readonly path: string;
  readonly pill: { x: number; y: number; width: number; height: number };
  readonly fontSize: number;
}> {
  const family = useLabelFont(request.fontFile ?? BUNDLED_FONT);
  const appearance = request.appearance ?? CAPTION_APPEARANCE;
  const { band, metrics } = request;

  const canvas = createCanvas(band.width, band.height);
  const ctx = canvas.getContext('2d');

  const prefix = request.speaker ? `${request.speaker}: ` : '';
  const lines = request.lines.length > 0 ? request.lines : [''];

  const widest = (size: number): number => {
    ctx.font = `${size}px "${family}"`;
    return lines.reduce((maximum, line, index) => {
      const text = index === 0 ? `${prefix}${line}` : line;
      return Math.max(maximum, ctx.measureText(text).width);
    }, 0);
  };

  let fontSize = metrics.fontSize;
  const roomForText = metrics.maxWidth - metrics.paddingX * 2;
  while (fontSize > 10 && widest(fontSize) > roomForText) {
    fontSize -= 2;
  }

  const font = `${fontSize}px "${family}"`;
  ctx.font = font;
  const textWidth = widest(fontSize);
  const pillWidth = Math.min(
    band.width,
    Math.ceil(textWidth) + metrics.paddingX * 2,
  );
  const lineHeight = metrics.lineHeight;
  const pillHeight = Math.min(
    band.height,
    lines.length * lineHeight + metrics.paddingY * 2,
  );
  const pillX = Math.round((band.width - pillWidth) / 2);
  // Bottom-aligned inside the strip: a one-line cue and a two-line cue then
  // share a baseline instead of the single line floating in the middle of a
  // band sized for two.
  const pillY = band.height - pillHeight;

  ctx.fillStyle = appearance.pillColour;
  roundedRect(ctx, pillX, pillY, pillWidth, pillHeight, metrics.cornerRadius);
  ctx.fill();

  ctx.font = font;
  ctx.textBaseline = 'alphabetic';
  const metricsOfFont = ctx.measureText('Hg');
  const ascent = metricsOfFont.fontBoundingBoxAscent || fontSize * 0.95;

  lines.forEach((line, index) => {
    const isFirst = index === 0;
    const text = isFirst ? `${prefix}${line}` : line;
    const width = ctx.measureText(text).width;
    let x = Math.round((band.width - width) / 2);
    const y = pillY + metrics.paddingY + index * lineHeight + ascent;

    if (isFirst && prefix.length > 0) {
      ctx.fillStyle = appearance.speakerColour;
      ctx.fillText(prefix, x, y);
      x += ctx.measureText(prefix).width;
    }
    ctx.fillStyle = appearance.textColour;
    ctx.fillText(isFirst ? line : text, x, y);
  });

  await writeFile(request.outPath, canvas.toBuffer('image/png'));
  return {
    path: request.outPath,
    pill: { x: pillX, y: pillY, width: pillWidth, height: pillHeight },
    fontSize,
  };
}

/**
 * The fully transparent strip held between cues.
 *
 * Written once and reused by every gap in the concat list, rather than one per
 * gap: they are identical, and a thirty-minute session has as many gaps as it
 * has cues.
 */
export async function renderTransparentPng(
  band: CaptionBand,
  outPath: string,
): Promise<string> {
  const canvas = createCanvas(band.width, band.height);
  // Nothing drawn: a fresh canvas is already transparent black.
  await writeFile(outPath, canvas.toBuffer('image/png'));
  return outPath;
}

/**
 * Where one cue's image is written. Zero-padded so the directory sorts.
 *
 * Absolute, always: these paths go into an ffmpeg concat list, which resolves
 * relative names against the list's own directory rather than the working
 * directory. See captionConcatList.
 */
export function captionImagePath(directory: string, index: number): string {
  return path.resolve(directory, `cue-${String(index).padStart(6, '0')}.png`);
}

export interface DrawnCaptions {
  readonly paths: readonly string[];
  readonly transparentPath: string;
  readonly band: CaptionBand;
  readonly shrunk: number;
}

/** Draw every cue, plus the one transparent strip they are spaced with. */
export async function drawCaptions(
  cues: readonly CaptionCue[],
  options: {
    readonly directory: string;
    readonly band: CaptionBand;
    readonly metrics: CaptionMetrics;
    readonly speakerNames: boolean;
    readonly fontFile?: string;
    readonly appearance?: CaptionAppearance;
  },
): Promise<DrawnCaptions> {
  const paths: string[] = [];
  let shrunk = 0;

  for (const [index, cue] of cues.entries()) {
    const outPath = captionImagePath(options.directory, index);
    const drawn = await renderCaptionPng({
      lines: cue.lines,
      speaker: options.speakerNames ? cue.speaker : null,
      band: options.band,
      metrics: options.metrics,
      outPath,
      fontFile: options.fontFile,
      appearance: options.appearance,
    });
    if (drawn.fontSize < options.metrics.fontSize) shrunk += 1;
    paths.push(outPath);
  }

  const transparentPath = path.resolve(options.directory, 'gap.png');
  await renderTransparentPng(options.band, transparentPath);

  return { paths, transparentPath, band: options.band, shrunk };
}
