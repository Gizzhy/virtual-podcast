'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { collection, doc, getDoc, getDocs, orderBy, query, where } from 'firebase/firestore';
import { authedFetch } from '@/lib/auth';
import { firestore } from '@/lib/firebase/client';
import {
  asBackdropAsset,
  asRecordingTrack,
  asSession,
  paths,
  sessionTracksQuery,
} from '@/lib/firebase/schema';
import { buildSessionTimeline } from '@/lib/sessions/segments';
import { ENHANCE_LEVELS, type EnhanceLevel } from '@/lib/render/audio';
import {
  CAPTION_POSITIONS,
  CAPTION_SIZES,
  type CaptionPosition,
  type CaptionSize,
} from '@/lib/render/captions';
import { COMPOSITIONS, type Composition, type TileFit } from '@/lib/render/layout';
import {
  describeSettings,
  hasBackdrop,
  renderCommand,
  renderCommandWithFlags,
  DEFAULT_RENDER_SETTINGS,
  MAX_CELL_PADDING,
  MAX_CORNER_RADIUS,
  type Backdrop,
  type RenderSettings,
} from '@/lib/render/settings';
import { captureFrame, forgetFrames, type PreviewFrame } from '@/lib/preview/frames';
import { useAuth } from '@/hooks/use-auth';
import { RenderPreview, type PreviewTile } from '@/components/render-preview';
import { Button, Field, Notice, Panel, Select, Spinner, StatRow } from '@/components/ui';
import { formatDuration } from '@/components/format';
import type { BackdropAsset, RecordingTrack, Session } from '@/types';
import { BackdropPicker } from './backdrop-picker';

/**
 * The settings page for one session.
 *
 * Reads the session and its tracks straight from Firestore — the rules already
 * limit that to the host — and writes through /api/sessions/settings, because
 * session documents are server-written. The preview is built from the real
 * tracks: their own recorded shapes, and a still frame out of each one.
 */

interface PersonRow {
  readonly participantUid: string;
  readonly displayName: string;
  /** The first usable segment, which is where the preview frame comes from. */
  readonly track: RecordingTrack | null;
  readonly width: number;
  readonly height: number;
  readonly recordedMs: number;
}

function CompositionCard({
  composition,
  selected,
  onSelect,
}: {
  composition: Composition;
  selected: boolean;
  onSelect: () => void;
}) {
  const copy: Record<Composition, { title: string; detail: string; sketch: React.ReactNode }> = {
    grid: {
      title: 'Grid',
      detail: 'Everyone the same size.',
      sketch: (
        <div className="grid h-full w-full grid-cols-2 gap-0.5">
          {[0, 1, 2, 3].map((cell) => (
            <span key={cell} className="rounded-[2px] bg-ink-500" />
          ))}
        </div>
      ),
    },
    speaker: {
      title: 'Speaker focus',
      detail: 'One large, the rest in a column.',
      sketch: (
        <div className="flex h-full w-full gap-0.5">
          <span className="flex-[2] rounded-[2px] bg-ink-400" />
          <div className="flex flex-1 flex-col gap-0.5">
            {[0, 1, 2].map((cell) => (
              <span key={cell} className="flex-1 rounded-[2px] bg-ink-500" />
            ))}
          </div>
        </div>
      ),
    },
    spotlight: {
      title: 'Spotlight',
      detail: 'One large, a strip beneath.',
      sketch: (
        <div className="flex h-full w-full flex-col gap-0.5">
          <span className="flex-[2] rounded-[2px] bg-ink-400" />
          <div className="flex flex-1 gap-0.5">
            {[0, 1, 2].map((cell) => (
              <span key={cell} className="flex-1 rounded-[2px] bg-ink-500" />
            ))}
          </div>
        </div>
      ),
    },
  };
  const { title, detail, sketch } = copy[composition];

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`flex-1 rounded-lg border-2 p-3 text-left transition-colors ${
        selected ? 'border-accent bg-ink-800' : 'border-ink-700 hover:border-ink-500'
      }`}
    >
      <span className="block h-10 w-full">{sketch}</span>
      <span className="mt-2 block text-sm font-semibold text-white">{title}</span>
      <span className="block text-xs text-ink-400">{detail}</span>
    </button>
  );
}

