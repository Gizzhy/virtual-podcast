#!/usr/bin/env tsx
/**
 * Offline assertions for captions.
 *
 * The failures worth catching here are all silent ones. A caption that is
 * readable, correctly spelled, attributed to the right person and 600 ms late
 * looks fine in a screenshot and wrong in motion; a line deleted as mic bleed
 * is a sentence the viewer never sees and nobody knows is missing. So the
 * timing is measured out of the same concat timeline ffmpeg is given — by
 * accumulating the durations, which is literally what the demuxer does —
 * rather than being read back off the cue objects it came from.
 *
 * Usage:  npm run test:captions
 */
import {
  bandIntersects,
  breakIndexFor,
  buildCues,
  captionBand,
  captionConcatList,
  captionMetrics,
  captionTimeline,
  CAPTION_LIMITS,
  cueAt,
  dropRepeatLoops,
  dropSilentWords,
  findBleedRuns,
  formatSrtTime,
  formatVttTime,
  isDanglingWord,
  mergeCues,
  normaliseTranscriptStyle,
  requiredDurationMs,
  normaliseWord,
  transcriptStyle,
  resolveBleed,
  toSrt,
  toVtt,
  wrapLines,
  type BleedEvidence,
  type CaptionCue,
  type SpeakerTranscript,
  type TranscriptWord,
} from '../src/lib/render/captions';
import { tileRects } from '../src/lib/render/layout';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildEnvelope,
  crossCorrelate,
  estimateLagModes,
  makeEnergyLookup,
  relativeLevelDb,
  SpeechLevelTracker,
  windowLevelDb,
} from '../src/lib/render/speech-level';
import { parseWhisperClock, parseWhisperJson } from './lib/whisper';
import { DEFAULT_GEOMETRY } from '../src/lib/render/commands';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const DIM = '\u001b[2m';
const RESET = '\u001b[0m';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`${GREEN}ok${RESET}   ${label}`);
  } else {
    failed += 1;
    console.log(`${RED}FAIL${RESET} ${label}${detail ? `\n     ${DIM}${detail}${RESET}` : ''}`);
  }
}

function words(spec: readonly (readonly [string, number, number])[]): TranscriptWord[] {
  return spec.map(([text, startMs, endMs]) => ({ text, startMs, endMs }));
}

function speaker(
  slug: string,
  spec: readonly (readonly [string, number, number])[],
): SpeakerTranscript {
  return {
    participantUid: `uid-${slug}`,
    slug,
    displayName: slug.toUpperCase(),
    language: 'en',
    words: words(spec),
  };
}

// --- wrapping -------------------------------------------------------------

check(
  'a short line is one line',
  JSON.stringify(wrapLines(['hello', 'there'], 42, 2)) === JSON.stringify(['hello there']),
);
check(
  'a long sentence wraps at the character limit',
  (() => {
    const lines = wrapLines('one two three four five six seven'.split(' '), 20, 2);
    return lines !== null && lines.length === 2 && lines.every((line) => line.length <= 20);
  })(),
  JSON.stringify(wrapLines('one two three four five six seven'.split(' '), 20, 2)),
);
check(
  'and wraps as late as it can, rather than balancing the lines',
  JSON.stringify(wrapLines('one two three four five six seven'.split(' '), 20, 2)) ===
    JSON.stringify(['one two three four', 'five six seven']),
);
check(
  'more than will fit returns null, so the caller can close the cue',
  wrapLines('one two three four five six seven eight nine ten eleven twelve'.split(' '), 12, 2) ===
    null,
);
check('no words, no lines', wrapLines([], 42, 2) === null);
check(
  'a single word longer than a line is kept whole rather than hyphenated',
  JSON.stringify(wrapLines(['antidisestablishmentarianism'], 10, 2)) ===
    JSON.stringify(['antidisestablishmentarianism']),
);

// --- cue building ----------------------------------------------------------

const steady = speaker('ana', [
  ['Hello', 1000, 1300],
  ['everyone', 1300, 1900],
  ['and', 1900, 2100],
  ['welcome', 2100, 2700],
]);
const steadyCues = buildCues(steady);
check('a continuous phrase is one cue', steadyCues.length === 1, JSON.stringify(steadyCues));
check(
  'the cue starts at the first word and ends at the last',
  steadyCues[0]?.startMs === 1000 && steadyCues[0]?.endMs === 2700,
);
check('the cue carries its speaker', steadyCues[0]?.slug === 'ana');

const paused = buildCues(
  speaker('ana', [
    ['Hello', 1000, 1300],
    ['there', 1300, 1600],
    // A 1.2 s pause: a new cue, not a longer one.
    ['Right', 2800, 3200],
    ['then', 3200, 3500],
  ]),
);
check('a pause ends a cue', paused.length === 2, JSON.stringify(paused.map((c) => c.lines)));
check('and the next cue starts at the next word', paused[1]?.startMs === 2800);

const sentences = buildCues(
  speaker('ana', [
    ['Yes.', 1000, 1300],
    ['Absolutely', 1350, 1900],
  ]),
);
check('a full stop ends a cue', sentences.length === 2);

const longRun = buildCues(
  speaker('ana', Array.from({ length: 40 }, (_, i): [string, number, number] => [
    `word${i}`,
    1000 + i * 200,
    1000 + i * 200 + 190,
  ])),
);
check(
  'a long run is split into cues that each fit two lines',
  longRun.length > 1 && longRun.every((cue) => cue.lines.length <= CAPTION_LIMITS.maxLines),
  `cues=${longRun.length} lines=${longRun.map((c) => c.lines.length).join(',')}`,
);
check(
  'and no cue runs past the duration cap',
  longRun.every((cue) => cue.endMs - cue.startMs <= CAPTION_LIMITS.maxDurationMs + 1),
);
check(
  'cues never overlap each other',
  longRun.every((cue, index) => index === 0 || (longRun[index - 1]?.endMs ?? 0) <= cue.startMs),
);

const brief = buildCues(speaker('ana', [['Hm', 1000, 1120]]));
check(
  'a 120 ms word is held long enough to read',
  (brief[0]?.endMs ?? 0) - (brief[0]?.startMs ?? 0) >= CAPTION_LIMITS.minDurationMs,
  JSON.stringify(brief),
);
check(
  'but never past the next cue',
  (() => {
    const cues = buildCues(
      speaker('ana', [
        ['Hm', 1000, 1120],
        ['right', 2000, 2400],
      ]),
    );
    return (cues[0]?.endMs ?? 0) <= (cues[1]?.startMs ?? 0);
  })(),
);

// --- where a cue breaks when it runs out of room ----------------------------

