import { gridLayout, xstackLayout, type ParticipantPlan } from './plan';
import { escapeFilterValue } from './audio';
import { labelPlacement, type LabelImage } from './labels';

/**
 * ffmpeg argument lists, built as data.
 *
 * Separated from the script that runs them so the filter graphs can be
 * inspected and exercised without a recorded session to hand. A filter_complex
 * is the kind of thing that is either exactly right or silently produces a
 * video with somebody's audio against somebody else's picture, and the second
 * case is not visible until a human watches the whole thing.
 */

export interface RenderGeometry {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly sampleRate: number;
  /**
   * x264 speed/size trade-off, and the single biggest lever on how long a
   * render takes. "medium" at crf 18 runs at roughly real time per track on an
   * Apple-silicon Mac, so a four-person hour is most of an afternoon;
   * "veryfast" is several times quicker for a larger file and no difference
   * anyone will see in an editing master.
   */
  readonly preset?: string;
  readonly crf?: number;
  /**
   * Encode with Apple's VideoToolbox block instead of libx264.
   *
   * Several times faster and effectively free in CPU terms, at a quality
   * libx264 would beat for the same file size. For editing masters cut from an
   * 8 Mbps webcam source that trade is usually worth making; for the keeper
   * render it may not be.
   */
  readonly hardware?: boolean;
}

export const DEFAULT_GEOMETRY: RenderGeometry = {
  width: 1920,
  height: 1080,
  fps: 30,
  sampleRate: 48_000,
  preset: 'medium',
  crf: 18,
  hardware: false,
};

/** The VideoToolbox encoder, when the hardware is there to run it. */
export const HARDWARE_ENCODER = 'h264_videotoolbox';

/**
 * Approximate x264 CRF as a VideoToolbox quality value.
 *
 * The two scales are unrelated and run in opposite directions: CRF is 0-51
 * with lower meaning better, VideoToolbox quality is 1-100 with higher meaning
 * better. This keeps one `--crf` flag meaningful under both encoders rather
 * than making the flag mean nothing in hardware mode. It is a mapping, not an
 * equivalence — the same number will not produce the same file size.
 */
export function hardwareQuality(crf: number): number {
  return Math.min(100, Math.max(1, Math.round(100 - crf * 1.8)));
}

/**
 * Video encoder arguments.
 *
 * `-allow_sw 1` matters: without it VideoToolbox fails outright on a machine
 * with no hardware encoder rather than falling back to its own software path.
 */
export function videoEncoderArgs(geometry: RenderGeometry, crf: number): string[] {
  if (geometry.hardware) {
    return [
      '-c:v',
      HARDWARE_ENCODER,
      '-q:v',
      String(hardwareQuality(crf)),
      '-profile:v',
      'high',
      '-allow_sw',
      '1',
      '-pix_fmt',
      'yuv420p',
    ];
  }
  return [
    '-c:v',
    'libx264',
    '-preset',
    geometry.preset ?? 'medium',
    '-crf',
    String(crf),
    '-pix_fmt',
    'yuv420p',
  ];
}

/**
 * The canvas one person's track is rendered at: their own recorded resolution.
 *
 * Per-person tracks keep what the camera actually delivered — 720p stays 720p —
 * because these are the files that get edited, and upscaling them to 1080p
 * invents detail while tripling the size. Only the grid scales, since it has to
 * fit everybody into one frame.
 *
 * Somebody with several segments can have several resolutions, from a
 * mid-session drift or a different camera after rejoining. The canvas is the
 * largest of each dimension, so nothing is ever downscaled and a smaller
 * segment is letterboxed into it.
 */
export function nativeCanvas(
  sizes: readonly { readonly width: number; readonly height: number }[],
  fallback: { readonly width: number; readonly height: number },
): { width: number; height: number } {
  const usable = sizes.filter((size) => size.width > 0 && size.height > 0);
  if (usable.length === 0) return { width: even(fallback.width), height: even(fallback.height) };
  return {
    width: even(Math.max(...usable.map((size) => size.width))),
    height: even(Math.max(...usable.map((size) => size.height))),
  };
}

/** ffmpeg speaks seconds; everything upstream of it speaks milliseconds. */
export function seconds(ms: number): string {
  return (ms / 1_000).toFixed(3);
}

