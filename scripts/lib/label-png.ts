/**
 * Draw a name label as a transparent PNG.
 *
 * This is the half of the label pipeline that needs a font loaded: measuring a
 * string is the only thing standing between a name and its final pixel size,
 * and ffmpeg's `overlay` needs that size to place it. See src/lib/render/labels
 * for the arithmetic that uses the result.
 */
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  labelMaxWidth,
  LABEL_APPEARANCE,
  scaleAppearance,
  type LabelAppearance,
  type LabelImage,
} from '../../src/lib/render/labels';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Inter SemiBold, SIL OFL 1.1, bundled so a name is laid out the same on every
 * machine. See assets/fonts/Inter-LICENSE.txt.
 */
export const BUNDLED_FONT = path.resolve(here, '../../assets/fonts/Inter-SemiBold.ttf');

/**
 * The family name registered with the canvas.
 *
 * Deliberately not "Inter": a system-installed Inter would otherwise be a
 * candidate for the same name, and which one won would depend on the machine --
 * exactly what bundling the file was meant to rule out.
 */
const FAMILY = 'StudioLabel';

let registered: string | null = null;

/** Register a font once per process. Returns the family to ask for. */
export function useLabelFont(fontFile: string = BUNDLED_FONT): string {
  if (registered === fontFile) return FAMILY;
  if (!existsSync(fontFile)) {
    throw new Error(
      `Label font not found: ${fontFile}\n` +
        (fontFile === BUNDLED_FONT
          ? 'The bundled font is missing from the checkout; restore assets/fonts/.'
          : 'Check the path given to --label-font.'),
    );
  }
  if (!GlobalFonts.registerFromPath(fontFile, FAMILY)) {
    throw new Error(`Could not read "${fontFile}" as a font. Expected a .ttf, .otf or .woff.`);
  }
  registered = fontFile;
  return FAMILY;
}

/**
 * Shorten a name until it fits, ending in an ellipsis.
 *
 * Measured rather than counted: "Wilhelmina" and "lillian" have the same
 * number of letters and nothing like the same width, so a character limit
 * would either truncate names that fit or let wide ones overflow.
 */
export function fitText(
  measure: (text: string) => number,
  text: string,
  maxWidth: number,
): string {
  if (measure(text) <= maxWidth) return text;
  let cut = text.length;
  while (cut > 1) {
    cut -= 1;
    const candidate = `${text.slice(0, cut).trimEnd()}\u2026`;
    if (measure(candidate) <= maxWidth) return candidate;
  }
  return '\u2026';
}

export interface LabelRequest {
  readonly text: string;
  /** Written here as a PNG. */
  readonly outPath: string;
  /** The tile the label will sit in; decides how much room the text gets. */
  readonly tileWidth: number;
  readonly frameHeight: number;
  readonly fontFile?: string;
  readonly appearance?: LabelAppearance;
}

/** Draw one label and write it out. */
export async function renderLabelPng(request: LabelRequest): Promise<LabelImage> {
  const family = useLabelFont(request.fontFile);
  const appearance = scaleAppearance(request.appearance ?? LABEL_APPEARANCE, request.frameHeight);
  const font = `${appearance.fontSize}px "${family}"`;

  // One throwaway canvas purely to measure: the real one cannot be sized until
  // the text has been measured, and the text cannot be measured without a
  // canvas to measure it on.
  const ruler = createCanvas(8, 8).getContext('2d');
  ruler.font = font;
  const measure = (value: string): number => ruler.measureText(value).width;

  const text = fitText(
    measure,
    request.text.trim() || '\u2014',
    labelMaxWidth(request.tileWidth, appearance.inset) - appearance.paddingX * 2,
  );

  const width = Math.ceil(measure(text)) + appearance.paddingX * 2;

  // Height comes from the FONT's metrics, not the string's. Measuring the
  // string looks more precise and is wrong here: "Alex" has no descender and
  // "Greg" does, so every tile would get a label of a different height sitting
  // at a different distance from the bottom of the frame. Taking the font's
  // own line box gives one height for everybody, with room for a descender
  // whether or not this particular name has one.
  const metrics = ruler.measureText(text);
  const ascent = metrics.fontBoundingBoxAscent || appearance.fontSize * 0.95;
  const descent = metrics.fontBoundingBoxDescent || appearance.fontSize * 0.25;
  const height = Math.ceil(ascent + descent) + appearance.paddingY * 2;

  // Even dimensions: an odd-sized overlay lands on half a chroma sample.
  const canvasWidth = width + (width % 2);
  const canvasHeight = height + (height % 2);

  const canvas = createCanvas(canvasWidth, canvasHeight);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = appearance.pillColour;
  roundedRect(ctx, 0, 0, canvasWidth, canvasHeight, appearance.cornerRadius);
  ctx.fill();

  ctx.font = font;
  ctx.fillStyle = appearance.textColour;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(text, appearance.paddingX, appearance.paddingY + ascent);

  await writeFile(request.outPath, canvas.toBuffer('image/png'));
  return { path: request.outPath, width: canvasWidth, height: canvasHeight };
}

function roundedRect(
  ctx: { beginPath(): void; moveTo(x: number, y: number): void; arcTo(
    x1: number, y1: number, x2: number, y2: number, radius: number): void; closePath(): void },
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
