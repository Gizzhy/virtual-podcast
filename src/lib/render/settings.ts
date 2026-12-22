import { isEnhanceLevel, type EnhanceLevel } from './audio';
import {
  CAPTION_POSITIONS,
  CAPTION_SIZES,
  DEFAULT_CAPTION_SETTINGS,
  isCaptionPosition,
  type CaptionPosition,
  type CaptionSettings,
  type CaptionSize,
} from './captions';
import {
  isComposition,
  isTileFit,
  DEFAULT_COMPOSITION,
  DEFAULT_TILE_FIT,
  type Composition,
  type TileFit,
} from './layout';

/**
 * What the finished grid should look like, chosen in the app and obeyed by the
 * render.
 *
 * These used to be command-line flags only, which meant the decision was made
 * in a terminal with no picture of the result and re-made from memory on every
 * re-render. They are now a document on the session: the settings page writes
 * them, `npm run render -- <sessionId>` reads them, and a flag typed on the
 * command line still wins over both.
 *
 * Pure and dependency-free on purpose. The browser validates with the same
 * function the render script does, so a value the page accepts cannot be a
 * value the render rejects.
 */

/**
 * A #rrggbb colour, which is the only form ffmpeg and CSS both take plainly.
 *
 * Stricter than commands.ts’s isHexColour, which tolerates a missing `#`
 * because a human types `--background 101014`. Stored settings are written by
 * the app, so they can be held to one spelling.
 */