export function SessionSettingsClient({ sessionId }: { sessionId: string }) {
  const auth = useAuth();
  const [session, setSession] = useState<Session | null>(null);
  const [people, setPeople] = useState<readonly PersonRow[]>([]);
  const [durationMs, setDurationMs] = useState(0);
  const [settings, setSettings] = useState<RenderSettings>(DEFAULT_RENDER_SETTINGS);
  const [saved, setSaved] = useState<RenderSettings>(DEFAULT_RENDER_SETTINGS);
  const [assets, setAssets] = useState<readonly BackdropAsset[]>([]);
  const [assetUrls, setAssetUrls] = useState<Readonly<Record<string, string>>>({});
  const [frames, setFrames] = useState<Readonly<Record<string, PreviewFrame>>>({});
  const [loadingFrames, setLoadingFrames] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // ── Load the session, its tracks and the host's backdrop library ────────
  const load = useCallback(async (uid: string) => {
    setLoading(true);
    setError(null);
    try {
      const db = firestore();
      const snapshot = await getDoc(doc(db, paths.sessions, sessionId));
      if (!snapshot.exists()) throw new Error('That session does not exist.');
      const loaded = asSession(sessionId, snapshot.data());
      setSession(loaded);

      // Filtered by hostUid because the rules require it, not because the
      // page wants a subset; see sessionTracksQuery.
      const trackSnapshot = await getDocs(sessionTracksQuery(db, sessionId, uid));
      const tracks = trackSnapshot.docs.map((entry) => asRecordingTrack(entry.id, entry.data()));
      const timeline = buildSessionTimeline(loaded, tracks);
      setDurationMs(timeline.durationMs);

      setPeople(
        timeline.participants.map((participant) => {
          const usable = participant.segments.filter((segment) => !segment.unusable);
          const first = usable[0]?.track ?? null;
          // The largest of each dimension across their segments, matching the
          // canvas the render gives them -- somebody whose camera dropped
          // resolution mid-session is letterboxed into the bigger shape.
          const width = Math.max(0, ...usable.map((segment) => segment.track.width));
          const height = Math.max(0, ...usable.map((segment) => segment.track.height));
          return {
            participantUid: participant.participantUid,
            displayName: participant.displayName,
            track: first,
            width,
            height,
            recordedMs: participant.recordedMs,
          };
        }),
      );

      const stored = loaded.renderSettings ?? DEFAULT_RENDER_SETTINGS;
      setSettings(stored);
      setSaved(stored);
    } catch (cause) {
      console.error('[settings] could not load', cause);
      setError(cause instanceof Error ? cause.message : 'Could not load that session.');
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  const loadAssets = useCallback(async (uid: string) => {
    try {
      const db = firestore();
      const snapshot = await getDocs(
        query(
          collection(db, paths.backdrops),
          where('hostUid', '==', uid),
          orderBy('createdAtServer', 'desc'),
        ),
      );
      const loaded = snapshot.docs.map((entry) => asBackdropAsset(entry.id, entry.data()));
      setAssets(loaded);

      const ids = loaded.filter((asset) => asset.state === 'ready').map((asset) => asset.id);
      if (ids.length === 0) {
        setAssetUrls({});
        return;
      }
      const response = await authedFetch('/api/backdrops/url', {
        method: 'POST',
        body: JSON.stringify({ backdropIds: ids }),
      });
      if (!response.ok) return;
      const { urls } = (await response.json()) as { urls: Record<string, string> };
      setAssetUrls(urls);
    } catch (cause) {
      // A missing index or a denied read costs the library, not the page.
      console.error('[settings] could not load backdrops', cause);
    }
  }, []);

  useEffect(() => {
    if (auth.status !== 'signed-in' || !auth.user) return;
    void load(auth.user.uid);
  }, [auth.status, auth.user, load]);

  useEffect(() => {
    if (auth.status !== 'signed-in' || !auth.user) return;
    void loadAssets(auth.user.uid);
  }, [auth.status, auth.user, loadAssets]);

  // ── Pull one still frame per person ─────────────────────────────────────
  const grabFrames = useCallback(
    async (rows: readonly PersonRow[]) => {
      setLoadingFrames(true);
      try {
        for (const person of rows) {
          if (!person.track) continue;
          const track = person.track;
          try {
            const response = await authedFetch('/api/download', {
              method: 'POST',
              body: JSON.stringify({ sessionId, trackId: track.id, inline: true }),
            });
            if (!response.ok) continue;
            const { url } = (await response.json()) as { url: string };
            const frame = await captureFrame(track.id, url, track.mimeType);
            if (frame) setFrames((previous) => ({ ...previous, [track.id]: frame }));
          } catch (cause) {
            // One unreadable recording is a tile with initials in it, not a
            // broken page. The geometry of the preview is unaffected.
            console.warn('[settings] no preview frame for', track.id, cause);
          }
        }
      } finally {
        setLoadingFrames(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    if (people.length === 0) return;
    void grabFrames(people);
  }, [people, grabFrames]);

  // ── Preview input ───────────────────────────────────────────────────────
  const tiles: readonly PreviewTile[] = useMemo(
    () =>
      people
        .filter((person) => person.track !== null && person.recordedMs > 0)
        .map((person) => ({
          trackId: person.track?.id ?? person.participantUid,
          participantUid: person.participantUid,
          displayName: person.displayName,
          width: person.width,
          height: person.height,
          frame: person.track ? (frames[person.track.id] ?? null) : null,
        })),
    [people, frames],
  );

  const backdropUrl = useMemo(() => {
    if (settings.backdrop.kind === 'image') return assetUrls[settings.backdrop.backdropId] ?? null;
    if (settings.backdrop.kind === 'preset') return `/backdrops/${settings.backdrop.id}.jpg`;
    return null;
  }, [settings.backdrop, assetUrls]);

  const dirty = JSON.stringify(settings) !== JSON.stringify(saved);

  const update = useCallback((change: Partial<RenderSettings>) => {
    setNotice(null);
    setSettings((previous) => ({ ...previous, ...change }));
  }, []);

  const save = useCallback(async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const response = await authedFetch('/api/sessions/settings', {
        method: 'POST',
        body: JSON.stringify({ sessionId, settings }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Could not save (${response.status})`);
      }
      setSaved(settings);
      setNotice('Saved. The next render of this session uses these settings.');
    } catch (cause) {
      console.error('[settings] save failed', cause);
      setError(cause instanceof Error ? cause.message : 'Could not save those settings.');
    } finally {
      setSaving(false);
    }
  }, [sessionId, settings]);

  if (auth.status === 'loading' || loading) {
    return <Spinner label="Loading the session…" />;
  }

  if (auth.status !== 'signed-in' || !auth.user) {
    return (
      <Panel>
        <Notice tone="info" title="Sign in to change this">
          <p>
            Render settings belong to the host who recorded the session.{' '}
            <Link className="text-accent underline" href="/">
              Sign in on the home page
            </Link>
            .
          </p>
        </Notice>
      </Panel>
    );
  }

  if (error && !session) {
    return (
      <Notice tone="error" title="Could not load that session">
        <p>{error}</p>
      </Notice>
    );
  }

  if (session && session.hostUid !== auth.user.uid) {
    return (
      <Notice tone="error" title="That session is not yours">
        <p>Only the host who recorded a session can change how it is rendered.</p>
      </Notice>
    );
  }

  const focusable = people.filter((person) => person.recordedMs > 0);
  const command = renderCommand(sessionId);

  return (
    <div className="space-y-6">
      {error ? (
        <Notice tone="error" title="Something went wrong">
          <p>{error}</p>
        </Notice>
      ) : null}
      {notice ? (
        <Notice tone="ok">
          <p>{notice}</p>
        </Notice>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {/* ── Preview ─────────────────────────────────────────────────── */}
        <div className="space-y-3">
          <RenderPreview
            settings={settings}
            tiles={tiles}
            backdropUrl={backdropUrl}
            loadingFrames={loadingFrames}
          />
          <p className="text-xs text-ink-400">
            {loadingFrames
              ? 'Pulling a still frame out of each recording…'
              : 'Every rectangle above is positioned by the same function that tells ffmpeg where to put each tile. A tile showing initials is one whose recording would not give up a frame in the browser — the layout is still exactly what you will get.'}
          </p>
          <p className="text-xs text-ink-500">
            Audio enhancement cannot be previewed here; it is applied to{' '}
            <code>final.mp4</code> only, and the raw per-person wavs are never touched.
          </p>

          <Panel className="space-y-1">
            <h2 className="mb-2 text-sm font-semibold text-white">Run it</h2>
            <code className="block overflow-x-auto rounded bg-ink-950 px-3 py-2 font-mono text-xs text-ink-200">
              {command}
            </code>
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <Button
                variant="secondary"
                onClick={() => void navigator.clipboard.writeText(command)}
              >
                Copy
              </Button>
              <span className="text-xs text-ink-400">
                Reads the settings above. Drop <code>--hw</code> off a machine without
                VideoToolbox.
              </span>
            </div>
            {dirty ? (
              <p className="pt-2 text-xs text-amber-300">
                You have unsaved changes — the render would still use the last saved settings.
              </p>
            ) : null}
            <details className="pt-3">
              <summary className="cursor-pointer text-xs text-ink-400">
                The same thing spelled out as flags
              </summary>
              <code className="mt-2 block overflow-x-auto rounded bg-ink-950 px-3 py-2 font-mono text-[11px] break-all text-ink-300">
                {renderCommandWithFlags(sessionId, settings)}
              </code>
            </details>
          </Panel>

          <Panel className="space-y-1">
            <h2 className="mb-2 text-sm font-semibold text-white">This session</h2>
            <StatRow label="Length" value={formatDuration(durationMs)} />
            <StatRow label="People" value={`${people.length}`} />
            <StatRow label="Tiles in the grid" value={`${tiles.length}`} />
            <StatRow label="Saved look" value={describeSettings(saved)} />
          </Panel>
        </div>

        {/* ── Controls ────────────────────────────────────────────────── */}
        <div className="space-y-5">
          <Panel className="space-y-4">
            <h2 className="text-sm font-semibold text-white">Layout</h2>
            <div className="flex gap-2">
              {COMPOSITIONS.map((composition) => (
                <CompositionCard
                  key={composition}
                  composition={composition}
                  selected={settings.composition === composition}
                  onSelect={() => update({ composition })}
                />
              ))}
            </div>

            {settings.composition !== 'grid' ? (
              <Field
                label="Large tile"
                hint="Chosen by person, not by name — two guests can share a name, and a uid cannot."
              >
                <Select
                  value={settings.focusParticipantUid ?? ''}
                  onChange={(event) =>
                    update({ focusParticipantUid: event.target.value || null })
                  }
                >
                  <option value="">First person in the session</option>
                  {focusable.map((person) => (
                    <option key={person.participantUid} value={person.participantUid}>
                      {person.displayName}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}

            <Field
              label="Framing"
              hint="Two 16:9 cameras cannot tile a 16:9 frame. Fill crops to the cell; fit keeps the whole shot and lets the backdrop show around it."
            >
              <Select
                value={settings.fit}
                onChange={(event) => update({ fit: event.target.value as TileFit })}
              >
                <option value="fill">Fill — crop to the cell</option>
                <option value="fit">Fit — letterbox the whole shot</option>
              </Select>
            </Field>
          </Panel>

          <Panel className="space-y-4">
            <h2 className="text-sm font-semibold text-white">Backdrop</h2>
            <BackdropPicker
              value={settings.backdrop}
              onChange={(backdrop: Backdrop) => update({ backdrop })}
              assets={assets}
              assetUrls={assetUrls}
              onUploaded={() => auth.user && void loadAssets(auth.user.uid)}
              onDeleted={(backdropId) =>
                setAssets((previous) => previous.filter((asset) => asset.id !== backdropId))
              }
            />

            {hasBackdrop(settings) ? (
              <div className="grid grid-cols-2 gap-3">
                <Field label={`Tile spacing · ${settings.cellPadding}px`}>
                  <input
                    type="range"
                    min={0}
                    max={MAX_CELL_PADDING}
                    step={2}
                    value={settings.cellPadding}
                    onChange={(event) => update({ cellPadding: Number(event.target.value) })}
                    className="w-full accent-accent"
                  />
                </Field>
                <Field label={`Corner radius · ${settings.cornerRadius}px`}>
                  <input
                    type="range"
                    min={0}
                    max={MAX_CORNER_RADIUS}
                    step={2}
                    value={settings.cornerRadius}
                    onChange={(event) => update({ cornerRadius: Number(event.target.value) })}
                    className="w-full accent-accent"
                  />
                </Field>
              </div>
            ) : (
              <p className="text-xs text-ink-400">
                With no backdrop a grid is butted edge to edge, with no spacing and square
                corners — the cheapest render by some margin, since nothing has to be composited
                per pixel. Speaker focus and spotlight always leave frame showing, so they are
                composited either way.
              </p>
            )}
          </Panel>

          <Panel className="space-y-4">
            <h2 className="text-sm font-semibold text-white">Finishing</h2>
            <label className="flex items-start gap-3 text-sm text-ink-200">
              <input
                type="checkbox"
                checked={settings.labels}
                onChange={(event) => update({ labels: event.target.checked })}
                className="mt-1 accent-accent"
              />
              <span>
                Draw each person&rsquo;s name on their tile
                <span className="block text-xs text-ink-400">
                  Drawn here as images and composited, so it works on an ffmpeg without freetype.
                </span>
              </span>
            </label>

            <Field
              label="Audio enhancement"
              hint="Applied to final.mp4 only. The per-person wavs stay raw, because noise reduction and compression are judgement calls."
            >
              <Select
                value={settings.enhance}
                onChange={(event) => update({ enhance: event.target.value as EnhanceLevel })}
              >
                {ENHANCE_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {level === 'off'
                      ? 'Off — raw mix'
                      : level === 'light'
                        ? 'Light — the default'
                        : 'Strong — heavier denoise and compression'}
                  </option>
                ))}
              </Select>
            </Field>
          </Panel>

          <Panel className="space-y-4">
            <h2 className="text-sm font-semibold text-white">Captions</h2>
            <label className="flex items-start gap-3 text-sm text-ink-200">
              <input
                type="checkbox"
                checked={settings.captions.enabled}
                onChange={(event) =>
                  update({ captions: { ...settings.captions, enabled: event.target.checked } })
                }
                className="mt-1 accent-accent"
              />
              <span>
                Burn captions into final.mp4
                <span className="block text-xs text-ink-400">
                  Each person&rsquo;s own track is transcribed separately on your Mac with
                  whisper.cpp, so every caption is attributed to whoever actually said it. Also
                  writes captions.srt and captions.vtt, plus one .srt per person for CapCut or
                  DaVinci.
                </span>
              </span>
            </label>

            {settings.captions.enabled && (
              <>
                <label className="flex items-start gap-3 text-sm text-ink-200">
                  <input
                    type="checkbox"
                    checked={settings.captions.speakerNames}
                    onChange={(event) =>
                      update({
                        captions: { ...settings.captions, speakerNames: event.target.checked },
                      })
                    }
                    className="mt-1 accent-accent"
                  />
                  <span>
                    Show the speaker&rsquo;s name
                    <span className="block text-xs text-ink-400">
                      Prefixes each caption with who is talking, on screen and in the .srt.
                    </span>
                  </span>
                </label>

                <Field
                  label="Caption size"
                  hint="A fraction of the frame height, so it reads the same at 720p and 1080p."
                >
                  <Select
                    value={settings.captions.size}
                    onChange={(event) =>
                      update({
                        captions: {
                          ...settings.captions,
                          size: event.target.value as CaptionSize,
                        },
                      })
                    }
                  >
                    {CAPTION_SIZES.map((size) => (
                      <option key={size} value={size}>
                        {size === 'small'
                          ? 'Small'
                          : size === 'medium'
                            ? 'Medium — the default'
                            : 'Large'}
                      </option>
                    ))}
                  </Select>
                </Field>

                <Field
                  label="Caption position"
                  hint="Auto reads the layout: with fit, the captions go in the empty backdrop under the tiles instead of across anybody's face."
                >
                  <Select
                    value={settings.captions.position}
                    onChange={(event) =>
                      update({
                        captions: {
                          ...settings.captions,
                          position: event.target.value as CaptionPosition,
                        },
                      })
                    }
                  >
                    {CAPTION_POSITIONS.map((position) => (
                      <option key={position} value={position}>
                        {position === 'auto'
                          ? 'Auto — free space below the tiles, else the bottom'
                          : position === 'bottom'
                            ? 'Bottom of the frame, above the names'
                            : 'Top of the frame'}
                      </option>
                    ))}
                  </Select>
                </Field>

                <Notice tone="info" title="The first render with captions is the slow one">
                  <p>
                    Transcription runs locally — no API, nothing leaves your machine — and a
                    four-person half-hour is two hours of audio to get through. Expect ten to
                    fifteen minutes the first time. Transcripts are cached against the audio, so
                    re-rendering the same session is free.
                  </p>
                  <p className="pt-1 text-xs opacity-80">
                    Needs a model installed once:{' '}
                    <code className="font-mono">npm run captions:model</code>
                  </p>
                </Notice>
              </>
            )}
          </Panel>

          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={!dirty || saving} onClick={() => void save()}>
              {saving ? 'Saving…' : dirty ? 'Save settings' : 'Saved'}
            </Button>
            <Button variant="ghost" disabled={!dirty || saving} onClick={() => setSettings(saved)}>
              Discard changes
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                void forgetFrames().then(() => {
                  setFrames({});
                  void grabFrames(people);
                });
              }}
            >
              Re-grab preview frames
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
