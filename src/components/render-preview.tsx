'use client';

import {
  captionBand,
  captionMetrics,
  CAPTION_LIMITS,
} from '@/lib/render/captions';
import { tileRects } from '@/lib/render/layout';
import { estimatedLabelHeight, LABEL_APPEARANCE, scaleAppearance } from '@/lib/render/labels';
import {
  focusIndexFor,
  frameGeometry,
  type RenderSettings,
} from '@/lib/render/settings';
import { initialsOf, type PreviewFrame } from '@/lib/preview/frames';

/**
 * What the finished grid will look like, drawn in CSS.
 *
 * Every rectangle here comes from `tileRects`, the same function that tells
 * ffmpeg where to overlay each tile. That is the whole point of the component:
 * a preview drawn by eye would be a picture of a layout nobody is going to
 * get, which is worse than no preview, because it would be believed.
 *
 * What it cannot show, and says so on the page rather than faking: the audio
 * enhancement, and the exact pixel width of a name label, which depends on the
 * font metrics and is measured in Node at render time. The caption band is
 * drawn, because where it lands is the one thing about captions a still frame
 * can honestly answer, and it was answered wrongly for a whole render before
 * anybody could see it.
 */

/** The preview is always reasoned about at 1080p and scaled by CSS. */
const FRAME = { width: 1920, height: 1080 } as const;

export interface PreviewTile {
  readonly trackId: string;
  readonly participantUid: string;
  readonly displayName: string;
  /** The track's own recorded shape, which is what `fit` letterboxes by. */
  readonly width: number;
  readonly height: number;
  readonly frame: PreviewFrame | null;
}

export interface RenderPreviewProps {
  readonly settings: RenderSettings;
  readonly tiles: readonly PreviewTile[];
  /** A URL for the chosen backdrop image, or null for a colour or none. */
  readonly backdropUrl: string | null;
  readonly loadingFrames?: boolean;
}

function percent(value: number, total: number): string {
  return `${(value / total) * 100}%`;
}

export function RenderPreview({
  settings,
  tiles,
  backdropUrl,
  loadingFrames = false,
}: RenderPreviewProps) {
  if (tiles.length === 0) {
    return (
      <div className="flex aspect-video items-center justify-center rounded-xl border border-ink-700 bg-ink-900">
        <p className="text-sm text-ink-400">No usable tracks in this session to preview.</p>
      </div>
    );
  }

  const { padding, radius } = frameGeometry(settings);
  const focusIndex = focusIndexFor(settings, tiles.map((tile) => tile.participantUid));
  const rects = tileRects(tiles, FRAME, padding, settings.fit, {
    composition: settings.composition,
    focusIndex,
  });
  const appearance = scaleAppearance(LABEL_APPEARANCE, FRAME.height);

  // The caption band, from the same call the render makes. Label boxes are
  // rebuilt here rather than read off the DOM: only their TOP edge matters to
  // the band, and that is the tile's bottom less the inset and one label
  // height, none of which depends on the name in it.
  const labelHeight = estimatedLabelHeight(appearance);
  const captionMetricsFor = captionMetrics(FRAME, settings.captions.size);
  const band = captionBand(FRAME, captionMetricsFor, CAPTION_LIMITS.maxLines, {
    position: settings.captions.position,
    tileBoxes: rects,
    labelBoxes: settings.labels
      ? rects.map((rect) => ({
          x: rect.x + appearance.inset,
          y: rect.y + rect.height - labelHeight - appearance.inset,
          width: 0,
          height: labelHeight,
        }))
      : [],
  });

  const background =
    backdropUrl !== null
      ? { backgroundImage: `url(${backdropUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }
      : settings.backdrop.kind === 'colour'
        ? { backgroundColor: settings.backdrop.colour }
        : // No backdrop: the frame colour the render pads and blanks with.
          { backgroundColor: '#101014' };

  return (
    <div
      className="relative aspect-video w-full overflow-hidden rounded-xl border border-ink-700"
      style={background}
      aria-label="Preview of the finished grid"
    >
      {rects.map((rect, index) => {
        const tile = tiles[index];
        if (!tile) return null;
        return (
          <div
            key={tile.trackId}
            className="absolute overflow-hidden bg-ink-950"
            style={{
              left: percent(rect.x, FRAME.width),
              top: percent(rect.y, FRAME.height),
              width: percent(rect.width, FRAME.width),
              height: percent(rect.height, FRAME.height),
              // A radius in output pixels, expressed against the preview's own
              // width so it scales with the box exactly as the mask will.
              borderRadius: percent(radius, FRAME.width),
            }}
          >
            {tile.frame ? (
              // A data URL from this session's own recording: next/image has
              // nothing to optimise here and cannot load one anyway.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={tile.frame.dataUrl}
                alt=""
                className="h-full w-full"
                // object-cover is `fill` and object-contain is `fit`: the same
                // crop-to-the-cell versus letterbox-inside-it decision ffmpeg
                // makes with force_original_aspect_ratio.
                style={{ objectFit: settings.fit === 'fill' ? 'cover' : 'contain' }}
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-ink-800">
                <span className="text-lg font-semibold text-ink-500">
                  {loadingFrames ? '…' : initialsOf(tile.displayName)}
                </span>
              </div>
            )}

            {settings.labels ? (
              <span
                className="absolute max-w-[80%] truncate bg-black/55 font-semibold text-white"
                style={{
                  left: percent(appearance.inset, rect.width),
                  bottom: percent(appearance.inset, rect.height),
                  // Everything below is a share of the FRAME, not of the tile,
                  // because that is what the label PNG is: one size per
                  // render, composited onto tiles of different sizes.
                  fontSize: percent(appearance.fontSize, FRAME.width),
                  paddingLeft: percent(appearance.paddingX, FRAME.width),
                  paddingRight: percent(appearance.paddingX, FRAME.width),
                  paddingTop: percent(appearance.paddingY, FRAME.width),
                  paddingBottom: percent(appearance.paddingY, FRAME.width),
                  borderRadius: percent(appearance.cornerRadius, FRAME.width),
                  lineHeight: 1.1,
                }}
              >
                {tile.displayName}
              </span>
            ) : null}
          </div>
        );
      })}

      {settings.captions.enabled ? (
        <div
          className="absolute flex items-center justify-center"
          style={{
            left: percent(band.x, FRAME.width),
            top: percent(band.y, FRAME.height),
            width: percent(band.width, FRAME.width),
            height: percent(band.height, FRAME.height),
          }}
        >
          <span
            className="truncate bg-black/[0.66] text-center font-medium text-white"
            style={{
              maxWidth: percent(captionMetricsFor.maxWidth, FRAME.width),
              fontSize: percent(captionMetricsFor.fontSize, FRAME.width),
              paddingLeft: percent(captionMetricsFor.paddingX, FRAME.width),
              paddingRight: percent(captionMetricsFor.paddingX, FRAME.width),
              paddingTop: percent(captionMetricsFor.paddingY, FRAME.width),
              paddingBottom: percent(captionMetricsFor.paddingY, FRAME.width),
              borderRadius: percent(captionMetricsFor.cornerRadius, FRAME.width),
              lineHeight: 1.2,
            }}
          >
            {settings.captions.speakerNames ? (
              <span style={{ color: '#7ad7c4' }}>
                {tiles[0]?.displayName.split(' ')[0] ?? 'Speaker'}:{' '}
              </span>
            ) : null}
            This is where the captions go
          </span>
        </div>
      ) : null}
    </div>
  );
}