export function isBackdropColour(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

/**
 * What sits behind the tiles.
 *
 * `none` is not the same as a black colour. With no backdrop an equal grid is
 * butted together with xstack and fills the frame edge to edge — no padding,
 * no rounded corners, and none of the per-pixel compositing the other three
 * cost. It is the cheapest render and it stays the default.
 */
export type Backdrop =
  | { readonly kind: 'none' }
  | { readonly kind: 'colour'; readonly colour: string }
  | { readonly kind: 'preset'; readonly id: string }
  /**
   * A path on the machine doing the rendering, from `--background /some.jpg`.
   *
   * Only the command line can produce one, and it is deliberately not storable:
   * a session is rendered on whatever machine is free, and a path that exists
   * on one laptop is a broken render on another. Saving one is refused with
   * that said out loud rather than silently defaulted.
   */
  | { readonly kind: 'file'; readonly path: string }
  | {
      readonly kind: 'image';
      /** The host's uploaded image, for the settings page to name it. */
      readonly backdropId: string;
      /**
       * Where it actually is. Stored beside the id rather than looked up, so a
       * render does not depend on a second document still existing — and so
       * the report can say exactly which object it drew.
       */
      readonly r2Key: string;
    };

export interface PresetBackdrop {
  readonly id: string;
  readonly label: string;
  /**
   * Served to the browser at /backdrops/<file> and read from disk by the
   * render at public/backdrops/<file>. One copy, two readers: a second copy
   * under assets/ would eventually drift from this one.
   */
  readonly file: string;
}

export const PRESET_BACKDROPS: readonly PresetBackdrop[] = [
  { id: 'dusk', label: 'Dusk', file: 'dusk.jpg' },
];

export function findPreset(id: string): PresetBackdrop | null {
  return PRESET_BACKDROPS.find((preset) => preset.id === id) ?? null;
}

/** Where the render reads a preset from, relative to the project root. */
export function presetPath(preset: PresetBackdrop): string {
  return `public/backdrops/${preset.file}`;
}

/** Where the browser reads the same file from. */
export function presetUrl(preset: PresetBackdrop): string {
  return `/backdrops/${preset.file}`;
}

/**
 * Flat colours worth offering, dark enough that a webcam still reads as the
 * brightest thing in the frame.
 */
export const BACKDROP_COLOURS: readonly { readonly label: string; readonly colour: string }[] = [
  { label: 'Ink', colour: '#101014' },
  { label: 'Slate', colour: '#1b2027' },
  { label: 'Forest', colour: '#13231c' },
  { label: 'Plum', colour: '#201824' },
  { label: 'Clay', colour: '#241c17' },
];

export interface RenderSettings {
  readonly composition: Composition;
  /**
   * Who gets the large tile, by uid.
   *
   * By uid and never by name. Display names are typed by guests, are not
   * unique and are under nobody's control; "focus on Gideon Akinlotan" in a
   * session with two of them is not a question this project is willing to
   * answer by guessing. Null means the first participant in render order.
   */
  readonly focusParticipantUid: string | null;
  readonly fit: TileFit;
  readonly backdrop: Backdrop;
  readonly labels: boolean;
  readonly enhance: EnhanceLevel;
  /** On-screen captions. Off unless asked for: transcription is not free. */
  readonly captions: CaptionSettings;
  /** Gap between a tile and the edge of its cell, in pixels at 1080p. */
  readonly cellPadding: number;
  readonly cornerRadius: number;
}

export const DEFAULT_RENDER_SETTINGS: RenderSettings = {
  composition: DEFAULT_COMPOSITION,
  focusParticipantUid: null,
  fit: DEFAULT_TILE_FIT,
  backdrop: { kind: 'none' },
  labels: false,
  enhance: 'light',
  captions: DEFAULT_CAPTION_SETTINGS,
  cellPadding: 24,
  cornerRadius: 24,
};

export const MAX_CELL_PADDING = 120;
export const MAX_CORNER_RADIUS = 120;

export interface ParsedRenderSettings {
  readonly settings: RenderSettings;
  /**
   * Everything that could not be read, in plain words.
   *
   * Parsing never throws. A settings document written by an older version of
   * the app, or hand-edited in the Firestore console, must not be able to stop
   * a render that would otherwise work — it should produce a default and a
   * sentence saying so. The API route is the place that refuses bad input,
   * because there a human is waiting and can fix it.
   */
  readonly problems: readonly string[];
}

function parseBackdrop(value: unknown, problems: string[]): Backdrop {
  if (value === null || value === undefined) return DEFAULT_RENDER_SETTINGS.backdrop;
  if (typeof value !== 'object') {
    problems.push('the backdrop was not an object; using no backdrop');
    return DEFAULT_RENDER_SETTINGS.backdrop;
  }
  const record = value as Record<string, unknown>;
  switch (record.kind) {
    case 'none':
      return { kind: 'none' };
    case 'colour':
      if (!isBackdropColour(record.colour)) {
        problems.push(`backdrop colour "${String(record.colour)}" is not #rrggbb; using no backdrop`);
        return { kind: 'none' };
      }
      return { kind: 'colour', colour: record.colour.toLowerCase() };
    case 'preset': {
      const id = typeof record.id === 'string' ? record.id : '';
      if (!findPreset(id)) {
        problems.push(`backdrop preset "${id}" is not one this build knows; using no backdrop`);
        return { kind: 'none' };
      }
      return { kind: 'preset', id };
    }
    case 'file':
      problems.push(
        'a backdrop given as a local file path cannot be saved on a session, because the ' +
          'render may happen on a different machine; upload the image instead',
      );
      return { kind: 'none' };
    case 'image': {
      const backdropId = typeof record.backdropId === 'string' ? record.backdropId : '';
      const r2Key = typeof record.r2Key === 'string' ? record.r2Key : '';
      if (!backdropId || !r2Key) {
        problems.push('an uploaded backdrop is missing its id or its object key; using no backdrop');
        return { kind: 'none' };
      }
      return { kind: 'image', backdropId, r2Key };
    }
    default:
      problems.push(`backdrop kind "${String(record.kind)}" means nothing here; using no backdrop`);
      return { kind: 'none' };
  }
}

function parsePixels(
  value: unknown,
  fallback: number,
  max: number,
  name: string,
  problems: string[],
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    problems.push(`${name} "${String(value)}" is not a number of pixels between 0 and ${max}; using ${fallback}`);
    return fallback;
  }
  return Math.round(value);
}

/**
 * Read a settings document, whatever is actually in it.
 *
 * Every field falls back independently, so one bad value costs one default
 * rather than the whole document.
 */