{
  check('a conjunction cannot end a line', isDanglingWord('or') && isDanglingWord('for'));
  check('nor a bare pronoun', isDanglingWord('i') && isDanglingWord('we'));
  check(
    'but a complete utterance can, however short',
    !isDanglingWord('yes') && !isDanglingWord('no') && !isDanglingWord('right'),
  );
  check('and so can a word with a comma on it', !isDanglingWord('and,') && !isDanglingWord('so.'));

  const words = (list: readonly [string, number, number][]): TranscriptWord[] =>
    list.map(([text, startMs, endMs]) => ({ text, startMs, endMs }));

  check(
    'a full stop is the best break there is',
    breakIndexFor(
      words([
        ['one', 0, 200], ['two.', 200, 400], ['three', 400, 600], ['four', 600, 800],
      ]),
    ) === 2,
  );
  check(
    'a comma will do when there is no full stop',
    breakIndexFor(
      words([
        ['one', 0, 200], ['two,', 200, 400], ['three', 400, 600], ['four', 600, 800],
      ]),
    ) === 2,
  );
  check(
    'and failing both, a pause between two words',
    breakIndexFor(
      words([
        ['one', 0, 200], ['two', 200, 400], ['three', 800, 1000], ['four', 1000, 1200],
      ]),
    ) === 2,
    'a 400 ms gap after "two"',
  );
  check(
    'a pause shorter than softBreakMs is not a break',
    breakIndexFor(
      words([
        ['one', 0, 200], ['two', 200, 400], ['three', 500, 700], ['four', 700, 900],
      ]),
    ) === 4,
  );
  check(
    'never back past halfway, however good the break looks',
    breakIndexFor(
      words([
        ['one.', 0, 200], ['two', 200, 400], ['three', 400, 600], ['four', 600, 800],
        ['five', 800, 1000], ['six', 1000, 1200],
      ]),
    ) >= 3,
  );
  check(
    'a lone word is emitted even if it dangles: shedding it would emit nothing',
    breakIndexFor(words([['and', 0, 200]])) === 1,
    'measured on a real session: one cue in 513, where whisper timed a single '
      + 'word across seven seconds and the duration cap closed the cue around it',
  );
  check(
    'with nothing to break on, trailing dangling words are pushed to the next cue',
    breakIndexFor(
      words([
        ['now', 0, 200], ['in', 200, 400], ['2026', 400, 600],
        ['or', 600, 700], ['for', 700, 800], ['i', 800, 900],
      ]),
    ) === 3,
    'the three words that ended the real cue are held back',
  );
}

{
  // The line the session actually produced:
  //   "do you think making it in 70s and now in 2026 or for i"
  // Three words whose only job is to introduce what comes next, and then the
  // cue ended. No pauses and no punctuation anywhere in it, which is the hard
  // case: the break can only be decided by what the words ARE.
  const text =
    'do you think making it in 70s and now in 2026 or for i dont want to mention the boomers really'.split(' ');
  const spoken = speaker(
    'gideon',
    text.map((word, index): [string, number, number] => [
      word,
      1000 + index * 300,
      1000 + index * 300 + 260,
    ]),
  );
  const cues = buildCues(spoken);

  check(
    'no cue ends on a word that leaves the phrase hanging',
    cues.every((cue) => {
      const last = cue.words[cue.words.length - 1];
      return !last || !isDanglingWord(last.text);
    }),
    cues.map((cue) => cue.lines.join(' / ')).join('  |  '),
  );
  check(
    'and in particular not on "or for i"',
    !cues.some((cue) => /\b(or|for|i)$/.test(cue.lines.join(' '))),
  );
  check(
    'every word still reaches a cue — breaking differently must not lose any',
    cues.flatMap((cue) => cue.words.map((word) => word.text)).join(' ') === text.join(' '),
  );
  check(
    'cues stay in order and never overlap',
    cues.every((cue, index) => index === 0 || (cues[index - 1]?.endMs ?? 0) <= cue.startMs),
  );
  check(
    'and each still fits the band',
    cues.every((cue) => cue.lines.length <= CAPTION_LIMITS.maxLines),
  );
}

{
  // A pause mid-phrase is a better break than running out of characters.
  // Twelve words that will not fit in two lines, with a 350 ms breath after
  // the sixth: a breath, not a stop, so gapBreakMs does not end the cue and
  // the break is placed by phrasing or not at all.
  const before = ['Rendering', 'several', 'camera', 'tracks', 'together', 'properly'];
  const after = ['takes', 'considerably', 'longer', 'than', 'anybody', 'expects'];
  const withBreath: [string, number, number][] = [];
  let at = 1000;
  for (const word of before) {
    withBreath.push([word, at, at + 260]);
    at += 300;
  }
  at += 350;
  for (const word of after) {
    withBreath.push([word, at, at + 260]);
    at += 300;
  }
  const cues = buildCues(speaker('ana', withBreath));
  check(
    'a cue broken for room ends at the breath',
    cues.length === 2 && cues[0]?.words[cues[0].words.length - 1]?.text === 'properly',
    cues.map((cue) => cue.lines.join(' / ')).join('  |  '),
  );
  check(
    'and the next cue picks up at the word after it',
    cues[1]?.words[0]?.text === 'takes',
  );
  check(
    'no words are lost to the break',
    cues.flatMap((cue) => cue.words.map((word) => word.text)).join(' ') ===
      [...before, ...after].join(' '),
  );
}

// --- every speaker reads the same way ---------------------------------------

{
  const punctuated = [
    { text: 'Hi,', startMs: 0, endMs: 200 },
    { text: 'hello', startMs: 200, endMs: 400 },
    { text: 'everybody.', startMs: 400, endMs: 800 },
  ];
  const bare = [
    { text: 'hi', startMs: 0, endMs: 200 },
    { text: 'hello', startMs: 200, endMs: 400 },
    { text: 'everybody', startMs: 400, endMs: 800 },
  ];
  check('a punctuated track reads as formatted', transcriptStyle(punctuated).formatted);
  check('and a bare one does not', !transcriptStyle(bare).formatted);
  check(
    'the measured session is the threshold: 0% versus 17%',
    !transcriptStyle(
      Array.from({ length: 100 }, (_, i) => ({ text: `word${i}`, startMs: i * 100, endMs: i * 100 + 90 })),
    ).formatted &&
      transcriptStyle(
        Array.from({ length: 100 }, (_, i) => ({
          text: i % 6 === 0 ? `Word${i},` : `word${i}`,
          startMs: i * 100,
          endMs: i * 100 + 90,
        })),
      ).formatted,
  );

  const fixed = normaliseTranscriptStyle({
    participantUid: 'u1',
    slug: 'gideon',
    displayName: 'Gideon',
    language: 'en',
    words: [
      { text: 'hi', startMs: 0, endMs: 200 },
      { text: 'hello', startMs: 200, endMs: 400 },
      { text: 'everybody', startMs: 400, endMs: 800 },
      // A 1.2 s silence: a sentence ended here and another began.
      { text: 'i', startMs: 2000, endMs: 2150 },
      { text: 'think', startMs: 2150, endMs: 2500 },
      { text: 'so', startMs: 2500, endMs: 2700 },
    ],
  });
  const said = fixed.speaker.words.map((word) => word.text);
  check('a sentence gets a capital', said[0] === 'Hi', said.join(' '));
  check('a silence ends the sentence before it', said[2] === 'everybody.', said.join(' '));
  check('and starts the next one with a capital', said[3] === 'I', said.join(' '));
  check('"I" is capitalised wherever it is', said[3] === 'I');
  check('the last word ends the last sentence', said[5] === 'so.', said.join(' '));
  check('and the timings are untouched', fixed.speaker.words[3]?.startMs === 2000);

  const already = normaliseTranscriptStyle({
    participantUid: 'u2',
    slug: 'okongo',
    displayName: 'Okongo',
    language: 'en',
    words: punctuated,
  });
  check('a track that came back formatted is left alone', already.changed === 0);

  const japanese = normaliseTranscriptStyle({
    participantUid: 'u3',
    slug: 'kenji',
    displayName: 'Kenji',
    language: 'ja',
    words: [
      { text: 'こんにちは', startMs: 0, endMs: 400 },
      { text: 'みなさん', startMs: 400, endMs: 900 },
    ],
  });
  check(
    'a non-Latin script is left alone: a full stop is the wrong mark there',
    japanese.changed === 0,
  );
}