/**
 * Even dimensions, which H.264's 4:2:0 chroma subsampling requires.
 *
 * An odd width here fails at encode time with "width not divisible by 2", long
 * after the download and remux have been paid for.
 */
export function even(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

export function remuxArgs(source: string, destination: string): string[] {
  // -fflags +genpts rebuilds timestamps. Files assembled from MediaRecorder
  // chunks, especially ones cut short by a crash, can carry a damaged index and
  // timestamps that do not start at zero; trimming or concatenating such a file
  // misaligns it silently.
  return ['-fflags', '+genpts', '-i', source, '-map', '0', '-c', 'copy', '-y', destination];
}

export interface ParticipantOutputs {
  readonly mp4: string;
  readonly wav: string;
}

/**
 * One participant's whole track: their segments at their own times, with black
 * and silence in between, encoded to mp4 and wav in a single pass.
 *
 * Both outputs come from the same filter graph, so the wav holds exactly the
 * audio the mp4 was made from rather than a second rendering that is merely
 * expected to match.
 */
export function participantArgs(
  participant: ParticipantPlan,
  files: ReadonlyMap<string, string>,
  outputs: ParticipantOutputs,
  geometry: RenderGeometry = DEFAULT_GEOMETRY,
): string[] {
  if (participant.pieces.length === 0) {
    throw new Error(`${participant.slug} has nothing to render`);
  }

  const { width, height, fps, sampleRate } = geometry;
  const crf = geometry.crf ?? 18;
  const args: string[] = ['-y'];
  const filters: string[] = [];
  let input = 0;

  participant.pieces.forEach((piece, index) => {
    if (piece.kind === 'gap') {
      const duration = seconds(piece.durationMs);
      args.push('-f', 'lavfi', '-t', duration, '-i', `color=c=black:s=${width}x${height}:r=${fps}`);
      const videoInput = input;
      input += 1;
      args.push(
        '-f',
        'lavfi',
        '-t',
        duration,
        '-i',
        `anullsrc=channel_layout=mono:sample_rate=${sampleRate}`,
      );
      const audioInput = input;
      input += 1;
      filters.push(`[${videoInput}:v]fps=${fps},setsar=1,format=yuv420p[v${index}]`);
      filters.push(
        `[${audioInput}:a]aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=mono[a${index}]`,
      );
      return;
    }

    const file = files.get(piece.trackId);
    if (!file) throw new Error(`No downloaded file for track ${piece.trackId}`);
    // -ss before -i so the discarded head is never decoded into the graph.
    if (piece.trimStartMs > 0) args.push('-ss', seconds(piece.trimStartMs));
    args.push('-t', seconds(piece.durationMs), '-i', file);
    const source = input;
    input += 1;

    // fps= rather than -r on the input: cameras deliver 15-24 fps in dim light,
    // and -r on an input reinterprets the timestamps instead of retiming the
    // frames, which speeds the person up or slows them down.
    //
    // force_original_aspect_ratio with pad rather than a bare scale: a camera
    // that delivered 4:3, or dropped resolution mid-session, must be
    // letterboxed, not stretched.
    filters.push(
      `[${source}:v]fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${index}]`,
    );
    // async=1 lets aresample pad or stretch to hold audio against the video
    // clock; webcam capture drifts measurably over an hour.
    //
    // Mono here is the answer to Windows webcams ignoring a mono capture
    // request: channel count is normalised in the render rather than forced at
    // capture, because channelCount:{exact:1} makes getUserMedia reject
    // outright and locks that person out of the session.
    filters.push(
      `[${source}:a]aresample=${sampleRate}:async=1,` +
        `aformat=sample_fmts=fltp:sample_rates=${sampleRate}:channel_layouts=mono[a${index}]`,
    );
  });

  const pairs = participant.pieces.map((_piece, index) => `[v${index}][a${index}]`).join('');
  filters.push(`${pairs}concat=n=${participant.pieces.length}:v=1:a=1[vout][amid]`);
  // A filter output may only be mapped once, and this audio feeds two files.
  filters.push('[amid]asplit=2[aout][awav]');

  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    ...videoEncoderArgs(geometry, crf),
    '-r',
    String(fps),
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ac',
    '1',
    '-movflags',
    '+faststart',
    outputs.mp4,
    '-map',
    '[awav]',
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(sampleRate),
    '-ac',
    '1',
    outputs.wav,
  );

  return args;
}

