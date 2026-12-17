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
import {
  evaluateMicCheck,
  observePeak,
  recordingClipWarning,
  robustPeakDb,
  shouldWarnWhileRecording,
  EMPTY_PEAKS,
  MIC_CHECK,
} from '../src/lib/media/mic-check';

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

  // ── The green room check ────────────────────────────────────────────────
  //
  // The meter worked perfectly and a session was still recorded without
  // anyone looking at their level, because nothing ever asked them to speak.
  {
    const assess = (peak: number, speech: number, clipping = false) =>
      assessMicLevel({ sessionPeakDb: peak, speechMs: speech, clipping });

    const cold = evaluateMicCheck(assess(-60, 0), 0, false);
    check('check: it asks for speech before Join is available', cold.holdsJoin);
    check('check: with the wording asked for', cold.prompt === 'Say a sentence to test your mic.',
      cold.prompt ?? '');
    check('check: and nothing is reported before anything was heard', cold.warning === null);

    const half = evaluateMicCheck(assess(-12, 1_500), 1_500, false);
    check('check: partway through it still holds', half.holdsJoin);
    check('check: and shows how far along it is', Math.abs(half.progress - 0.5) < 1e-9,
      String(half.progress));

    const good = evaluateMicCheck(assess(-12, MIC_CHECK.requiredSpeechMs), MIC_CHECK.requiredSpeechMs, false);
    check('check: a good level releases Join', !good.holdsJoin);
    check('check: with nothing to warn about', good.warning === null);
    check('check: and the ordinary label', good.joinLabel === 'Enter the studio', good.joinLabel);

    // No hard blocks. One cough must never lock somebody out of a session.
    const quiet = evaluateMicCheck(assess(-45, MIC_CHECK.requiredSpeechMs), MIC_CHECK.requiredSpeechMs, false);
    check('check: a quiet mic warns but does not block', !quiet.holdsJoin && quiet.warning !== null);
    check('check: and the button says so', quiet.joinLabel === 'Enter the studio anyway',
      quiet.joinLabel);
    check('check: the warning carries the fix',
      /system sound settings/.test(quiet.warning?.remedy ?? ''), quiet.warning?.remedy ?? '');

    const clipped = evaluateMicCheck(assess(-2, MIC_CHECK.requiredSpeechMs, true), MIC_CHECK.requiredSpeechMs, false);
    check('check: clipping warns but still does not block', !clipped.holdsJoin);
    check('check: and says how to fix it',
      /turn your input gain down/i.test(clipped.warning?.remedy ?? ''), clipped.warning?.remedy ?? '');

    // Clipping is worth saying at once: waiting three seconds to mention the
    // one unrepairable fault only means three more seconds of it.
    const clippedEarly = evaluateMicCheck(assess(-2, 300, true), 300, false);
    check('check: clipping is reported before the check finishes',
      clippedEarly.warning !== null && clippedEarly.holdsJoin);
    check('check: a merely quiet reading waits until there is enough evidence',
      evaluateMicCheck(assess(-45, 300), 300, false).warning === null);

    const skipped = evaluateMicCheck(assess(-60, 0), 0, true);
    check('check: Skip releases Join immediately', !skipped.holdsJoin);
    check('check: and stops asking', skipped.prompt === null);
    const skippedBad = evaluateMicCheck(assess(-45, MIC_CHECK.requiredSpeechMs), MIC_CHECK.requiredSpeechMs, true);
    check('check: but skipping does not hide a problem already found',
      skippedBad.warning !== null);
  }

  // ── Clipping while recording ────────────────────────────────────────────
  {
    check('recording: one clip does not interrupt anybody', !shouldWarnWhileRecording(1, true));
    check('recording: two do not either', !shouldWarnWhileRecording(2, true));
    check('recording: repeated clipping does',
      shouldWarnWhileRecording(MIC_CHECK.clipEventsForWarning, true));
    check('recording: and never when not recording',
      !shouldWarnWhileRecording(99, false));
    const warning = recordingClipWarning(7);
    check('recording: the warning says how often', warning.text.includes('7 times'), warning.text);
    check('recording: and that the rest can still be saved',
      /rest of the recording can still be clean/.test(warning.remedy));
  }

  // ── One frame must not define a session ─────────────────────────────────
  //
  // A session stored +13.8 dBFS from a single frame while the recording
  // peaked at -5.46 and clipped nowhere, and that number sent somebody to
  // change system settings that were never wrong.
  {
    let peaks = EMPTY_PEAKS;
    for (const db of [-20, -18, -15, -16, -17]) peaks = observePeak(peaks, db);
    check('peaks: the highest is kept', peaks.highest === -15);
    check('peaks: and so is the runner-up', peaks.secondHighest === -16);
    check('peaks: the reported peak is the runner-up',
      robustPeakDb(peaks.highest, peaks.secondHighest) === -16);

    // The real case: one absurd frame among ordinary ones.
    let glitched = EMPTY_PEAKS;
    for (const db of [-20, -18, -15, -16]) glitched = observePeak(glitched, db);
    glitched = observePeak(glitched, 13.8);
    check('peaks: one glitch frame does not become the session peak',
      robustPeakDb(glitched.highest, glitched.secondHighest) === -15,
      String(robustPeakDb(glitched.highest, glitched.secondHighest)));
    check('peaks: though the glitch is still held, not silently dropped',
      glitched.highest === 13.8);

    // A real level that recurs survives, which is the whole point of taking
    // the second rather than discarding loud readings.
    let loud = EMPTY_PEAKS;
    for (const db of [-30, -4, -29, -4]) loud = observePeak(loud, db);
    check('peaks: a genuine peak that happens twice is reported',
      robustPeakDb(loud.highest, loud.secondHighest) === -4);

    check('peaks: a single reading is still reported, having nothing to compare',
      robustPeakDb(observePeak(EMPTY_PEAKS, -12).highest,
        observePeak(EMPTY_PEAKS, -12).secondHighest) === -12);
  }

  console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
  if (failed > 0) process.exit(1);
}

main();
