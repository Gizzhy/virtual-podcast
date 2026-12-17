#!/usr/bin/env tsx
/**
 * Tests for microphone assessment.
 *
 * These thresholds decide whether somebody is interrupted in the green room
 * and told to fix their input before recording an hour of unusable audio. Both
 * failure modes are expensive: a warning that is usually wrong gets ignored
 * when it is right, and a warning that never fires let a real session reach
 * -50 LUFS with nothing said about it.
 *
 * Usage:  npm run test:media
 */
import {
  assessMicLevel,
  dbToMeter,
  headsetWarning,
  looksLikeHeadsetMic,
  MIC_LEVELS,
} from '../src/lib/media/microphone';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`${GREEN}PASS${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  } else {
    failed += 1;
    console.log(`${RED}FAIL${RESET} ${label}${detail ? ` ${DIM}${detail}${RESET}` : ''}`);
  }
}

const LOTS_OF_SPEECH = MIC_LEVELS.minSpeechMs * 3;

function main(): void {
  // ── Nothing to judge yet ────────────────────────────────────────────────
  {
    const silent = assessMicLevel({ sessionPeakDb: -70, speechMs: 0, clipping: false });
    check('silence is not called quiet', silent.verdict === 'silent', silent.text);
    check('silence is not a warning', silent.tone === 'info');

    // A genuinely quiet mic, but heard for 200ms. Warning now would be a
    // coin flip, and a warning that is usually wrong gets ignored.
    const tooSoon = assessMicLevel({ sessionPeakDb: -40, speechMs: 200, clipping: false });
    check('a quiet mic is not judged before it has been heard properly',
      tooSoon.verdict === 'waiting', tooSoon.text);

    const justEnough = assessMicLevel({
      sessionPeakDb: -40,
      speechMs: MIC_LEVELS.minSpeechMs,
      clipping: false,
    });
    check('and is judged once it has', justEnough.verdict === 'quiet', justEnough.text);
  }

  // ── The quiet warning, which is the whole point ─────────────────────────
  {
    // The real session measured about -50 LUFS; its peaks were down here.
    const veryQuiet = assessMicLevel({
      sessionPeakDb: -42,
      speechMs: LOTS_OF_SPEECH,
      clipping: false,
    });
    check('a very quiet mic is flagged', veryQuiet.verdict === 'quiet');
    check('with the wording asked for', veryQuiet.text.includes('very quiet'), veryQuiet.text);
    check('and says where to fix it',
      /system sound settings/.test(veryQuiet.remedy ?? '') &&
        /closer/.test(veryQuiet.remedy ?? ''),
      veryQuiet.remedy ?? '');
    check('as a real warning, not a note', veryQuiet.tone === 'bad');

    // Just above the line: usable, so do not shout.
    const borderline = assessMicLevel({
      sessionPeakDb: MIC_LEVELS.quietPeakDb + 0.5,
      speechMs: LOTS_OF_SPEECH,
      clipping: false,
    });
    check('just above the line is "low", not "quiet"', borderline.verdict === 'low', borderline.text);
    check('and is only a nudge', borderline.tone === 'warn');
  }

  // ── The target zone ─────────────────────────────────────────────────────
  {
    const good = assessMicLevel({ sessionPeakDb: -12, speechMs: LOTS_OF_SPEECH, clipping: false });
    check('mid-band is good', good.verdict === 'good', good.text);
    check('and says nothing needs doing', good.remedy === undefined);

    check('the bottom of the band is good',
      assessMicLevel({ sessionPeakDb: MIC_LEVELS.targetPeakMinDb, speechMs: LOTS_OF_SPEECH, clipping: false })
        .verdict === 'good');
    check('the top of the band is good',
      assessMicLevel({ sessionPeakDb: MIC_LEVELS.targetPeakMaxDb, speechMs: LOTS_OF_SPEECH, clipping: false })
        .verdict === 'good');

    const hot = assessMicLevel({ sessionPeakDb: -2, speechMs: LOTS_OF_SPEECH, clipping: false });
    check('above the band is hot', hot.verdict === 'hot', hot.text);

    // A real session stored +13.8 dBFS. Either signal must be enough on its
    // own: the flag is set by one frame that happened to contain a full-scale
    // sample, which depends on an animation frame landing on it, while the
    // session peak is a running maximum that cannot be missed once seen.
    check('a clipped session peak is clipping even if the frame flag never latched',
      assessMicLevel({ sessionPeakDb: 13.8, speechMs: LOTS_OF_SPEECH, clipping: false })
        .verdict === 'clipping');
    check('full scale is clipping, not merely hot',
      assessMicLevel({ sessionPeakDb: 0, speechMs: LOTS_OF_SPEECH, clipping: false })
        .verdict === 'clipping');
    check('just under full scale is still only hot',
      assessMicLevel({ sessionPeakDb: -1, speechMs: LOTS_OF_SPEECH, clipping: false })
        .verdict === 'hot');

    // Clipping outranks everything, including not having heard much yet:
    // it is the one fault that cannot be repaired afterwards.
    const clipped = assessMicLevel({ sessionPeakDb: -1, speechMs: 10, clipping: true });
    check('clipping is reported immediately', clipped.verdict === 'clipping', clipped.text);
    check('clipping outranks a quiet reading',
      assessMicLevel({ sessionPeakDb: -50, speechMs: LOTS_OF_SPEECH, clipping: true }).verdict ===
        'clipping');
  }

  // ── The meter mapping ───────────────────────────────────────────────────
  {
    check('0 dBFS is full scale', dbToMeter(0) === 1);
    check('the floor is empty', dbToMeter(-60) === 0);
    check('below the floor does not go negative', dbToMeter(-90) === 0);
    check('above full scale does not overflow', dbToMeter(6) === 1);
    check('-30 dBFS is halfway', Math.abs(dbToMeter(-30) - 0.5) < 0.001);
    check('an unmeasurable value reads empty', dbToMeter(Number.NEGATIVE_INFINITY) === 0);
    // The band drawn on the meter must come from the same numbers the verdict
    // uses, or people aim at one thing and get told off about another.
    check('the drawn band matches the verdict thresholds',
      dbToMeter(MIC_LEVELS.targetPeakMinDb) < dbToMeter(MIC_LEVELS.targetPeakMaxDb) &&
        dbToMeter(MIC_LEVELS.quietPeakDb) < dbToMeter(MIC_LEVELS.targetPeakMinDb));
  }

  // ── Bluetooth headset microphones ───────────────────────────────────────
  {
    check('AirPods are caught', looksLikeHeadsetMic('Gideon\u2019s AirPods Pro', 48_000) !== null);
    check('a Hands-Free profile is caught',
      looksLikeHeadsetMic('Headphones (Hands-Free AG Audio)', 48_000) !== null);
    check('the word Headset is caught', looksLikeHeadsetMic('Jabra Evolve Headset', 48_000) !== null);
    check('Bluetooth in the name is caught', looksLikeHeadsetMic('Bluetooth Audio', 48_000) !== null);
    check('WH-1000XM5 is caught', looksLikeHeadsetMic('WH-1000XM5', 44_100) !== null);

    // The giveaway when the name says nothing: Bluetooth cannot carry good
    // playback and a microphone at once, so the whole device drops to a call
    // profile and the sample rate collapses.
    const byRate = looksLikeHeadsetMic('Generic Audio Device', 16_000);
    check('a narrowband sample rate is caught on its own', byRate !== null, byRate?.detail ?? '');
    check('and says which signal it was', byRate?.reason === 'sample-rate');
    check('both signals together are reported as both',
      looksLikeHeadsetMic('AirPods Pro', 16_000)?.reason === 'both');

    check('a real microphone is left alone',
      looksLikeHeadsetMic('MacBook Pro Microphone', 48_000) === null);
    check('a USB interface is left alone',
      looksLikeHeadsetMic('Scarlett Solo USB', 48_000) === null);
    check('an unnamed device at full rate is left alone',
      looksLikeHeadsetMic('', 48_000) === null);
    check('a missing label does not crash it', looksLikeHeadsetMic(null, 48_000) === null);
    check('a missing sample rate does not crash it',
      looksLikeHeadsetMic('MacBook Pro Microphone', null) === null);
    // 0 is "unknown", not "narrowband".
    check('an unknown sample rate is not treated as narrowband',
      looksLikeHeadsetMic('Generic Audio Device', 0) === null);

    const warning = headsetWarning({ reason: 'label', detail: '"AirPods" looks like a headset mic' });
    check('the warning explains the trade-off',
      /call quality/.test(warning.remedy) && /keep wearing the headphones/i.test(warning.remedy),
      warning.remedy);
    check('and does not tell them to take the headphones off',
      !/remove|take off/i.test(warning.remedy));
  }

  console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
  if (failed > 0) process.exit(1);
}

main();