// --- timing, measured off the burn-in timeline ------------------------------

{
  // Three cues at known times, with a gap between each.
  const cues = buildCues(
    speaker('ana', [
      ['First', 1000, 1400],
      ['cue.', 1400, 1800],
      ['Second', 4000, 4500],
      ['cue.', 4500, 5000],
      ['Third', 9000, 9400],
      ['cue.', 9400, 9800],
    ]),
  );
  const paths = cues.map((_cue, index) => `/tmp/cue-${index}.png`);
  const entries = captionTimeline(cues, paths, '/tmp/gap.png', 12_000);

  // Accumulate durations exactly as the concat demuxer does, and ask where
  // each cue image actually begins.
  const starts = new Map<number, number>();
  let cursor = 0;
  for (const entry of entries) {
    if (entry.cueIndex !== null) starts.set(entry.cueIndex, cursor);
    cursor += entry.durationMs;
  }

  check(
    'every cue image starts at the moment its first word is spoken',
    cues.every((cue, index) => starts.get(index) === cue.startMs),
    [...starts.entries()].map(([i, at]) => `${i}:${at} vs ${cues[i]?.startMs}`).join(' '),
  );
  check(
    'the timeline covers the whole render, with no drift at the end',
    cursor === 12_000,
    `accumulated ${cursor}`,
  );
  check(
    'the gaps between cues are transparent, not the previous caption held over',
    entries.filter((entry) => entry.cueIndex === null).every((entry) => entry.path === '/tmp/gap.png'),
  );
  check(
    'a caption is on screen for exactly as long as its cue',
    entries
      .filter((entry) => entry.cueIndex !== null)
      .every((entry) => {
        const cue = cues[entry.cueIndex ?? -1];
        return cue !== undefined && entry.durationMs === cue.endMs - cue.startMs;
      }),
  );

  // And the question a viewer would ask: is the right caption up when the
  // word is said?
  check(
    'at the midpoint of every word, the caption on screen contains that word',
    speaker('ana', [
      ['First', 1000, 1400],
      ['cue.', 1400, 1800],
      ['Second', 4000, 4500],
      ['cue.', 4500, 5000],
      ['Third', 9000, 9400],
      ['cue.', 9400, 9800],
    ]).words.every((word) => {
      const at = cueAt(cues, (word.startMs + word.endMs) / 2);
      return at !== null && at.lines.join(' ').includes(word.text.replace(/[.]$/, ''));
    }),
  );
  check('nothing is on screen before the first word', cueAt(cues, 500) === null);
  check('nor in the silence between cues', cueAt(cues, 3000) === null);

  const list = captionConcatList(entries);
  check(
    'the concat list repeats the final image, so the last caption is not cut a frame short',
    list.trimEnd().endsWith(`file '${entries[entries.length - 1]?.path}'`),
    list.split('\n').slice(-3).join(' | '),
  );
  check(
    'every entry in the list carries a duration',
    list.split('\n').filter((line) => line.startsWith('duration ')).length === entries.length,
  );
}

check(
  'a cue list and an image list of different lengths is refused',
  (() => {
    try {
      captionTimeline([{ startMs: 0, endMs: 1, slug: 'a', speaker: 'A', participantUid: 'u', lines: ['x'], words: [] }], [], '/tmp/gap.png', 10);
      return false;
    } catch {
      return true;
    }
  })(),
);

// --- speaker attribution ------------------------------------------------------

{
  const ana = buildCues(speaker('ana', [['Mine', 1000, 1400], ['entirely.', 1400, 1800]]));
  const bo = buildCues(speaker('bo', [['Mine', 5000, 5400], ['instead.', 5400, 5800]]));
  const merged = mergeCues([ana, bo]);
  check('merged cues are in time order', merged.cues.every((cue, i) => i === 0 || (merged.cues[i - 1]?.startMs ?? 0) <= cue.startMs));
  check(
    'each cue keeps the speaker whose track it came from',
    merged.cues[0]?.slug === 'ana' && merged.cues[1]?.slug === 'bo',
    merged.cues.map((c) => `${c.slug}@${c.startMs}`).join(' '),
  );
  check(
    'and their display name, for the on-screen prefix',
    merged.cues[0]?.speaker === 'ANA' && merged.cues[1]?.speaker === 'BO',
  );
  check(
    'attribution survives into the .srt',
    toSrt(merged.cues, { speakerNames: true }).includes('ANA: Mine entirely.'),
    toSrt(merged.cues, { speakerNames: true }).split('\n').slice(0, 4).join(' | '),
  );
}

// --- simultaneous speech ---------------------------------------------------------

{
  const ana = buildCues(speaker('ana', [['Talking', 1000, 2000], ['over', 2000, 2600]]));
  const bo = buildCues(speaker('bo', [['each', 2000, 2600], ['other', 2600, 3200]]));
  const merged = mergeCues([ana, bo], () => null);
  check(
    'two people at once do not produce two captions at once',
    merged.cues.every(
      (cue, index) => index === 0 || (merged.cues[index - 1]?.endMs ?? 0) <= cue.startMs,
    ),
    merged.cues.map((c) => `${c.slug} ${c.startMs}-${c.endMs}`).join(' '),
  );
  check('and the collision is reported rather than hidden', merged.resolutions.length > 0);
}

// --- a cue is never shorter than its own words ------------------------------------

