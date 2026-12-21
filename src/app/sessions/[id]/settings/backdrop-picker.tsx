'use client';

import { useRef, useState } from 'react';
import { authedFetch } from '@/lib/auth';
import {
  presetUrl,
  BACKDROP_COLOURS,
  PRESET_BACKDROPS,
  type Backdrop,
} from '@/lib/render/settings';
import { Button, Notice, TextInput } from '@/components/ui';
import type { BackdropAsset } from '@/types';

/**
 * Choosing what sits behind the tiles: nothing, a colour, a preset, or an
 * image of your own.
 *
 * Uploads go straight from the browser to R2 through a presigned PUT, and are
 * confirmed against R2 afterwards rather than on the browser's say-so — an
 * image that never arrived would otherwise sit in the library looking usable
 * and fail during a render hours later, which is the most expensive moment to
 * discover it.
 */

const MAX_MB = 12;

export interface BackdropPickerProps {
  readonly value: Backdrop;
  readonly onChange: (backdrop: Backdrop) => void;
  readonly assets: readonly BackdropAsset[];
  readonly assetUrls: Readonly<Record<string, string>>;
  readonly onUploaded: () => void;
  readonly onDeleted: (backdropId: string) => void;
}

function Swatch({
  selected,
  onClick,
  label,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  label: string;
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      title={label}
      className={`relative h-16 w-24 overflow-hidden rounded-lg border-2 text-[11px] font-semibold transition-colors ${
        selected ? 'border-accent' : 'border-ink-700 hover:border-ink-500'
      }`}
    >
      {children}
      <span className="absolute inset-x-0 bottom-0 truncate bg-black/60 px-1 py-0.5 text-ink-200">
        {label}
      </span>
    </button>
  );
}

export function BackdropPicker({
  value,
  onChange,
  assets,
  assetUrls,
  onUploaded,
  onDeleted,
}: BackdropPickerProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customColour, setCustomColour] = useState(
    value.kind === 'colour' ? value.colour : '#101014',
  );

  async function upload(file: File): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      if (file.size > MAX_MB * 1024 * 1024) {
        throw new Error(`That image is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_MB} MB.`);
      }

      // The image's own dimensions, so the library can say what shape it is.
      // Not load-bearing: the render scales and crops whatever arrives.
      const size = await new Promise<{ width: number; height: number } | null>((resolve) => {
        const url = URL.createObjectURL(file);
        const image = new Image();
        image.onload = () => {
          resolve({ width: image.naturalWidth, height: image.naturalHeight });
          URL.revokeObjectURL(url);
        };
        image.onerror = () => {
          resolve(null);
          URL.revokeObjectURL(url);
        };
        image.src = url;
      });

      const created = await authedFetch('/api/backdrops/create', {
        method: 'POST',
        body: JSON.stringify({
          name: file.name,
          contentType: file.type,
          bytes: file.size,
          width: size?.width ?? null,
          height: size?.height ?? null,
        }),
      });
      if (!created.ok) {
        const payload = (await created.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Could not start the upload (${created.status})`);
      }
      const { backdrop, uploadUrl } = (await created.json()) as {
        backdrop: BackdropAsset;
        uploadUrl: string;
      };

      const put = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': file.type },
        body: file,
      });
      if (!put.ok) throw new Error(`R2 refused the upload (${put.status})`);

      const confirmed = await authedFetch('/api/backdrops/complete', {
        method: 'POST',
        body: JSON.stringify({ backdropId: backdrop.id }),
      });
      if (!confirmed.ok) {
        const payload = (await confirmed.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Could not confirm the upload (${confirmed.status})`);
      }

      onChange({ kind: 'image', backdropId: backdrop.id, r2Key: backdrop.r2Key });
      onUploaded();
    } catch (cause) {
      console.error('[backdrops] upload failed', cause);
      setError(cause instanceof Error ? cause.message : 'That image could not be uploaded.');
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function remove(asset: BackdropAsset): Promise<void> {
    if (
      !window.confirm(
        `Delete "${asset.name}"? Any other session already set to use it will stop rendering ` +
          'until you choose a different backdrop there.',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const response = await authedFetch('/api/backdrops/delete', {
        method: 'POST',
        body: JSON.stringify({ backdropId: asset.id }),
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(payload.error ?? `Could not delete it (${response.status})`);
      }
      if (value.kind === 'image' && value.backdropId === asset.id) onChange({ kind: 'none' });
      onDeleted(asset.id);
    } catch (cause) {
      console.error('[backdrops] delete failed', cause);
      setError(cause instanceof Error ? cause.message : 'That backdrop could not be deleted.');
    } finally {
      setBusy(false);
    }
  }

  const ready = assets.filter((asset) => asset.state === 'ready');

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Swatch
          label="None"
          selected={value.kind === 'none'}
          onClick={() => onChange({ kind: 'none' })}
        >
          <span className="flex h-full w-full items-center justify-center bg-ink-800 text-ink-500">
            —
          </span>
        </Swatch>

        {PRESET_BACKDROPS.map((preset) => (
          <Swatch
            key={preset.id}
            label={preset.label}
            selected={value.kind === 'preset' && value.id === preset.id}
            onClick={() => onChange({ kind: 'preset', id: preset.id })}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={presetUrl(preset)} alt="" className="h-full w-full object-cover" />
          </Swatch>
        ))}

        {BACKDROP_COLOURS.map((entry) => (
          <Swatch
            key={entry.colour}
            label={entry.label}
            selected={value.kind === 'colour' && value.colour === entry.colour}
            onClick={() => onChange({ kind: 'colour', colour: entry.colour })}
          >
            <span className="block h-full w-full" style={{ backgroundColor: entry.colour }} />
          </Swatch>
        ))}

        {ready.map((asset) => (
          <div key={asset.id} className="relative">
            <Swatch
              label={asset.name}
              selected={value.kind === 'image' && value.backdropId === asset.id}
              onClick={() => onChange({ kind: 'image', backdropId: asset.id, r2Key: asset.r2Key })}
            >
              {assetUrls[asset.id] ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={assetUrls[asset.id]} alt="" className="h-full w-full object-cover" />
              ) : (
                <span className="flex h-full w-full items-center justify-center bg-ink-800 text-ink-500">
                  …
                </span>
              )}
            </Swatch>
            <button
              type="button"
              onClick={() => void remove(asset)}
              disabled={busy}
              title={`Delete ${asset.name}`}
              className="absolute -top-1.5 -right-1.5 h-5 w-5 rounded-full bg-ink-700 text-xs text-ink-200 hover:bg-rec hover:text-white"
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={fileRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) void upload(file);
          }}
        />
        <Button variant="secondary" disabled={busy} onClick={() => fileRef.current?.click()}>
          {busy ? 'Working…' : 'Upload an image'}
        </Button>
        <span className="text-xs text-ink-400">
          JPG, PNG or WebP up to {MAX_MB} MB. Kept on your account and reusable in any session.
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink-400">Or a colour:</span>
        <div className="w-32">
          <TextInput
            value={customColour}
            spellCheck={false}
            onChange={(event) => setCustomColour(event.target.value)}
            placeholder="#101014"
          />
        </div>
        <Button
          variant="ghost"
          disabled={!/^#[0-9a-fA-F]{6}$/.test(customColour)}
          onClick={() => onChange({ kind: 'colour', colour: customColour.toLowerCase() })}
        >
          Use it
        </Button>
      </div>

      {error ? (
        <Notice tone="error" title="That did not work">
          <p>{error}</p>
        </Notice>
      ) : null}
    </div>
  );
}
