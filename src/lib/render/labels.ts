/**
 * Name labels for the grid.
 *
 * The first implementation drew these with ffmpeg's `drawtext`, which needs a
 * freetype-enabled build. Homebrew's is not, and that is not an unusual way for
 * an ffmpeg to arrive on a machine -- so an optional nicety could take the
 * whole render down on a laptop that had rendered fine the week before.
 *
 * So labels are now drawn in Node, as small transparent PNGs, and composited
 * by ffmpeg with `overlay` -- a filter every build has. The font ships in the
 * repo, which has a second benefit beyond not depending on the build: a name
 * is laid out identically on every machine, instead of resolving to whatever
 * the local fontconfig thought "sans" meant that day.
 *
 * This module is the arithmetic only. Drawing lives in scripts/lib/label-png,
 * because measuring a string needs the font loaded, and placing the result
 * does not.
 */

/** A rendered label, as it came back from the drawing step. */
export interface LabelImage {
  readonly path: string;
  readonly width: number;
  readonly height: number;
}

export interface LabelBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** How a label looks. Sizes are for a 1080p frame and scale from there. */
export interface LabelAppearance {
  readonly fontSize: number;
  /** Space between the text and the edge of its pill. */
  readonly paddingX: number;
  readonly paddingY: number;
  readonly cornerRadius: number;
  /** Space between the pill and the corner of the tile it sits in. */
  readonly inset: number;
  readonly textColour: string;
  /** rgba(), so the tile still reads through it. */
  readonly pillColour: string;
}

export const LABEL_APPEARANCE: LabelAppearance = {
  fontSize: 30,
  paddingX: 18,
  paddingY: 10,
  cornerRadius: 10,
  inset: 20,
  textColour: '#ffffff',
  pillColour: 'rgba(0, 0, 0, 0.55)',
};

/**
 * Scale the appearance to the frame.
 *
 * A 30 px label is right on a 1080p frame and unreadable on a 4K one, so every
 * measurement is a fraction of the frame height rather than a constant. Sizes
 * are rounded to even numbers because odd-sized overlays land on half a chroma
 * sample and come out soft.
 */
export function scaleAppearance(
  appearance: LabelAppearance,
  frameHeight: number,
): LabelAppearance {
  const factor = frameHeight / 1080;
  if (factor === 1) return appearance;
  const scale = (value: number): number => Math.max(2, Math.round((value * factor) / 2) * 2);
  return {
    ...appearance,
    fontSize: scale(appearance.fontSize),
    paddingX: scale(appearance.paddingX),
    paddingY: scale(appearance.paddingY),
    cornerRadius: scale(appearance.cornerRadius),
    inset: scale(appearance.inset),
  };
}

/**
 * Where a label sits inside its tile: bottom-left, inset.
 *
 * Bottom-left because that is where a name belongs on a broadcast lower third,
 * and because faces sit in the middle of a tile and hands tend to come up on
 * the right.
 *
 * The result is clamped to the tile. A label can only be too big for its tile
 * if the name was too long to fit even after truncation, and in that case
 * cutting it off at the tile edge is better than letting it run across a
 * neighbour's face.
 */
export function labelPlacement(tile: LabelBox, image: LabelImage, inset: number): {
  readonly x: number;
  readonly y: number;
} {
  const x = tile.x + inset;
  const y = tile.y + tile.height - image.height - inset;
  return {
    x: Math.max(tile.x, Math.min(x, tile.x + Math.max(0, tile.width - image.width))),
    y: Math.max(tile.y, y),
  };
}

/**
 * How tall a label will be, within a pixel or two, before the font is loaded.
 *
 * The render measures the real font box (see scripts/lib/label-png.ts) and
 * every label in one render is the same height, because the height comes from
 * the FONT's line box rather than from the string. The browser has neither the
 * font nor the canvas at the point the preview needs this, and the preview
 * only needs it to know where the caption band must sit — a vertical offset
 * that is wrong by a pixel is not a preview that misleads anybody.
 */
export function estimatedLabelHeight(appearance: LabelAppearance): number {
  return Math.ceil(appearance.fontSize * 1.2) + appearance.paddingY * 2;
}

/**
 * The widest a label may be: most of the tile, never all of it.
 *
 * A pill that reached the far edge would look like a bug rather than a label,
 * and leaves nowhere for the eye to see the tile end.
 */
export function labelMaxWidth(tileWidth: number, inset: number): number {
  return Math.max(48, Math.round(tileWidth * 0.8) - inset * 2);
}