{
  // The regression, from session p8dm79qmw4x7my7m6s37. Thirteen words spanning
  // 3.25s were put on screen for 570ms, because a single louder "hello"
  // overlapped the sentence and the trim floor was a flat 450ms constant.
  const sentence = buildCues(
    speaker('gideon-akinlotan', [
      ['hi', 190, 400], ['hello', 400, 700], ['everybody', 700, 1100],
      ['so', 1100, 1300], ['nice', 1300, 1600], ['to', 1600, 1750],
      ['have', 1750, 1950], ['you', 1950, 2100], ['here', 2100, 2400],
      ['good', 2400, 2700], ['morning', 2700, 3050], ['good', 3050, 3250],
      ['afternoon', 3250, 3440],
    ]),
  );
  const fragment = buildCues(speaker('okongooooo', [['hello', 760, 3170]]));
  // The fragment is louder over the overlap, exactly as it was in the session.
  const merged = mergeCues([sentence, fragment], (slug) =>
    slug === 'okongooooo' ? -29 : -45,
  );
  const kept = merged.cues.find((cue) => cue.slug === 'gideon-akinlotan');
  check(
    'regression: a sentence is not cut to 570ms by a louder one-word fragment',
    kept !== undefined && kept.endMs - kept.startMs >= 3440 - 190,
    merged.cues.map((c) => `${c.slug} ${c.startMs}-${c.endMs}`).join(' '),
  );
  check(
    'regression: and the fragment gives way, since it carries less speech',
    merged.cues.length === 1 &&
      merged.resolutions.some((r) => r.slug === 'okongooooo' && r.action === 'dropped'),
    JSON.stringify(merged.resolutions),
  );
}

{
  const cue = buildCues(speaker('ana', [['one', 1000, 1200], ['two', 1200, 4000]]))[0];
  check(
    'a cue must last at least as long as its words take to say',
    cue !== undefined && requiredDurationMs(cue) === 3000,
    JSON.stringify(cue),
  );
  const brief = buildCues(speaker('ana', [['yes', 1000, 1180]]))[0];
  check(
    'and a word too quick to read is held for the readability minimum instead',
    brief !== undefined && requiredDurationMs(brief) === CAPTION_LIMITS.minDurationMs,
    JSON.stringify(brief),
  );
}

{
  // The invariant over a whole timeline rather than one example: three people
  // talking across each other, every cue checked.
  const ana = buildCues(
    speaker('ana', [
      ['so', 0, 300], ['the', 300, 600], ['thing', 600, 1400], ['is', 1400, 1600],
      ['this', 1600, 2900], ['and', 4000, 4200], ['also', 4200, 5200],
    ]),
  );
  const bo = buildCues(
    speaker('bo', [
      ['wait', 500, 700], ['no', 2800, 3000], ['hold', 3000, 3400],
      ['on', 3400, 4600], ['really', 6000, 6900],
    ]),
  );
  const cy = buildCues(
    speaker('cy', [['yeah', 1500, 1700], ['exactly', 2000, 2200], ['right', 4500, 4700]]),
  );
  const levels: Record<string, number> = { ana: -20, bo: -24, cy: -18 };
  const merged = mergeCues([ana, bo, cy], (slug) => levels[slug] ?? null);

  const tooShort = merged.cues.filter(
    (cue) => cue.endMs - cue.startMs < requiredDurationMs(cue),
  );
  check(
    'every cue on the merged timeline lasts at least as long as its words',
    tooShort.length === 0,
    tooShort.map((c) => `${c.slug} ${c.startMs}-${c.endMs} needs ${requiredDurationMs(c)}`).join(' '),
  );
  // The readability minimum, with the one exception that cannot be designed
  // away: a cue flushed at a full stop can be followed immediately by the next
  // one, and holding it longer would delay a caption rather than lengthen this
  // one. Such a cue runs right up to its successor, which is the most screen
  // time that exists to give it. Anything else is a violation.
  const unreadable = merged.cues.filter((cue, index) => {
    if (cue.endMs - cue.startMs >= CAPTION_LIMITS.minDurationMs) return false;
    const next = merged.cues[index + 1];
    return next === undefined || cue.endMs < next.startMs;
  });
  check(
    'and no cue is under the readability minimum while screen time went spare',
    unreadable.length === 0,
    unreadable.map((c) => `${c.slug} ${c.startMs}-${c.endMs}`).join(' '),
  );
  check(
    'and the timeline is still strictly non-overlapping',
    merged.cues.every(
      (cue, index) => index === 0 || (merged.cues[index - 1]?.endMs ?? 0) <= cue.startMs,
    ),
    merged.cues.map((c) => `${c.slug} ${c.startMs}-${c.endMs}`).join(' '),
  );
  check(
    'and every overlap is resolved by one cue going, never by squeezing one',
    merged.resolutions.length > 0 &&
      merged.resolutions.every((resolution) => resolution.action === 'dropped'),
    JSON.stringify(merged.resolutions),
  );
  check(
    'and the band goes to the cue carrying more speech, not merely the louder one',
    // cy is the loudest track here, but interjects single words across ana's
    // sentences, so ana keeps the band.
    merged.cues.filter((cue) => cue.slug === 'ana').length >= 2,
    merged.cues.map((c) => `${c.slug} ${c.startMs}-${c.endMs}`).join(' '),
  );
}

{
  // A cue held short for a neighbour that is then dropped must get the freed
  // screen time back. Found on the real session: eight cues under the minimum
  // and one lasting 1 ms, because the per-speaker extension ran before the
  // merge and its ceiling disappeared underneath it.
  const ana = buildCues(speaker('ana', [['so.', 0, 200], ['right.', 300, 500]]));
  const bo = buildCues(
    speaker('bo', [
      ['actually', 350, 900], ['hold', 900, 1400], ['on', 1400, 1900],
      ['a', 1900, 2100], ['second', 2100, 4000],
    ]),
  );
  const merged = mergeCues([ana, bo], () => null);
  const first = merged.cues[0];
  const next = merged.cues[1];
  check(
    "a cue reclaims time freed by its neighbour's removal",
    first !== undefined && next !== undefined && first.endMs === next.startMs,
    merged.cues.map((c) => `${c.slug} ${c.startMs}-${c.endMs}`).join(' '),
  );
  check(
    'and it is held for as long as there is screen time to hold it',
    first !== undefined && first.endMs - first.startMs > 200,
    merged.cues.map((c) => `${c.slug} ${c.startMs}-${c.endMs}`).join(' '),
  );
}

// --- mic bleed -----------------------------------------------------------------

check('punctuation and case are ignored when comparing hearings', normaliseWord('Yeah,') === normaliseWord('yeah'));
check('and so are accents', normaliseWord('café') === 'cafe');

{
  const loud = words([
    ['so', 1000, 1200],
    ['what', 1200, 1500],
    ['happened', 1500, 2100],
  ]);
  // The same three words, heard 120 ms later through someone else's mic.
  const quiet = words([
    ['so', 1120, 1320],
    ['what', 1320, 1620],
    ['happened', 1620, 2220],
  ]);
  const runs = findBleedRuns(loud, quiet, 400);
  check(
    'the same phrase on two tracks is found as one run',
    runs.length === 1 && runs[0]?.length === 3,
    JSON.stringify(runs),
  );
  check(
    'but not when the two are far enough apart to be a genuine echo of topic',
    findBleedRuns(loud, words([['so', 9000, 9200]]), 400).length === 0,
  );
}

/** Evidence that knows nothing, as the starting point for each case. */
function noEvidence(overrides: Partial<BleedEvidence> = {}): BleedEvidence {
  return {
    lagFor: () => null,
    modesFor: () => null,
    rawLevelDb: () => null,
    speechLevelDb: () => null,
    ...overrides,
  };
}

