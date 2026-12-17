'use client';

import { useEffect, useRef } from 'react';
import { CAPTURE, QUALITY_FLOOR } from '@/lib/capture-config';
import {
  describeCaptureNotes,
  recordingBitratesFor,
  type CaptureError,
  type CaptureStream,
} from '@/lib/media/capture';
import type { DeviceList } from '@/lib/media/capture';
import { MicMeter } from './mic-meter';
import type { MicLevel } from '@/hooks/use-mic-level';
import { evaluateMicCheck } from '@/lib/media/mic-check';
import { Button, Field, Notice, Panel, Select, Spinner, StatRow, TextInput } from './ui';

export interface GreenRoomProps {
  readonly roomName: string;
  readonly isHost: boolean;
  readonly displayName: string;
  readonly onDisplayNameChange: (value: string) => void;
  readonly capture: CaptureStream | null;
  readonly captureError: CaptureError | null;
  readonly acquiring: boolean;
  readonly devices: DeviceList;
  readonly micLevel: MicLevel;
  readonly videoDeviceId: string | undefined;
  readonly audioDeviceId: string | undefined;
  readonly onSelectVideo: (deviceId: string) => void;
  readonly onSelectAudio: (deviceId: string) => void;
  readonly headphonesConfirmed: boolean;
  readonly micCheckSkipped: boolean;
  readonly onSkipMicCheck: () => void;
  readonly onHeadphonesConfirmedChange: (value: boolean) => void;
  readonly onRetry: () => void;
  readonly onJoin: () => void;
  readonly joining: boolean;
  readonly joinError: string | null;
}

