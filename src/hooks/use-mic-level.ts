'use client';

import { useEffect, useRef, useState } from 'react';
import { CAPTURE } from '@/lib/capture-config';
import { assessMicLevel, MIC_LEVELS, type MicAssessment } from '@/lib/media/microphone';
import { observePeak, robustPeakDb, EMPTY_PEAKS } from '@/lib/media/mic-check';

export interface MicLevel {
  /** 0..1, perceptual-ish (RMS mapped from dBFS). */
  readonly level: number;
  /** Peak hold over the last couple of seconds, 0..1. */
  readonly peak: number;
  /** True once we have seen any signal above the noise floor. */
  readonly hasSignal: boolean;
  /** True when recent samples are at or above 0 dBFS. */
  readonly clipping: boolean;
  /** Loudest sample since this microphone was opened, in dBFS. */
  readonly sessionPeakDb: number;
  /** Milliseconds of audio above the signal floor. */
  readonly speechMs: number;
  /**
   * Separate runs of clipping seen since this microphone was opened.
   *
   * Counted as edges, not frames: one loud word is one event, not forty.
   */
  readonly clipEvents: number;
  /** What to tell the person about all that. */
  readonly assessment: MicAssessment;
}

const FLOOR_DB = -60;
/** A sample this close to full scale has been truncated. */
const CLIP_SAMPLE = 0.999;
const PEAK_DECAY_PER_SECOND = 0.6;

const SILENT: MicLevel = {
  level: 0,
  peak: 0,
  hasSignal: false,
  clipping: false,
  sessionPeakDb: FLOOR_DB,
  speechMs: 0,
  clipEvents: 0,
  assessment: assessMicLevel({ sessionPeakDb: FLOOR_DB, speechMs: 0, clipping: false }),
};

/**
 * Mic level meter driven by an AnalyserNode on a dedicated AudioContext.
 *
 * We read the time-domain data and compute RMS rather than using
 * frequency bins, because what the user needs to see is "is my voice arriving
 * and am I clipping" — and with autoGainControl off, clipping is a real risk
 * they have to fix themselves at the interface.
 */
export function useMicLevel(track: MediaStreamTrack | null): MicLevel {
  const [state, setState] = useState<MicLevel>(SILENT);
  const peakRef = useRef(0);

  useEffect(() => {
    if (!track) {
      peakRef.current = 0;
      setState(SILENT);
      return;
    }

    const context = new AudioContext({ sampleRate: CAPTURE.audio.sampleRate });
    const source = context.createMediaStreamSource(new MediaStream([track]));
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.2;
    source.connect(analyser);

    const buffer = new Float32Array(analyser.fftSize);
    let frame = 0;
    let lastAt = performance.now();
    let seenSignal = false;
    // Never decays. A rolling peak dips in every pause, so a verdict built on
    // one would flicker between "fine" and "too quiet" while somebody breathes.
    //
    // Kept as the top TWO frame peaks, and reported as the second. One
    // session stored +13.8 dBFS from a single frame while the recording
    // peaked at -5.46 and clipped nowhere; discarding the highest reading
    // costs nothing real at sixty frames a second and makes a lone glitch
    // unable to define the whole session.
    let peaks = EMPTY_PEAKS;
    let speechMs = 0;
    let clipEvents = 0;
    let clippingLastFrame = false;

    const tick = () => {
      frame = requestAnimationFrame(tick);
      analyser.getFloatTimeDomainData(buffer);

      let sumSquares = 0;
      let absPeak = 0;
      for (let i = 0; i < buffer.length; i += 1) {
        const sample = buffer[i] ?? 0;
        sumSquares += sample * sample;
        const abs = Math.abs(sample);
        if (abs > absPeak) absPeak = abs;
      }

      const rms = Math.sqrt(sumSquares / buffer.length);
      const db = rms > 0 ? 20 * Math.log10(rms) : FLOOR_DB;
      const level = Math.min(1, Math.max(0, (db - FLOOR_DB) / -FLOOR_DB));

      const now = performance.now();
      const elapsed = (now - lastAt) / 1000;
      lastAt = now;
      peakRef.current = Math.max(level, peakRef.current - PEAK_DECAY_PER_SECOND * elapsed);

      // The sample peak, not the RMS: it is what decides headroom, and it is
      // what the recording will be judged on later.
      const peakDb = absPeak > 0 ? 20 * Math.log10(absPeak) : FLOOR_DB;
      peaks = observePeak(peaks, peakDb);
      const sessionPeakDb = Math.max(FLOOR_DB, robustPeakDb(peaks.highest, peaks.secondHighest));
      if (peakDb > MIC_LEVELS.signalFloorDb) speechMs += elapsed * 1_000;

      // Edges, not frames: a clipping word spans dozens of frames and is one
      // thing that happened.
      const clippingNow = absPeak >= CLIP_SAMPLE;
      if (clippingNow && !clippingLastFrame) clipEvents += 1;
      clippingLastFrame = clippingNow;

      if (level > 0.08) seenSignal = true;

      setState({
        level,
        peak: Math.max(0, peakRef.current),
        hasSignal: seenSignal,
        clipping: clippingNow,
        sessionPeakDb,
        speechMs,
        clipEvents,
        // One clipping frame is a peak; the verdict waits for a second event,
        // for the same reason the session peak discards its highest reading.
        assessment: assessMicLevel({
          sessionPeakDb,
          speechMs,
          clipping: clipEvents >= 2,
        }),
      });
    };

    frame = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(frame);
      source.disconnect();
      analyser.disconnect();
      void context.close();
    };
  }, [track]);

  return state;
}