const PHRASE: readonly (readonly [string, number, number])[] = [
  ['so', 1000, 1200],
  ['what', 1200, 1500],
  ['happened', 1500, 2100],
];
const PHRASE_LATE: readonly (readonly [string, number, number])[] = [
  ['so', 1140, 1340],
  ['what', 1340, 1640],
  ['happened', 1640, 2240],
];

// --- timing is the primary signal ------------------------------------------------

{
  // The pair's two modes: +130 ms when ana is the source, −220 ms when bo is.
  // The phrase measures +130, so it is ana's. Note that ana is NOT the louder
  // track here — level says the opposite — which is the exact situation that
  // broke the first implementation.
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({
      modesFor: () => ({ sourceFirstMs: 130, sourceSecondMs: -220, samples: 20, separationMs: 350 }),
      lagFor: () => ({ lagMs: 130, r: 0.8 }),
      rawLevelDb: (slug) => (slug === 'ana' ? -45 : -30),
    }),
  );
  check(
    'timing beats level: the earlier track keeps the phrase even when quieter',
    resolved.speakers[0]?.words.length === 3 &&
      resolved.speakers[1]?.words.length === 0 &&
      resolved.dropped[0]?.slug === 'bo',
    resolved.speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );
  check('and the decision says it was timing that made it', resolved.dropped[0]?.reason === 'timing');
}

{
  // The same pair, the same levels, but the phrase sits in the OTHER mode.
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({
      modesFor: () => ({ sourceFirstMs: 130, sourceSecondMs: -220, samples: 20, separationMs: 350 }),
      lagFor: () => ({ lagMs: -220, r: 0.8 }),
      rawLevelDb: (slug) => (slug === 'ana' ? -45 : -30),
    }),
  );
  check(
    'the other mode hands the phrase to the other track',
    resolved.speakers[0]?.words.length === 0 && resolved.speakers[1]?.words.length === 3,
    resolved.speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );
}

{
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({
      modesFor: () => ({ sourceFirstMs: 130, sourceSecondMs: -220, samples: 20, separationMs: 350 }),
      // Correlated too weakly to mean anything.
      lagFor: () => ({ lagMs: 130, r: 0.05 }),
    }),
  );
  check(
    'a lag measured on tracks that barely correlate is not used as timing',
    resolved.dropped[0]?.reason === 'earliest' && resolved.unresolved.length === 1,
    JSON.stringify(resolved.unresolved),
  );
  check(
    'and the phrase falls to the earliest track, not to the louder guess',
    resolved.dropped[0]?.slug === 'bo' && resolved.dropped[0]?.keptSlug === 'ana',
    JSON.stringify(resolved.dropped),
  );
}

{
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({ lagFor: () => ({ lagMs: 130, r: 0.9 }) }),
  );
  check(
    'a lag with no modes to compare it against is not used either',
    resolved.dropped[0]?.reason === 'earliest' && resolved.unresolved.length === 1,
  );
}

// --- level is secondary, and blunt -----------------------------------------------

{
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({ rawLevelDb: (slug) => (slug === 'ana' ? -20 : -40) }),
  );
  check(
    'with no timing, a 20 dB raw gap decides it',
    resolved.dropped.length === 1 && resolved.dropped[0]?.slug === 'bo' &&
      resolved.dropped[0]?.reason === 'level',
    JSON.stringify(resolved.dropped),
  );
}

{
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({ rawLevelDb: (slug) => (slug === 'ana' ? -30 : -38) }),
  );
  check(
    'an 8 dB gap is gain staging, not evidence, so level is not what decides',
    resolved.dropped[0]?.reason === 'earliest' && resolved.unresolved.length === 1,
    JSON.stringify(resolved.dropped),
  );
}

{
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence(),
  );
  check(
    'knowing nothing at all, the earliest track keeps the phrase',
    resolved.speakers[0]?.words.length === 3 && resolved.speakers[1]?.words.length === 0,
    JSON.stringify(resolved.speakers.map((entry) => entry.words.length)),
  );
  check(
    'and knowing nothing is reported rather than passed off as a measurement',
    resolved.unresolved[0]?.why.includes('nothing could tell them apart') === true,
    JSON.stringify(resolved.unresolved),
  );
}

// --- a declared bleed source outranks every measurement ---------------------------

{
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({
      // Every measurement says bo. The human says bo's mic was in the room.
      modesFor: () => ({ sourceFirstMs: -220, sourceSecondMs: 130, samples: 20, separationMs: 350 }),
      lagFor: () => ({ lagMs: 130, r: 0.9 }),
      rawLevelDb: (slug) => (slug === 'bo' ? -20 : -45),
      bleedSources: new Set(['bo']),
    }),
  );
  check(
    'a declared bleed source loses the phrase however loud or early it was',
    resolved.speakers[0]?.words.length === 3 &&
      resolved.speakers[1]?.words.length === 0 &&
      resolved.dropped[0]?.reason === 'declared',
    JSON.stringify(resolved.dropped.map((d) => `${d.slug}:${d.reason}`)),
  );
}

// --- nothing is ever lost from every track ----------------------------------------

{
  // Three tracks whose pairwise verdicts form a cycle: bo loses to ana, cy
  // loses to bo, ana loses to cy. Level alone cannot produce this — comparing
  // numbers is transitive — but timing can, because each pair is judged
  // against its own modes. Applied literally the phrase leaves the session.
  const verdict: Record<string, string> = {
    'ana|bo': 'bo',
    'bo|cy': 'cy',
    'ana|cy': 'ana',
  };
  const loserOf = (a: string, b: string): string | undefined => verdict[`${a}|${b}`];
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE), speaker('cy', PHRASE_LATE)],
    noEvidence({
      modesFor: () => ({ sourceFirstMs: 200, sourceSecondMs: -200, samples: 20, separationMs: 400 }),
      lagFor: (a, b) => ({ lagMs: loserOf(a, b) === b ? 200 : -200, r: 0.9 }),
    }),
  );
  const survivors = resolved.speakers.filter((entry) => entry.words.length > 0);
  check(
    'a phrase is never dropped from every track at once',
    survivors.length >= 1,
    resolved.speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );
  check(
    'and when that happens the earliest copy is the one kept',
    survivors.length === 1 && survivors[0]?.slug === 'ana',
    survivors.map((entry) => entry.slug).join(','),
  );
  check(
    'and the contradiction is reported, not silently resolved',
    resolved.unresolved.some((entry) => entry.why.includes('contradicted')),
    JSON.stringify(resolved.unresolved),
  );
}

// --- words invented over silence ----------------------------------------------------

{
  const subject = speaker('okon', [
    ['I', 1000, 1200],
    ['have', 4000, 4200],
    ["don't", 8000, 8200],
    ['properly', 12000, 12600],
  ]);
  const evidence = noEvidence({
    // The first three sit at -40 dBFS on a track whose speech runs at -18.
    rawLevelDb: (_slug, startMs) => (startMs >= 12000 ? -19 : -40),
    speechLevelDb: () => -18,
  });
  const filtered = dropSilentWords(subject, evidence);
  check(
    'lone words at -40 dB on a track that speaks at -18 are dropped',
    filtered.words.length === 1 && filtered.words[0]?.text === 'properly',
    filtered.words.map((word) => word.text).join(','),
  );
  check('and counted', filtered.droppedSilent === 3);
}