export function parseRenderSettings(value: unknown): ParsedRenderSettings {
  const problems: string[] = [];
  if (value === null || value === undefined) {
    return { settings: DEFAULT_RENDER_SETTINGS, problems };
  }
  if (typeof value !== 'object') {
    return {
      settings: DEFAULT_RENDER_SETTINGS,
      problems: ['the saved settings were not an object; using the defaults'],
    };
  }
  const record = value as Record<string, unknown>;

  let composition = DEFAULT_RENDER_SETTINGS.composition;
  if (record.composition !== undefined) {
    if (isComposition(record.composition)) composition = record.composition;
    else problems.push(`layout "${String(record.composition)}" is not one this build knows; using grid`);
  }

  let fit = DEFAULT_RENDER_SETTINGS.fit;
  if (record.fit !== undefined) {
    if (isTileFit(record.fit)) fit = record.fit;
    else problems.push(`framing "${String(record.fit)}" is neither fill nor fit; using fill`);
  }

  let enhance = DEFAULT_RENDER_SETTINGS.enhance;
  if (record.enhance !== undefined) {
    if (typeof record.enhance === 'string' && isEnhanceLevel(record.enhance)) {
      enhance = record.enhance;
    } else {
      problems.push(`enhance "${String(record.enhance)}" is not off, light or strong; using light`);
    }
  }

  let labels = DEFAULT_RENDER_SETTINGS.labels;
  if (record.labels !== undefined) {
    if (typeof record.labels === 'boolean') labels = record.labels;
    else problems.push(`labels "${String(record.labels)}" is not true or false; leaving them off`);
  }

  const captions = parseCaptions(record.captions, problems);

  let focusParticipantUid = DEFAULT_RENDER_SETTINGS.focusParticipantUid;
  if (record.focusParticipantUid !== undefined && record.focusParticipantUid !== null) {
    if (typeof record.focusParticipantUid === 'string' && record.focusParticipantUid.length > 0) {
      focusParticipantUid = record.focusParticipantUid;
    } else {
      problems.push('the focused participant is not a uid; focusing the first person instead');
    }
  }

  return {
    settings: {
      composition,
      focusParticipantUid,
      fit,
      backdrop: parseBackdrop(record.backdrop, problems),
      labels,
      enhance,
      captions,
      cellPadding: parsePixels(
        record.cellPadding,
        DEFAULT_RENDER_SETTINGS.cellPadding,
        MAX_CELL_PADDING,
        'tile spacing',
        problems,
      ),
      cornerRadius: parsePixels(
        record.cornerRadius,
        DEFAULT_RENDER_SETTINGS.cornerRadius,
        MAX_CORNER_RADIUS,
        'corner radius',
        problems,
      ),
    },
    problems,
  };
}

/**
 * Which tile the large cell belongs to.
 *
 * Returns 0 — the first person in render order — when nobody is focused or the
 * focused person has no usable track in this session. Silently falling back is
 * right here: a participant who never recorded has no tile to enlarge, and
 * refusing to render the session over it would help nobody.
 */
export function focusIndexFor(
  settings: RenderSettings,
  participantUids: readonly string[],
): number {
  if (settings.focusParticipantUid === null) return 0;
  const index = participantUids.indexOf(settings.focusParticipantUid);
  return index >= 0 ? index : 0;
}

/** True when the settings ask for something behind the tiles. */
export function hasBackdrop(settings: RenderSettings): boolean {
  return settings.backdrop.kind !== 'none';
}

/**
 * The padding and corner radius actually used.
 *
 * Both are zero without a backdrop, and that is not a detail: with nothing
 * behind the tiles there is nothing for a gap to show, so an equal grid is
 * butted edge to edge and the corners stay square. Stated once, here, because
 * the preview and the render both have to agree about it — a preview with
 * gaps around a render without them would be worse than no preview.
 */
export function frameGeometry(settings: RenderSettings): {
  readonly padding: number;
  readonly radius: number;
} {
  if (!hasBackdrop(settings)) return { padding: 0, radius: 0 };
  return { padding: settings.cellPadding, radius: settings.cornerRadius };
}

/** One line describing a backdrop, for the report and the console. */
export function describeBackdrop(backdrop: Backdrop): string {
  switch (backdrop.kind) {
    case 'none':
      return 'none';
    case 'colour':
      return backdrop.colour;
    case 'preset':
      return `preset ${backdrop.id}`;
    case 'file':
      return backdrop.path;
    case 'image':
      return backdrop.r2Key;
  }
}

/**
 * Read the caption settings off a stored document.
 *
 * Lenient like everything else here: each field defaults on its own and says
 * what it could not read, because a render must not stop over a caption size
 * it does not recognise. The one thing it will not do is turn captions ON for
 * a document it cannot understand — an unreadable captions field leaves them
 * off, since the cost of guessing wrong in that direction is a transcription
 * run nobody asked for.
 */