export interface GridTile {
  readonly slug: string;
  readonly mp4: string;
  /** Shown by --labels. Falls back to the slug. */
  readonly displayName?: string;
  /**
   * The rendered track's own size.
   *
   * Required, not optional, and that is deliberate. It was optional once, and
   * the render script simply never passed it: every fitted tile silently fell
   * back to its whole cell, so the bars ended up INSIDE the rounded corners
   * and hid the background instead of letting it through. The end-to-end test
   * passed throughout, because the test built its tiles by hand and supplied
   * what the real caller had forgotten. Making it required moves that class of
   * mistake to compile time.
   */
  readonly width: number;
  readonly height: number;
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
 * The colour behind a letterboxed tile when there is no --background.
 *
 * Not black: black reads as a broken video rather than a deliberate frame,
 * and against a dark grey the picture still has an edge.
 */
export const DEFAULT_FRAME_COLOUR = '#101014';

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
  tiles: readonly GridTile[],
  geometry: { readonly width: number; readonly height: number },
  padding: number,
  fit: TileFit,
): CellBox[] {
  const boxes = cellBoxes(tiles.length, geometry, padding);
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
      // Even offsets as well as even sizes: an overlay on an odd coordinate
      // lands on half a chroma sample and softens the whole tile.
      x: box.x + even((box.width - width) / 2),
      y: box.y + even((box.height - height) / 2),
      width,
      height,
    };
  });
}