{
  // A quietly recorded track is not an empty one: everything here is 20 dB
  // down in absolute terms but right at this track's own speech level.
  const subject = speaker('quiet', [['genuinely', 1000, 1600], ['speaking', 1600, 2200]]);
  const filtered = dropSilentWords(
    subject,
    noEvidence({ rawLevelDb: () => -39, speechLevelDb: () => -40 }),
  );
  check(
    'a quiet track keeps its words, because both tests must agree',
    filtered.words.length === 2 && filtered.droppedSilent === 0,
  );
}

{
  const subject: SpeakerTranscript = {
    ...speaker('ana', []),
    words: [
      { text: 'certain', startMs: 1000, endMs: 1400, confidence: 0.92 },
      { text: 'mumble', startMs: 1400, endMs: 1700, confidence: 0.11 },
      { text: 'unknown', startMs: 1700, endMs: 2000, confidence: null },
    ],
  };
  const filtered = dropSilentWords(subject, noEvidence());
  check(
    'a word Whisper was 11% sure of is not worth a caption',
    filtered.words.length === 2 && !filtered.words.some((word) => word.text === 'mumble'),
    filtered.words.map((word) => word.text).join(','),
  );
  check(
    'but a word with no confidence figure is kept, not assumed bad',
    filtered.words.some((word) => word.text === 'unknown') && filtered.droppedUnsure === 1,
  );
}

// --- the report's per-microphone score -----------------------------------------------

{
  const resolved = resolveBleed(
    [speaker('ana', PHRASE), speaker('bo', PHRASE_LATE)],
    noEvidence({ rawLevelDb: (slug) => (slug === 'ana' ? -20 : -45) }),
  );
  const bo = resolved.scores.find((score) => score.slug === 'bo');
  const ana = resolved.scores.find((score) => score.slug === 'ana');
  check(
    'the track that lost everything scores as all bleed',
    bo?.bleedShare === 1 && bo?.wordsLostToBleed === 3 && bo?.timesCopy === 1,
    JSON.stringify(bo),
  );
  check('and is flagged as probably not wearing headphones', bo?.likelyNoHeadphones === true);
  check('while the speaker is not', ana?.likelyNoHeadphones === false, JSON.stringify(ana));
}

// --- lag modes ---------------------------------------------------------------------

{
  // Lags clustered around +130 and −220, as a real pair produces.
  const lags = [128, 132, 130, 126, 134, -218, -222, -220, -216, -224];
  const modes = estimateLagModes(lags);
  check(
    'two clusters of lag are found, higher first',
    modes !== null && Math.abs(modes.sourceFirstMs - 130) < 5 &&
      Math.abs(modes.sourceSecondMs + 220) < 5,
    JSON.stringify(modes),
  );
  check(
    'one cluster means timing has nothing to say',
    estimateLagModes([130, 132, 128, 131, 129, 133]) === null,
  );
  check('and too few measurements mean the same', estimateLagModes([130, -220]) === null);
}

{
  // The sign convention, which inverts every attribution if it is wrong.
  const impulse = (at: number): number[] =>
    Array.from({ length: 400 }, (_, index) => (index >= at && index < at + 20 ? 1 : 0));
  const result = crossCorrelate(impulse(100), impulse(120), 500, 10);
  check(
    'a positive lag means the SECOND track is the delayed one',
    result !== null && result.lagMs === 200,
    JSON.stringify(result),
  );
  const reverse = crossCorrelate(impulse(120), impulse(100), 500, 10);
  check('and it reverses with the arguments', reverse !== null && reverse.lagMs === -200);
}

// --- regression: the real opening of session p8dm79qmw4x7my7m6s37 ----------------------

{
  const fixture = JSON.parse(
    readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'p8dm79qmw4x7my7m6s37-opening.json'),
      'utf8',
    ),
  ) as {
    speaker: string;
    tracks: Record<string, { text: string; startMs: number; endMs: number }[]>;
  };

  const speakers: SpeakerTranscript[] = Object.entries(fixture.tracks).map(([slug, entries]) => ({
    participantUid: `uid-${slug}`,
    slug,
    displayName: slug,
    language: 'en',
    words: entries,
  }));

  check(
    'fixture: all three tracks really did transcribe the same opening',
    speakers.length === 3 && speakers.every((entry) => entry.words.length > 20),
    speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );

  // Whisper's own word times do not identify the speaker on this session:
  // oluwanifemi's first word starts at 130 ms, gideon's at 190, okongooooo's
  // at 330. Anything that trusted "earliest transcript wins" would hand this
  // opening to the wrong person, which is why timing is measured from the
  // audio and not from the transcript.
  const firstWordTimes = speakers
    .map((entry) => ({ slug: entry.slug, at: entry.words[0]?.startMs ?? 0 }))
    .sort((left, right) => left.at - right.at);
  check(
    'fixture: the earliest TRANSCRIPT is not the real speaker, so it must not be the signal',
    firstWordTimes[0]?.slug !== fixture.speaker,
    firstWordTimes.map((entry) => `${entry.slug}@${entry.at}`).join(' '),
  );

  // With the microphone that picked up the call declared, the opening stays
  // with the person who spoke it. This is the regression: it was being taken
  // off gideon-akinlotan and given to the others.
  const declared = resolveBleed(
    speakers,
    noEvidence({
      rawLevelDb: () => null,
      bleedSources: new Set(['okongooooo', 'oluwanifemi']),
    }),
  );
  const keptBy = (slug: string): number =>
    declared.speakers.find((entry) => entry.slug === slug)?.words.length ?? 0;
  check(
    'regression: the opening stays attributed to gideon-akinlotan',
    keptBy('gideon-akinlotan') > 20,
    declared.speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );
  // They keep a handful of words each: the two overhearing tracks also match
  // each other, and with both declared there is nothing to choose between
  // them, so one of the two keeps those rather than the phrase being deleted
  // outright. What matters is that the bulk of the opening left them and none
  // of it left the person who spoke it.
  check(
    'regression: and the bulk of it is taken off the microphones that only overheard it',
    keptBy('okongooooo') < 10 && keptBy('oluwanifemi') < 10,
    declared.speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );

  // With nothing declared and nothing measurable there is no evidence left to
  // reason from, so the fallback is the earliest timestamp. It still never
  // deletes the phrase from the session — exactly one track keeps it.
  const blind = resolveBleed(speakers, noEvidence());
  const blindKept = blind.speakers.map((entry) => entry.words.length);
  check(
    'regression: with no evidence the opening survives on one track rather than none',
    Math.max(...blindKept) > 20,
    blind.speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );
  // And this states the limit of the fallback rather than hiding it: Whisper
  // timestamped oluwanifemi's copy 60ms before gideon's, so with no timing
  // modes, no level and no declaration the earliest rule credits the wrong
  // person. Measured on this very session. It is why --bleed-source exists and
  // why the lag modes are tried first; a test that asserted otherwise would be
  // asserting that the fallback is cleverer than it is.
  check(
    'regression: and with no evidence at all it goes to the earliest timestamp, wrong or not',
    blind.speakers.find((entry) => entry.words.length > 20)?.slug === 'oluwanifemi',
    blind.speakers.map((entry) => `${entry.slug}:${entry.words.length}`).join(' '),
  );
}