function parseCaptions(value: unknown, problems: string[]): CaptionSettings {
  if (value === undefined || value === null) return DEFAULT_CAPTION_SETTINGS;
  if (typeof value !== 'object' || Array.isArray(value)) {
    problems.push('captions is not an object; leaving captions off');
    return DEFAULT_CAPTION_SETTINGS;
  }
  const record = value as Record<string, unknown>;

  let enabled = DEFAULT_CAPTION_SETTINGS.enabled;
  if (record.enabled !== undefined) {
    if (typeof record.enabled === 'boolean') enabled = record.enabled;
    else problems.push(`captions.enabled "${String(record.enabled)}" is not true or false; leaving captions off`);
  }

  let speakerNames = DEFAULT_CAPTION_SETTINGS.speakerNames;
  if (record.speakerNames !== undefined) {
    if (typeof record.speakerNames === 'boolean') speakerNames = record.speakerNames;
    else problems.push(`captions.speakerNames "${String(record.speakerNames)}" is not true or false; hiding names`);
  }

  let size = DEFAULT_CAPTION_SETTINGS.size;
  if (record.size !== undefined) {
    if (typeof record.size === 'string' && (CAPTION_SIZES as readonly string[]).includes(record.size)) {
      size = record.size as CaptionSize;
    } else {
      problems.push(`captions.size "${String(record.size)}" is not ${CAPTION_SIZES.join(', ')}; using medium`);
    }
  }

  let position: CaptionPosition = DEFAULT_CAPTION_SETTINGS.position;
  if (record.position !== undefined) {
    if (isCaptionPosition(record.position)) position = record.position;
    else {
      problems.push(
        `captions.position "${String(record.position)}" is not ` +
          `${CAPTION_POSITIONS.join(', ')}; placing them automatically`,
      );
    }
  }

  return { enabled, speakerNames, size, position };
}

/** One line describing the whole lot, for the console and the report. */
export function describeSettings(settings: RenderSettings): string {
  return [
    settings.composition,
    settings.fit,
    `backdrop ${describeBackdrop(settings.backdrop)}`,
    settings.labels ? 'labels' : 'no labels',
    `enhance ${settings.enhance}`,
    settings.captions.enabled
      ? `captions ${settings.captions.size} ${settings.captions.position}` +
        `${settings.captions.speakerNames ? ' with names' : ''}`
      : 'no captions',
  ].join(' · ');
}

/**
 * The command to run, as the settings page offers it for copying.
 *
 * Deliberately short: everything the page can set lives on the session now, so
 * the command names the session and nothing else. `--hw` is not a setting
 * because it is a fact about the machine doing the rendering, not about the
 * video — the same session rendered on a Linux box must not try VideoToolbox
 * because a Mac saved the settings.
 */
export function renderCommand(sessionId: string, options: { hardware?: boolean } = {}): string {
  return `npm run render -- ${sessionId}${options.hardware === false ? '' : ' --hw'}`;
}

/**
 * The same settings written out as flags.
 *
 * For the case the short command cannot serve: trying a variation without
 * saving it, or rendering a session whose settings you want to read at a
 * glance from your shell history.
 */
export function renderCommandWithFlags(
  sessionId: string,
  settings: RenderSettings,
  options: { hardware?: boolean; backdropPath?: string } = {},
): string {
  const flags: string[] = ['--ignore-settings'];
  if (options.hardware !== false) flags.push('--hw');
  flags.push('--compose', settings.composition);
  flags.push('--layout', settings.fit);
  flags.push('--enhance', settings.enhance);
  flags.push(settings.labels ? '--labels' : '--no-labels');
  flags.push(settings.captions.enabled ? '--captions' : '--no-captions');
  if (settings.captions.enabled) {
    flags.push('--caption-size', settings.captions.size);
    flags.push('--caption-position', settings.captions.position);
    if (settings.captions.speakerNames) flags.push('--caption-names');
    else flags.push('--no-caption-names');
  }

  switch (settings.backdrop.kind) {
    case 'none':
      flags.push('--no-background');
      break;
    case 'colour':
      flags.push('--background', settings.backdrop.colour);
      break;
    case 'preset': {
      const preset = findPreset(settings.backdrop.id);
      flags.push('--background', preset ? presetPath(preset) : settings.backdrop.id);
      break;
    }
    case 'file':
      flags.push('--background', settings.backdrop.path);
      break;
    case 'image':
      // An uploaded backdrop only exists in R2, so a flag cannot name it
      // without a local copy; say where it would have to come from.
      flags.push('--background', options.backdropPath ?? `<download ${settings.backdrop.r2Key}>`);
      break;
  }

  if (settings.backdrop.kind !== 'none') {
    flags.push('--cell-padding', String(settings.cellPadding));
    flags.push('--corner-radius', String(settings.cornerRadius));
  }

  return `npm run render -- ${sessionId} ${flags.join(' ')}`;
}
