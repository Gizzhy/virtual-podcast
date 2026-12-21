import { gridLayout } from './plan';

/**
 * Where every tile sits in the finished frame.
 *
 * Split out of commands.ts because two very different things need the same
 * answer: ffmpeg, which is told to overlay a picture at x,y, and the settings
 * page, which draws a preview of that frame in CSS before anything is
 * rendered. A preview computed by eye is worse than no preview at all — it
 * would show a layout nobody is going to get — so both callers run this
 * module and there is only ever one arrangement.
 *
 * Pure arithmetic: no ffmpeg, no DOM, no filesystem.
 */

export interface CellBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Even dimensions, which H.264's 4:2:0 chroma subsampling requires.
 *
 * An odd width here fails at encode time with "width not divisible by 2", long
 * after the download and remux have been paid for. Offsets are rounded too: an
 * overlay on an odd coordinate lands on half a chroma sample and softens the
 * whole tile.
 */
export function even(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

/** Like even(), but allowed to be zero — offsets start at the frame edge. */
function evenOffset(value: number): number {
  return Math.max(0, Math.floor(Math.max(0, value) / 2) * 2);
}

/**
 * What to do when a person's picture is not the shape of their cell.
 *
 * Two 16:9 tracks cannot tile a 16:9 frame: side by side, each cell is 8:9,
 * which is taller than it is wide. Something has to give.
 *
 * `fill` crops to the cell, centred, so the frame is full of picture and the
 * sides of each shot are lost. `fit` keeps the whole shot and lets the
 * backdrop show above and below it.
 */
export type TileFit = 'fill' | 'fit';

export const DEFAULT_TILE_FIT: TileFit = 'fill';

/**
 * How the tiles are arranged in the frame.
 *
 * `grid`      every tile the same size, the shape plan.ts picks for the count.
 * `speaker`   one person large on the left, everyone else in a column on the
 *             right. For an interview, or a host doing most of the talking.
 * `spotlight` one person large across the top, everyone else in a strip along
 *             the bottom. Reads as a panel with a chair.
 *
 * Only `grid` can be assembled with xstack, because xstack tiles a rectangle
 * and nothing else. The other two are composited tile by tile, which costs
 * per-pixel work — the same price `--background` already pays.
 */
export type Composition = 'grid' | 'speaker' | 'spotlight';

export const COMPOSITIONS: readonly Composition[] = ['grid', 'speaker', 'spotlight'];

export const DEFAULT_COMPOSITION: Composition = 'grid';

export function isComposition(value: unknown): value is Composition {
  return typeof value === 'string' && (COMPOSITIONS as readonly string[]).includes(value);
}

export function isTileFit(value: unknown): value is TileFit {
  return value === 'fill' || value === 'fit';
}

/** True for the arrangements that cannot be built with xstack. */
export function needsCompositing(composition: Composition): boolean {
  return composition !== 'grid';
}

export interface Frame {
  readonly width: number;
  readonly height: number;
}

/** The widest the small column in `speaker` may be, as a share of the frame. */
const SPEAKER_COLUMN_SHARE = 0.3;

/** The tallest the filmstrip in `spotlight` may be, as a share of the frame. */
const SPOTLIGHT_STRIP_SHARE = 0.26;

/** Small tiles are drawn at the sources' own shape, so they read as cameras. */
const TILE_ASPECT = 16 / 9;

/** Where each tile sits in an equal grid, in output pixels. */
export function cellBoxes(count: number, frame: Frame, padding: number): CellBox[] {
  const layout = gridLayout(count);
  const cellWidth = Math.floor(frame.width / layout.cols);
  const cellHeight = Math.floor(frame.height / layout.rows);
  const boxes: CellBox[] = [];
  for (let index = 0; index < count; index += 1) {
    const col = index % layout.cols;
    const row = Math.floor(index / layout.cols);
    boxes.push({
      x: col * cellWidth + padding,
      y: row * cellHeight + padding,
      width: even(cellWidth - padding * 2),
      height: even(cellHeight - padding * 2),
    });
  }
  return boxes;
}

/**
 * One large tile and a column of small ones down the right.
 *
 * The small tiles keep a 16:9 shape and shrink as the count grows, rather than
 * each taking a fixed share of the height: five of them filling 1080 pixels
 * would be 216 tall and nearly three times as wide as they are high, which
 * stops looking like a camera and starts looking like a mistake. They are
 * centred vertically, so a two-person speaker layout does not leave one small
 * tile stranded at the top.
 */
function speakerBoxes(count: number, frame: Frame, padding: number): CellBox[] {
  const gap = Math.max(padding, 0);
  const smallCount = count - 1;
  if (smallCount <= 0) {
    return [
      {
        x: evenOffset(gap),
        y: evenOffset(gap),
        width: even(frame.width - gap * 2),
        height: even(frame.height - gap * 2),
      },
    ];
  }

  const availableHeight = frame.height - gap * (smallCount + 1);
  const columnCap = Math.max(2, frame.width * SPEAKER_COLUMN_SHARE - gap * 2);
  const tileHeight = even(
    Math.min(availableHeight / smallCount, columnCap / TILE_ASPECT),
  );
  const tileWidth = even(tileHeight * TILE_ASPECT);
  const columnWidth = tileWidth + gap * 2;

  const big: CellBox = {
    x: evenOffset(gap),
    y: evenOffset(gap),
    width: even(frame.width - columnWidth - gap),
    height: even(frame.height - gap * 2),
  };

  const stackHeight = tileHeight * smallCount + gap * (smallCount - 1);
  const top = (frame.height - stackHeight) / 2;
  const left = frame.width - columnWidth + gap;

  const boxes: CellBox[] = [big];
  for (let index = 0; index < smallCount; index += 1) {
    boxes.push({
      x: evenOffset(left),
      y: evenOffset(top + index * (tileHeight + gap)),
      width: tileWidth,
      height: tileHeight,
    });
  }
  return boxes;
}

/** One large tile across the top, everyone else in a strip beneath it. */
function spotlightBoxes(count: number, frame: Frame, padding: number): CellBox[] {
  const gap = Math.max(padding, 0);
  const smallCount = count - 1;
  if (smallCount <= 0) {
    return [
      {
        x: evenOffset(gap),
        y: evenOffset(gap),
        width: even(frame.width - gap * 2),
        height: even(frame.height - gap * 2),
      },
    ];
  }

  const availableWidth = frame.width - gap * (smallCount + 1);
  const tileWidth = even(
    Math.min(availableWidth / smallCount, frame.height * SPOTLIGHT_STRIP_SHARE * TILE_ASPECT),
  );
  const tileHeight = even(tileWidth / TILE_ASPECT);

  const big: CellBox = {
    x: evenOffset(gap),
    y: evenOffset(gap),
    width: even(frame.width - gap * 2),
    height: even(frame.height - tileHeight - gap * 3),
  };

  const stackWidth = tileWidth * smallCount + gap * (smallCount - 1);
  const left = (frame.width - stackWidth) / 2;
  const top = frame.height - gap - tileHeight;

  const boxes: CellBox[] = [big];
  for (let index = 0; index < smallCount; index += 1) {
    boxes.push({
      x: evenOffset(left + index * (tileWidth + gap)),
      y: evenOffset(top),
      width: tileWidth,
      height: tileHeight,
    });
  }
  return boxes;
}

/**
 * The cells for one arrangement, in TILE ORDER.
 *
 * `focusIndex` names which tile gets the large cell in the arrangements that
 * have one. It is an index into the caller's tile list, and the result is
 * returned in that same order — so the caller never has to reorder its tiles,
 * its audio, its masks or its labels to match, which is precisely the kind of
 * reordering that puts one person's name under another person's face.
 */
export function compositionBoxes(
  composition: Composition,
  count: number,
  frame: Frame,
  padding: number,
  focusIndex = 0,
): CellBox[] {
  if (count <= 0) throw new Error('A layout needs at least one participant');
  if (composition === 'grid') return cellBoxes(count, frame, padding);

  const positional =
    composition === 'speaker'
      ? speakerBoxes(count, frame, padding)
      : spotlightBoxes(count, frame, padding);

  // positional[0] is the large cell. Hand it to the focused tile and give the
  // rest the small cells in their own order.
  const focus = Number.isInteger(focusIndex) && focusIndex >= 0 && focusIndex < count
    ? focusIndex
    : 0;
  const big = positional[0];
  if (!big) throw new Error('A layout needs at least one participant');
  const small = positional.slice(1);

  const boxes: CellBox[] = [];
  let taken = 0;
  for (let index = 0; index < count; index += 1) {
    if (index === focus) {
      boxes.push(big);
      continue;
    }
    const box = small[taken];
    taken += 1;
    if (box) boxes.push(box);
  }
  return boxes;
}

/** A tile's own recorded shape, which is what `fit` needs to letterbox it. */
export interface SizedTile {
  readonly width: number;
  readonly height: number;
}

export interface LayoutOptions {
  readonly composition?: Composition;
  readonly focusIndex?: number;
}

/**
 * The rectangle each tile actually occupies.
 *
 * With `fill` that is the whole cell. With `fit` it is the largest rectangle
 * of the track's own shape that fits inside the cell, centred -- which is what
 * lets a background show around it instead of a black bar.
 *
 * A track whose size is unknown gets the whole cell and is letterboxed inside
 * it by ffmpeg instead; the result looks the same against a flat colour and
 * only differs against a background image.
 */
export function tileRects(
  tiles: readonly SizedTile[],
  frame: Frame,
  padding: number,
  fit: TileFit,
  options: LayoutOptions = {},
): CellBox[] {
  const boxes = compositionBoxes(
    options.composition ?? DEFAULT_COMPOSITION,
    tiles.length,
    frame,
    padding,
    options.focusIndex ?? 0,
  );
  if (fit === 'fill') return boxes;

  return boxes.map((box, index) => {
    const tile = tiles[index];
    if (!tile?.width || !tile.height) return box;
    // Falling back to the cell is still right for a zero or missing size --
    // a tile of unknown shape cannot be fitted -- but it is now unreachable
    // from the render script, which always knows.
    const scale = Math.min(box.width / tile.width, box.height / tile.height);
    const width = even(tile.width * scale);
    const height = even(tile.height * scale);
    return {
      x: box.x + evenOffset((box.width - width) / 2),
      y: box.y + evenOffset((box.height - height) / 2),
      width,
      height,
    };
  });
}