/** Scale a source into a box, either cropping to fill it or padding to fit. */
export function tileScaleFilter(
  width: number,
  height: number,
  fit: TileFit,
  padColour: string,
): string {
  if (fit === 'fill') {
    return (
      `scale=${width}:${height}:force_original_aspect_ratio=increase,` +
      `crop=${width}:${height}`
    );
  }
  return (
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=${hexToFfmpegColour(padColour)}`
  );
}

/** Stack the finished per-person tracks into one grid. */
export interface GridOptions {
  /** Background image or colour, with tile padding and rounded corners. */
  readonly style?: FrameStyle;
  /**
   * Rounded-corner masks, one per tile in tile order. Required when style is
   * set. They are per tile rather than one shared mask because a letterboxed
   * tile occupies a smaller rectangle than its cell, and the mask has to match
   * the picture, not the cell -- otherwise the rounded corners would be cut
   * around the black bars instead of around the shot.
   */
  readonly maskPaths?: readonly string[];
  /** How a tile that is not its cell's shape is handled. */
  readonly fit?: TileFit;
  /** Shows behind a letterboxed tile when there is no background image. */
  readonly frameColour?: string;
  /** Draw each person's name on their tile. */
  readonly labels?: LabelStyle;
  /**
   * Audio to mix instead of the tiles' own.
   *
   * Used for enhanced tracks: the tile mp4s deliberately keep their raw audio,
   * so the polished mix has to be built from the separate wavs.
   */
  readonly audioFiles?: readonly string[];
  /** Extra stages applied to the mix, e.g. loudness normalisation. */
  readonly mixStages?: readonly string[];
}

/**
 * Stack the finished per-person tracks into one grid.
 *
 * Two ways of assembling it. Without a background, xstack butts the cells
 * together, which is fast and exactly fills the frame. With one, each tile is
 * inset, given rounded corners through an alpha mask, and composited onto the
 * background with overlay — which costs real time per frame, because alpha
 * compositing is per-pixel work that xstack never has to do.
 */
export function gridArgs(
  tiles: readonly GridTile[],
  durationMs: number,
  output: string,
  geometry: RenderGeometry = DEFAULT_GEOMETRY,
  options: GridOptions = {},
): string[] {
  if (tiles.length === 0) throw new Error('The grid needs at least one track');
  const fit = options.fit ?? DEFAULT_TILE_FIT;
  const frameColour = options.frameColour ?? DEFAULT_FRAME_COLOUR;
  if (options.style && !options.maskPaths) {
    throw new Error('A background needs rounded-corner masks; build them with roundedMaskArgs');
  }
  if (options.style && options.maskPaths && options.maskPaths.length !== tiles.length) {
    throw new Error(
      `Got ${options.maskPaths.length} mask(s) for ${tiles.length} tile(s); ` +
        'they must match, in tile order',
    );
  }
  if (options.audioFiles && options.audioFiles.length !== tiles.length) {
    throw new Error(
      `Got ${options.audioFiles.length} audio file(s) for ${tiles.length} tile(s); they must match`,
    );
  }
  if (
    options.labels?.engine === 'image' &&
    options.labels.images.length !== tiles.length
  ) {
    throw new Error(
      `Got ${options.labels.images.length} label image(s) for ${tiles.length} tile(s); ` +
        'they must match, in tile order',
    );
  }

  const { width, height, fps } = geometry;
  // The grid is a reference copy, not an editing master, so it is encoded a
  // notch lighter than the per-person tracks.
  const crf = (geometry.crf ?? 18) + 2;
  const duration = seconds(durationMs);

  const args: string[] = ['-y'];
  const filters: string[] = [];
  let input = 0;

  // Video from the tiles, audio from the tiles unless replaced.
  const tileInputs: number[] = [];
  for (const tile of tiles) {
    args.push('-i', tile.mp4);
    tileInputs.push(input);
    input += 1;
  }

  const audioLabels: string[] = [];
  if (options.audioFiles) {
    for (const file of options.audioFiles) {
      args.push('-i', file);
      audioLabels.push(`[${input}:a]`);
      input += 1;
    }
  } else {
    for (const index of tileInputs) audioLabels.push(`[${index}:a]`);
  }

  if (options.style) {
    const { style } = options;
    const boxes = tileRects(tiles, geometry, style.cellPadding, fit);

    // Background: an image is scaled to cover and cropped, so it fills the
    // frame without distortion whatever shape it arrived in.
    if (isHexColour(style.background)) {
      args.push(
        '-f',
        'lavfi',
        '-t',
        duration,
        '-i',
        `color=c=${hexToFfmpegColour(style.background)}:s=${width}x${height}:r=${fps}`,
      );
      filters.push(`[${input}:v]setsar=1,format=rgba[bg0]`);
    } else {
      args.push('-loop', '1', '-framerate', String(fps), '-t', duration, '-i', style.background);
      filters.push(
        `[${input}:v]scale=${width}:${height}:force_original_aspect_ratio=increase,` +
          `crop=${width}:${height},setsar=1,format=rgba[bg0]`,
      );
    }
    input += 1;

    // One mask input per tile. They may well be the same file, but each
    // filter output can only be consumed once, so they are read separately
    // rather than split -- and when the tiles are different shapes under
    // `fit`, the masks genuinely differ.
    const maskInputs = (options.maskPaths ?? []).map((maskPath) => {
      args.push('-loop', '1', '-framerate', String(fps), '-t', duration, '-i', maskPath);
      const index = input;
      input += 1;
      return index;
    });

    boxes.forEach((box, index) => {
      filters.push(`[${maskInputs[index]}:v]format=gray[m${index}]`);
      filters.push(
        `[${tileInputs[index]}:v]${tileScaleFilter(box.width, box.height, fit, frameColour)},` +
          `setsar=1,format=rgba[t${index}]`,
      );
      filters.push(`[t${index}][m${index}]alphamerge[r${index}]`);
      filters.push(`[bg${index}][r${index}]overlay=${box.x}:${box.y}[bg${index + 1}]`);
    });

    filters.push(`[bg${tiles.length}]format=yuv420p[composited]`);
  } else {
    const layout = gridLayout(tiles.length);
    const cellWidth = even(width / layout.cols);
    const cellHeight = even(height / layout.rows);
    const cells: string[] = [];

    tiles.forEach((_tile, index) => {
      filters.push(
        `[${tileInputs[index]}:v]${tileScaleFilter(cellWidth, cellHeight, fit, frameColour)},` +
          `setsar=1[c${index}]`,
      );
      cells.push(`[c${index}]`);
    });

    // Empty cells, e.g. five people in a 3x2: xstack wants a full rectangle.
    for (let blank = 0; blank < layout.blanks; blank += 1) {
      args.push(
        '-f',
        'lavfi',
        '-t',
        duration,
        '-i',
        `color=c=${hexToFfmpegColour(frameColour)}:s=${cellWidth}x${cellHeight}:r=${fps}`,
      );
      filters.push(`[${input}:v]setsar=1[c${tiles.length + blank}]`);
      cells.push(`[c${tiles.length + blank}]`);
      input += 1;
    }

    const cellCount = layout.cols * layout.rows;
    if (cellCount === 1) {
      filters.push(`${cells.join('')}null[grid]`);
    } else {
      filters.push(
        `${cells.join('')}xstack=inputs=${cellCount}:` +
          `layout=${xstackLayout(layout, cellWidth, cellHeight)}[grid]`,
      );
    }

    // Rounding each cell to an even size can leave the stack a pixel or two
    // short of the canvas; centre it rather than scaling it back up.
    const stackedWidth = layout.cols * cellWidth;
    const stackedHeight = layout.rows * cellHeight;
    if (stackedWidth !== width || stackedHeight !== height) {
      filters.push(
        `[grid]pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:` +
          `color=${hexToFfmpegColour(frameColour)}[composited]`,
      );
    } else {
      filters.push('[grid]null[composited]');
    }
  }

  // Names last, drawn onto the finished composite rather than onto each tile,
  // so a rounded corner can never clip the text.
  if (options.labels?.engine === 'image') {
    const { images, inset } = options.labels;
    const boxes = tileRects(tiles, geometry, options.style?.cellPadding ?? 0, fit);

    // Each label is its own small input and its own overlay. One full-frame
    // overlay would be tidier to write and much more expensive to run:
    // overlay only touches the rectangle it is given, so a dozen 200x50 pills
    // cost a fraction of one 1920x1080 composite per frame.
    let stream = '[composited]';
    images.forEach((image, index) => {
      const box = boxes[index];
      if (!box) return;
      const at = labelPlacement(box, image, inset);
      args.push('-loop', '1', '-framerate', String(fps), '-t', duration, '-i', image.path);
      const next = index === images.length - 1 ? '[vout]' : `[lab${index}]`;
      filters.push(`${stream}[${input}:v]overlay=${at.x}:${at.y}:format=auto${next}`);
      stream = next;
      input += 1;
    });
    if (stream === '[composited]') filters.push('[composited]null[vout]');
  } else if (options.labels?.engine === 'drawtext') {
    const { labels } = options;
    const padding = options.style?.cellPadding ?? 0;
    const boxes = tileRects(tiles, geometry, padding, fit);
    const inset = Math.round(labels.fontSize * 0.6);
    const drawn = boxes.map((box, index) => {
      const tile = tiles[index];
      const text = escapeDrawtext(tile?.displayName ?? tile?.slug ?? '');
      return (
        `drawtext=fontfile=${escapeFilterValue(labels.fontFile)}:text='${text}':` +
        `x=${box.x + inset}:y=${box.y + box.height - labels.fontSize - inset * 2}:` +
        `fontsize=${labels.fontSize}:fontcolor=white:box=1:boxcolor=black@0.45:boxborderw=${inset}`
      );
    });
    filters.push(`[composited]${drawn.join(',')}[vout]`);
  } else {
    filters.push('[composited]null[vout]');
  }

  // normalize=0: amix otherwise divides every input by the number of inputs,
  // which makes a six-person mix quiet enough to sound broken.
  const mix = `${audioLabels.join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0`;
  const mixStages = options.mixStages && options.mixStages.length > 0
    ? `,${options.mixStages.join(',')}`
    : '';
  filters.push(`${mix}${mixStages}[aout]`);

  args.push(
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[vout]',
    '-map',
    '[aout]',
    ...videoEncoderArgs(geometry, crf),
    '-r',
    String(fps),
    '-c:a',
    'aac',
    '-b:a',
    '256k',
    '-ac',
    '1',
    '-movflags',
    '+faststart',
    output,
  );

  return args;
}


/**
 * A rounded-rectangle alpha mask, as a single greyscale image.
 *
 * ffmpeg has no rounded-corner filter. Building the shape per frame with geq
 * would work and would also be the slowest thing in the render, since geq
 * evaluates an expression for every pixel of every frame. Drawing it once into
 * a mask and merging that mask into each cell costs one frame of geq for the
 * whole render.
 *
 * The expression: for each pixel, measure how far it lies inside the corner
 * zone on each axis, and keep it only if that point is within the corner
 * radius. Along the straight edges one of the two distances is zero, so the
 * test passes and the edge stays square.
 */
export function roundedMaskArgs(
  width: number,
  height: number,
  radius: number,
  output: string,
): string[] {
  const r = Math.max(0, Math.min(radius, Math.floor(Math.min(width, height) / 2)));
  const inside =
    `if(lte(` +
    `pow(max(0,${r}-min(X,W-1-X)),2)+pow(max(0,${r}-min(Y,H-1-Y)),2)` +
    `,${r}*${r}),255,0)`;
  return [
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=${width}x${height}`,
    '-vf',
    // Single-quoted so the commas and colons inside the expression are not
    // read as filtergraph separators.
    `format=gray,geq=lum='${inside}'`,
    '-frames:v',
    '1',
    '-y',
    output,
  ];
}

export interface FrameStyle {
  /** An image path, or a #rrggbb colour. */
  readonly background: string;
  /** Gap between a tile and the edge of its grid cell, in pixels. */
  readonly cellPadding: number;
  readonly cornerRadius: number;
}

/**
 * How the names get drawn.
 *
 * `image` is the default and works on any ffmpeg: the labels are drawn in Node
 * and composited with `overlay`. `drawtext` is kept for builds that do have
 * freetype, where it saves writing a handful of PNGs, but it is the optional
 * path now rather than the only one -- see src/lib/render/labels for why.
 */
export type LabelStyle =
  | {
      readonly engine: 'image';
      /** One per tile, in tile order, already drawn and measured. */
      readonly images: readonly LabelImage[];
      /** Space between a label and the corner of its tile. */
      readonly inset: number;
    }
  | {
      readonly engine: 'drawtext';
      /** Absolute path to a TrueType font; drawtext cannot work without one. */
      readonly fontFile: string;
      readonly fontSize: number;
    };

export function isHexColour(value: string): boolean {
  return /^#?[0-9a-fA-F]{6}$/.test(value);
}

/** #rrggbb as ffmpeg wants it. */
export function hexToFfmpegColour(value: string): string {
  return `0x${value.replace(/^#/, '').toLowerCase()}`;
}

/**
 * Escape a string for drawtext's text= argument.
 *
 * Beyond the filtergraph's own quoting, drawtext reads '%' as the start of a
 * strftime sequence and ':' as an argument separator, so a name like "Sam: 50%"
 * would either break the graph or render as something else entirely.
 */
export function escapeDrawtext(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\u2019")
    .replace(/%/g, '\\%')
    .replace(/:/g, '\\:');
}

export interface CellBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Where each tile sits, in output pixels. */
export function cellBoxes(
  count: number,
  geometry: { readonly width: number; readonly height: number },
  padding: number,
): CellBox[] {
  const layout = gridLayout(count);
  const cellWidth = Math.floor(geometry.width / layout.cols);
  const cellHeight = Math.floor(geometry.height / layout.rows);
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
 * One pass of the audio enhancement chain.
 *
 * Two passes are needed because loudnorm can only normalise accurately once it
 * knows what it is normalising: the first pass measures and writes nothing,
 * the second applies a single known gain. A one-pass loudnorm rides the level
 * as it goes, which on speech means it pumps.
 *
 * Audio-only, so both passes together are a small fraction of what the video
 * costs — measuring twice is cheap here in a way it would not be for pictures.
 */
export function enhancePassArgs(
  input: string,
  stages: readonly string[],
  output: string | null,
  sampleRate = 48_000,
): string[] {
  const args = ['-i', input, '-af', stages.join(',')];
  if (output === null) {
    // Measuring only. -f null still runs the whole graph and prints the stats.
    return [...args, '-f', 'null', '-'];
  }
  return [
    ...args,
    '-c:a',
    'pcm_s16le',
    '-ar',
    String(sampleRate),
    '-ac',
    '1',
    '-y',
    output,
  ];
}

/** Measure a finished mix, for the normalisation pass that follows. */
export function mixMeasureArgs(
  audioFiles: readonly string[],
  stages: readonly string[],
): string[] {
  const args: string[] = [];
  for (const file of audioFiles) args.push('-i', file);
  const labels = audioFiles.map((_file, index) => `[${index}:a]`).join('');
  const graph =
    `${labels}amix=inputs=${audioFiles.length}:duration=longest:normalize=0,` +
    stages.join(',');
  return [...args, '-filter_complex', `${graph}[out]`, '-map', '[out]', '-f', 'null', '-'];
}