// --- hallucination loops ---------------------------------------------------------

{
  const looped = dropRepeatLoops(
    words(
      Array.from({ length: 12 }, (_, i): [string, number, number] => [
        'Thanks.',
        1000 + i * 400,
        1000 + i * 400 + 300,
      ]),
    ),
  );
  check('a twelve-fold repeat is dropped whole', looped.words.length === 0 && looped.dropped === 12);
  check(
    'three in a row is emphasis and is kept',
    dropRepeatLoops(words([['no', 0, 200], ['no', 200, 400], ['no', 400, 600]])).words.length === 3,
  );
}

// --- subtitle files -----------------------------------------------------------------

check('srt time is hh:mm:ss,mmm', formatSrtTime(3_661_234) === '01:01:01,234');
check('vtt time is hh:mm:ss.mmm', formatVttTime(3_661_234) === '01:01:01.234');
check('a time under a second still has its hours', formatSrtTime(5) === '00:00:00,005');
check('negative times are clamped rather than printed', formatSrtTime(-20) === '00:00:00,000');

{
  const cues: CaptionCue[] = [
    { startMs: 1000, endMs: 2500, slug: 'ana', speaker: 'Ana', participantUid: 'u1', lines: ['Hello there'], words: [] },
    { startMs: 4000, endMs: 5000, slug: 'bo', speaker: 'Bo', participantUid: 'u2', lines: ['Hi', 'back'], words: [] },
  ];
  const srt = toSrt(cues);
  check('srt numbers its cues from one', srt.startsWith('1\n00:00:01,000 --> 00:00:02,500\n'));
  check('srt keeps both lines of a two-line cue', srt.includes('Hi\nback'));
  check('vtt starts with its header', toVtt(cues).startsWith('WEBVTT\n\n'));
  check('vtt does not number cues', !toVtt(cues).includes('\n1\n'));
  check('names are left out unless asked for', !srt.includes('Ana:'));
  check('and prefixed only to the first line when they are', toSrt(cues, { speakerNames: true }).includes('Bo: Hi\nback'));
  check('an empty session produces an empty srt', toSrt([]) === '');
  check('and a vtt that is still a valid vtt', toVtt([]) === 'WEBVTT\n\n');
}

// --- geometry: captions must not sit on the name labels ---------------------------

{
  const metrics = captionMetrics(DEFAULT_GEOMETRY, 'medium');
  const bare = captionBand(DEFAULT_GEOMETRY, metrics, 2, {});
  check('with no labels the band sits near the bottom of the frame', bare.y + bare.height === DEFAULT_GEOMETRY.height - metrics.bottomInset);
  check('the band spans the full width, as the concat stream requires', bare.width === DEFAULT_GEOMETRY.width && bare.x === 0);

  // A label pill at the bottom of a full-height tile, as labelPlacement puts it.
  const labels = [{ x: 20, y: 1000, width: 240, height: 60 }];
  const lifted = captionBand(DEFAULT_GEOMETRY, metrics, 2, { labelBoxes: labels });
  check(
    'a name label pushes the captions above it',
    lifted.y + lifted.height <= 1000,
    `band bottom ${lifted.y + lifted.height}, label top 1000`,
  );
  check('and the band is never taller or shorter for having moved', lifted.height === bare.height);
  check(
    'the lowest label is the one that matters',
    captionBand(DEFAULT_GEOMETRY, metrics, 2, {
      labelBoxes: [
        { x: 0, y: 1000, width: 10, height: 10 },
        { x: 0, y: 500, width: 10, height: 10 },
      ],
    }).y + lifted.height <= 500,
  );
  check(
    'a band that cannot fit is clamped into the frame rather than placed off it',
    (() => {
      const tiny = captionBand({ width: 320, height: 180 }, captionMetrics({ width: 320, height: 180 }, 'large'), 2, {
        labelBoxes: [{ x: 0, y: 0, width: 10, height: 10 }],
      });
      return tiny.y >= 0 && tiny.y + tiny.height <= 180;
    })(),
  );
}

// --- geometry: captions must not sit on a FACE ------------------------------------

{
  // The session that reported this: three people, `fit`, a backdrop. Three
  // 16:9 tiles in a row across a 16:9 frame letterbox to 640x360 each, so the
  // pictures stop two thirds of the way down and the bottom third of the frame
  // is backdrop with nothing in it.
  const three = [
    { width: 1280, height: 720 },
    { width: 1280, height: 720 },
    { width: 1280, height: 720 },
  ];
  const metrics = captionMetrics(DEFAULT_GEOMETRY, 'medium');
  const fitted = tileRects(three, DEFAULT_GEOMETRY, 24, 'fit');
  const filled = tileRects(three, DEFAULT_GEOMETRY, 24, 'fill');
  const labelsFor = (rects: readonly { x: number; y: number; width: number; height: number }[]) =>
    rects.map((rect) => ({ x: rect.x + 20, y: rect.y + rect.height - 80, width: 240, height: 60 }));

  const auto = captionBand(DEFAULT_GEOMETRY, metrics, 2, {
    position: 'auto',
    tileBoxes: fitted,
    labelBoxes: labelsFor(fitted),
  });
  check(
    'fit + three tiles in a row: the band is clear of every tile',
    !bandIntersects(auto, fitted),
    `band ${auto.y}..${auto.y + auto.height}, tiles end at ${Math.max(...fitted.map((r) => r.y + r.height))}`,
  );
  check('and it is placed in the free backdrop below them', auto.placement === 'below the tiles');
  check(
    'with a margin, not pressed against the picture',
    auto.y >= Math.max(...fitted.map((rect) => rect.y + rect.height)) + metrics.safeMargin,
  );
  check(
    'and inside the frame, not pressed against the bottom edge either',
    auto.y + auto.height <= DEFAULT_GEOMETRY.height - metrics.safeMargin,
  );
  check(
    'this is the bug: the old rule put it over the faces',
    (() => {
      const old = captionBand(DEFAULT_GEOMETRY, metrics, 2, {
        position: 'bottom',
        labelBoxes: labelsFor(fitted),
      });
      return bandIntersects(old, fitted) && !bandIntersects(auto, fitted);
    })(),
  );

  const fill = captionBand(DEFAULT_GEOMETRY, metrics, 2, {
    position: 'auto',
    tileBoxes: filled,
    labelBoxes: labelsFor(filled),
  });
  check(
    'fill leaves no free space, so auto falls back to the bottom',
    fill.placement === 'bottom',
  );
  check(
    'and it still sits above the name labels there',
    fill.y + fill.height <= Math.min(...labelsFor(filled).map((box) => box.y)),
  );
  check(
    'the frame margin is inside the 6-8% a broadcast safe area allows',
    (() => {
      const share = metrics.bottomInset / DEFAULT_GEOMETRY.height;
      return share >= 0.06 && share <= 0.08;
    })(),
    `${((metrics.bottomInset / DEFAULT_GEOMETRY.height) * 100).toFixed(1)}%`,
  );

  // The two overrides do what they say whatever the layout is.
  const forcedBottom = captionBand(DEFAULT_GEOMETRY, metrics, 2, {
    position: 'bottom',
    tileBoxes: fitted,
  });
  check(
    'bottom is bottom even when there is free space below the tiles',
    forcedBottom.placement === 'bottom' &&
      forcedBottom.y + forcedBottom.height === DEFAULT_GEOMETRY.height - metrics.bottomInset,
    `band bottom ${forcedBottom.y + forcedBottom.height}`,
  );
  const top = captionBand(DEFAULT_GEOMETRY, metrics, 2, { position: 'top', tileBoxes: fitted });
  check('top uses the free backdrop above the tiles', top.placement === 'above the tiles');
  check('and is clear of every tile as well', !bandIntersects(top, fitted));
  check(
    'top over a full-bleed layout sits at the frame margin and says so',
    (() => {
      const over = captionBand(DEFAULT_GEOMETRY, metrics, 2, { position: 'top', tileBoxes: filled });
      return over.placement === 'top' && over.y === metrics.bottomInset;
    })(),
  );
  check(
    'knowing nothing about the layout, auto is the old bottom placement',
    captionBand(DEFAULT_GEOMETRY, metrics, 2, {}).placement === 'bottom',
  );

  // Two people, fit: 960x540 tiles centred, so there is free space above AND
  // below. Auto takes the one below, which is where a viewer looks for them.
  const two = tileRects(
    [{ width: 1280, height: 720 }, { width: 1280, height: 720 }],
    DEFAULT_GEOMETRY,
    24,
    'fit',
  );
  const pair = captionBand(DEFAULT_GEOMETRY, metrics, 2, { position: 'auto', tileBoxes: two });
  check('two tiles under fit: below the tiles, not above them', pair.placement === 'below the tiles');
  check('and clear of them', !bandIntersects(pair, two));
}