export function GreenRoom(props: GreenRoomProps) {
  const {
    roomName,
    isHost,
    displayName,
    onDisplayNameChange,
    capture,
    captureError,
    acquiring,
    devices,
    micLevel,
    videoDeviceId,
    audioDeviceId,
    onSelectVideo,
    onSelectAudio,
    headphonesConfirmed,
    micCheckSkipped,
    onSkipMicCheck,
    onHeadphonesConfirmedChange,
    onRetry,
    onJoin,
    joining,
    joinError,
  } = props;

  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    element.srcObject = capture?.stream ?? null;
    if (capture) void element.play().catch(() => undefined);
    return () => {
      element.srcObject = null;
    };
  }, [capture]);

  const notes = capture ? describeCaptureNotes(capture.report) : [];
  const warnings = notes.filter((note) => note.tone === 'warn');
  const infos = notes.filter((note) => note.tone === 'info');
  const bitrates = capture ? recordingBitratesFor(capture.report) : null;
  const nameOk = displayName.trim().length >= 2;
  const micCheck = evaluateMicCheck(micLevel.assessment, micLevel.speechMs, micCheckSkipped);
  const canJoin =
    Boolean(capture) && nameOk && headphonesConfirmed && !joining && !micCheck.holdsJoin;

  return (
    <div className="mx-auto max-w-5xl px-6 py-10">
      <header className="mb-8">
        <p className="text-xs font-medium tracking-widest text-ink-400 uppercase">Green room</p>
        <h1 className="mt-1 text-2xl font-semibold text-white">{roomName}</h1>
        <p className="mt-1 text-sm text-ink-400">
          {isHost
            ? 'You are the host. Check your camera and mic, then enter the studio.'
            : 'Check your camera and mic, then enter the studio.'}
        </p>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <div className="relative aspect-video overflow-hidden rounded-xl border border-ink-700 bg-ink-900">
            {capture ? (
              <video
                ref={videoRef}
                className="mirrored h-full w-full object-cover"
                muted
                playsInline
                autoPlay
              />
            ) : (
              <div className="flex h-full items-center justify-center">
                {acquiring ? (
                  <Spinner label="Opening your camera and microphone…" />
                ) : (
                  <p className="px-6 text-center text-sm text-ink-400">
                    No preview. Allow camera and microphone access to continue.
                  </p>
                )}
              </div>
            )}
          </div>

          {captureError ? (
            <Notice tone="error" title="Camera or microphone unavailable">
              <p>{captureError.message}</p>
              <Button variant="ghost" className="mt-2" onClick={onRetry}>
                Try again
              </Button>
            </Notice>
          ) : null}

          {warnings.length > 0 ? (
            <Notice tone="warn" title="Worth fixing before you record">
              <ul className="space-y-2">
                {warnings.map((note) => (
                  <li key={note.text}>
                    <p>{note.text}</p>
                    {note.remedy ? <p className="text-xs opacity-80">{note.remedy}</p> : null}
                  </li>
                ))}
              </ul>
            </Notice>
          ) : null}

          {infos.length > 0 ? (
            <Notice tone="info" title="For your information">
              <ul className="space-y-2">
                {infos.map((note) => (
                  <li key={note.text}>
                    <p>{note.text}</p>
                    {note.remedy ? <p className="text-xs opacity-80">{note.remedy}</p> : null}
                  </li>
                ))}
              </ul>
            </Notice>
          ) : null}
        </div>

        <div className="space-y-4">
          <Panel className="space-y-4">
            <Field label="Your name" hint="This names your recorded track and your tile in the call.">
              <TextInput
                value={displayName}
                onChange={(event) => onDisplayNameChange(event.target.value)}
                placeholder="e.g. Alex"
                maxLength={40}
                autoComplete="name"
              />
            </Field>

            <Field label="Camera">
              <Select
                value={videoDeviceId ?? ''}
                onChange={(event) => onSelectVideo(event.target.value)}
                disabled={devices.cameras.length === 0}
              >
                {devices.cameras.length === 0 ? <option value="">No cameras found</option> : null}
                {devices.cameras.map((device, index) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Camera ${index + 1}`}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Microphone">
              <Select
                value={audioDeviceId ?? ''}
                onChange={(event) => onSelectAudio(event.target.value)}
                disabled={devices.microphones.length === 0}
              >
                {devices.microphones.length === 0 ? (
                  <option value="">No microphones found</option>
                ) : null}
                {devices.microphones.map((device, index) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Microphone ${index + 1}`}
                  </option>
                ))}
              </Select>
            </Field>

            <MicMeter level={micLevel} />

            {micCheck.prompt ? (
              <div className="space-y-2 rounded-lg border border-ink-700 bg-ink-800 p-3">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="text-sm font-medium text-white">{micCheck.prompt}</p>
                  <button
                    type="button"
                    onClick={onSkipMicCheck}
                    className="shrink-0 text-xs text-ink-400 underline underline-offset-2 hover:text-ink-200"
                  >
                    Skip
                  </button>
                </div>
                <div
                  className="h-1 overflow-hidden rounded-full bg-ink-700"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(micCheck.progress * 100)}
                  aria-label="Microphone check progress"
                >
                  <div
                    className="h-full rounded-full bg-[var(--color-accent)] transition-[width] duration-200"
                    style={{ width: `${micCheck.progress * 100}%` }}
                  />
                </div>
              </div>
            ) : null}

            {micCheck.warning ? (
              <Notice
                tone={micLevel.assessment.verdict === 'clipping' ? 'error' : 'warn'}
                title={micCheck.warning.text}
              >
                <p>{micCheck.warning.remedy}</p>
              </Notice>
            ) : null}
          </Panel>

          <Panel className="space-y-3">
            <h2 className="text-sm font-semibold text-white">Headphones are required</h2>
            <p className="text-sm text-ink-400">
              Studio records your microphone with echo cancellation, noise suppression and automatic
              gain control switched off, so your track stays clean and editable. That also means
              your speakers would be recorded into everyone else&rsquo;s track, permanently. There
              is no way to fix that afterwards.
            </p>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-ink-700 bg-ink-800 p-3">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-[var(--color-accent)]"
                checked={headphonesConfirmed}
                onChange={(event) => onHeadphonesConfirmedChange(event.target.checked)}
              />
              <span className="text-sm text-ink-200">
                I am wearing headphones or earbuds, not using speakers.
              </span>
            </label>
          </Panel>

          <Panel className="space-y-1">
            <h2 className="mb-2 text-sm font-semibold text-white">Capture settings</h2>
            <StatRow
              label="Ceiling"
              value={`up to ${CAPTURE.video.maxWidth}×${CAPTURE.video.maxHeight} @ ${CAPTURE.video.frameRate}fps`}
            />
            <StatRow
              label="Recording at"
              value={
                capture ? (
                  <span
                    className={
                      capture.report.frameRate > 0 &&
                      capture.report.frameRate < QUALITY_FLOOR.minFrameRate
                        ? 'text-amber-300'
                        : undefined
                    }
                  >
                    {capture.report.width}×{capture.report.height} @ {capture.report.frameRate}fps
                  </span>
                ) : (
                  '—'
                )
              }
            />
            <StatRow
              label="Audio"
              value={
                capture
                  ? `${capture.report.audioSampleRate ?? '?'} Hz · ${capture.report.audioChannelCount ?? '?'}ch`
                  : '—'
              }
            />
            <StatRow
              label="Processing"
              value={
                capture
                  ? [
                      capture.report.echoCancellation ? 'AEC on' : 'AEC off',
                      capture.report.noiseSuppression ? 'NS on' : 'NS off',
                      capture.report.autoGainControl ? 'AGC on' : 'AGC off',
                    ].join(' · ')
                  : '—'
              }
            />
            <StatRow label="Recorder" value={capture?.report.recordingMimeType ?? '—'} />
            <StatRow
              label="Bitrate"
              value={
                bitrates
                  ? `${(bitrates.video / 1_000_000).toFixed(1)} Mbps video · ${Math.round(
                      bitrates.audio / 1000,
                    )} kbps audio`
                  : '—'
              }
            />
            <StatRow label="Browser" value={capture?.report.browser ?? '—'} />
          </Panel>

          {joinError ? (
            <Notice tone="error" title="Could not enter the studio">
              <p>{joinError}</p>
            </Notice>
          ) : null}

          <Button className="w-full" onClick={onJoin} disabled={!canJoin}>
            {joining ? 'Connecting…' : micCheck.joinLabel}
          </Button>
          {!canJoin && !joining ? (
            <p className="text-center text-xs text-ink-400">
              {!capture
                ? 'Waiting for camera and microphone access.'
                : !nameOk
                  ? 'Enter your name to continue.'
                  : !headphonesConfirmed
                    ? 'Confirm you are wearing headphones to continue.'
                    : 'Say a sentence so we can check your microphone, or skip the check.'}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
