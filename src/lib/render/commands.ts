import { gridLayout, xstackLayout, type ParticipantPlan } from './plan';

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
}

/** Stack the finished per-person tracks into one grid. */
export function gridArgs(
  tiles: readonly GridTile[],
  durationMs: number,
  output: string,
  geometry: RenderGeometry = DEFAULT_GEOMETRY,
): string[] {
  if (tiles.length === 0) throw new Error('The grid needs at least one track');

  const { width, height, fps } = geometry;
  // The grid is a reference copy, not an editing master, so it is encoded a
  // notch lighter than the per-person tracks.
  const crf = (geometry.crf ?? 18) + 2;
  const layout = gridLayout(tiles.length);
  const cellWidth = even(width / layout.cols);
  const cellHeight = even(height / layout.rows);

  const args: string[] = ['-y'];
  const filters: string[] = [];
  const cells: string[] = [];
  let input = 0;

  for (const tile of tiles) {
    args.push('-i', tile.mp4);
    filters.push(
      `[${input}:v]scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease,` +
        `pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1[c${input}]`,
    );
    cells.push(`[c${input}]`);
    input += 1;
  }

  const audioInputs = tiles.map((_tile, index) => `[${index}:a]`).join('');

  // Empty cells, e.g. five people in a 3x2: xstack wants a full rectangle.
  for (let blank = 0; blank < layout.blanks; blank += 1) {
    args.push(
      '-f',
      'lavfi',
      '-t',
      seconds(durationMs),
      '-i',
      `color=c=black:s=${cellWidth}x${cellHeight}:r=${fps}`,
    );
    filters.push(`[${input}:v]setsar=1[c${input}]`);
    cells.push(`[c${input}]`);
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
    filters.push(`[grid]pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2[vout]`);
  } else {
    filters.push('[grid]null[vout]');
  }

  // normalize=0: amix otherwise divides every input by the number of inputs,
  // which makes a six-person mix quiet enough to sound broken.
  filters.push(`${audioInputs}amix=inputs=${tiles.length}:duration=longest:normalize=0[aout]`);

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
    '-movflags',
    '+faststart',
    output,
  );

  return args;
}