{
  const small = captionMetrics(DEFAULT_GEOMETRY, 'small');
  const medium = captionMetrics(DEFAULT_GEOMETRY, 'medium');
  const large = captionMetrics(DEFAULT_GEOMETRY, 'large');
  check('S is smaller than M is smaller than L', small.fontSize < medium.fontSize && medium.fontSize < large.fontSize);
  check('every size is even, so overlays land on whole chroma samples', [small, medium, large].every((m) => m.fontSize % 2 === 0 && m.lineHeight % 2 === 0));
  // Twice the frame is twice the type, to within the rounding to even that
  // keeps an overlay off half a chroma sample: 45 px rounds up to 46 at 1080p
  // while 2160p lands on 90 exactly, so the two cannot be in exact proportion.
  const at4k = captionMetrics({ width: 3840, height: 2160 }, 'medium').fontSize;
  check(
    'sizes are fractions of the frame, not constants',
    Math.abs(at4k - medium.fontSize * 2) <= 2 && at4k > medium.fontSize,
    `${at4k} vs ${medium.fontSize * 2}`,
  );
  check(
    'and a 720p frame gets smaller type than 1080p',
    captionMetrics({ width: 1280, height: 720 }, 'medium').fontSize < medium.fontSize,
  );
}

// --- speech level ------------------------------------------------------------------

{
  const tracker = new SpeechLevelTracker(1000, 100); // 100 samples per frame
  // Ten frames: five at half amplitude, five near silence.
  for (let frame = 0; frame < 10; frame += 1) {
    const amplitude = frame < 5 ? 0.5 : 0.001;
    for (let sample = 0; sample < 100; sample += 1) {
      tracker.add(sample % 2 === 0 ? amplitude : -amplitude);
    }
  }
  const envelope = tracker.finish();
  check('one frame per frameMs of audio', envelope.framesDb.length === 10);
  check(
    'a half-amplitude frame measures about -6 dBFS',
    Math.abs((envelope.framesDb[0] ?? -99) + 6.02) < 0.1,
    String(envelope.framesDb[0]),
  );
  check(
    'the speech level ignores the silence',
    Math.abs(envelope.medianSpeechDb + 6.02) < 0.2,
    String(envelope.medianSpeechDb),
  );
  check(
    'a window over speech reads about zero relative to that speech',
    Math.abs(relativeLevelDb(envelope, 0, 500) ?? -99) < 0.2,
    String(relativeLevelDb(envelope, 0, 500)),
  );
  check(
    'a window over the quiet part reads far below it',
    (relativeLevelDb(envelope, 500, 1000) ?? 0) < -40,
    String(relativeLevelDb(envelope, 500, 1000)),
  );
}

check(
  'levels are averaged as power, so one silent frame cannot condemn a word',
  (() => {
    // Half the window is speech, half is digital silence. Averaging decibels
    // would give about -60; averaging power gives about -9.
    const envelope = buildEnvelope([-6.02, -120], 100);
    const level = windowLevelDb(envelope, 0, 200);
    return level !== null && level > -12 && level < -8;
  })(),
  String(windowLevelDb(buildEnvelope([-6.02, -120], 100), 0, 200)),
);

check(
  'a track with no envelope reads as unknown, never as quiet',
  makeEnergyLookup(new Map())('ana', 0, 100) === null,
);

// --- reading whisper output ------------------------------------------------------------

check('whisper clock parses to ms', parseWhisperClock('00:00:01,230') === 1230);
check('and with a full stop too', parseWhisperClock('01:02:03.004') === 3_723_004);
check('nonsense parses to null', parseWhisperClock('soon') === null);

{
  const parsed = parseWhisperJson(
    JSON.stringify({
      result: { language: 'en' },
      transcription: [
        { offsets: { from: 1000, to: 1400 }, text: ' Hello' },
        { offsets: { from: 1400, to: 1900 }, text: ' everyone' },
        { offsets: { from: 1900, to: 2000 }, text: '[BLANK_AUDIO]' },
        { offsets: { from: 2000, to: 2100 }, text: '   ' },
      ],
    }),
  );
  check('one word per segment, trimmed', parsed.words.length === 2, JSON.stringify(parsed.words));
  check('with their times in milliseconds', parsed.words[0]?.startMs === 1000 && parsed.words[0]?.endMs === 1400);
  check('the detected language is carried out', parsed.language === 'en');
  check('bracketed non-speech markers are not words', !parsed.words.some((w) => w.text.includes('BLANK')));
  check(
    'an empty transcription is not an error',
    parseWhisperJson(JSON.stringify({ result: { language: 'en' }, transcription: [] })).words.length === 0,
  );
  check(
    'but segments with no readable timestamps are',
    (() => {
      try {
        parseWhisperJson(JSON.stringify({ transcription: [{ text: 'hello' }] }));
        return false;
      } catch {
        return true;
      }
    })(),
  );
}

console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
if (failed > 0) process.exit(1);
