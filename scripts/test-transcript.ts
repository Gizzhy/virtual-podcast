/**
 * The editable transcript: how a correction is addressed, read and applied.
 *
 * Offline and pure, like every other suite here. The question these answer is
 * the one that decides whether captions part 2 is safe: when the host corrects
 * a cue and then renders again, does the correction land on the cue they meant,
 * and what happens when it cannot.
 */
import { buildCues, CAPTION_LIMITS, type SpeakerTranscript } from '../src/lib/render/captions';
import {
  applyTranscriptEdits,
  cueKey,
  cueRecordsOf,
  MAX_CUE_TEXT,
  MAX_TRANSCRIPT_BYTES,
  parseTranscriptEdits,
  transcriptBytes,
  type TranscriptEdits,
} from '../src/lib/render/transcript';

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

function speaker(
  slug: string,
  spec: readonly (readonly [string, number, number])[],
): SpeakerTranscript {
  return {
    participantUid: `uid-${slug}`,
    slug,
    displayName: slug.toUpperCase(),
    language: 'en',
    words: spec.map(([text, startMs, endMs]) => ({ text, startMs, endMs })),
  };
}

function editsOf(record: Record<string, { text?: string; removed?: boolean }>): TranscriptEdits {
  return parseTranscriptEdits(record).edits;
}

// --- how a cue is addressed ------------------------------------------------------

check('a cue is addressed by whose track and when, not by its index', cueKey('ana', 1500) === 'ana@1500');
check('and the time is rounded, so a float cannot miss its own cue', cueKey('ana', 1500.4) === 'ana@1500');

{
  const cues = buildCues(speaker('ana', [['Hello', 0, 400], ['Akinwumi.', 400, 1200]]));
  const records = cueRecordsOf(cues);
  const first = records[0];
  check(
    'a published record carries the key, the speaker and the words',
    first !== undefined &&
      first.key === cueKey('ana', 0) &&
      first.speaker === 'ANA' &&
      first.text === 'Hello Akinwumi.',
    JSON.stringify(records),
  );
}

// --- reading what was stored ------------------------------------------------------

{
  const { edits, problems } = parseTranscriptEdits({ 'ana@0': { text: 'Hello Akinlotan.' } });
  check('a stored correction reads back', edits.byKey.get('ana@0')?.text === 'Hello Akinlotan.');
  check('and reading it is quiet when there is nothing wrong', problems.length === 0);
}

{
  const { edits, problems } = parseTranscriptEdits({
    'ana@0': { text: 'Fine.' },
    'ana@1': 'not an object',
    'ana@2': { text: 42 },
  });
  check(
    'one unreadable entry does not cost the readable ones',
    edits.byKey.get('ana@0')?.text === 'Fine.' && edits.byKey.has('ana@2'),
    JSON.stringify([...edits.byKey]),
  );
  check('and every one of them is reported in a sentence', problems.length === 2, problems.join(' | '));
}

{
  const { edits, problems } = parseTranscriptEdits({ 'ana@0': { text: '   ' } });
  check(
    'emptying a cue is read as taking it off screen, not as a blank caption',
    edits.byKey.get('ana@0')?.removed === true,
    JSON.stringify([...edits.byKey]),
  );
  check('and that reading is reported rather than done silently', problems.length === 1);
}

{
  const long = 'x'.repeat(MAX_CUE_TEXT + 40);
  const { edits, problems } = parseTranscriptEdits({ 'ana@0': { text: long } });
  check(
    'an over-long correction is cut to what the band holds',
    edits.byKey.get('ana@0')?.text?.length === MAX_CUE_TEXT,
  );
  check('and says so', problems.length === 1, problems.join(' | '));
}

check(
  'nothing stored is not an error',
  parseTranscriptEdits(null).edits.byKey.size === 0 &&
    parseTranscriptEdits(undefined).problems.length === 0,
);
check(
  'but a stored value of the wrong shape is reported',
  parseTranscriptEdits(['nope']).problems.length === 1,
);

// --- applying them ---------------------------------------------------------------

{
  const cues = buildCues(speaker('ana', [['Hello', 0, 400], ['Akinwumi.', 400, 1200]]));
  const applied = applyTranscriptEdits(cues, editsOf({ 'ana@0': { text: 'Hello Akinlotan.' } }));
  check(
    'a correction replaces the words',
    applied.cues[0]?.lines.join(' ') === 'Hello Akinlotan.',
    JSON.stringify(applied.cues[0]),
  );
  check('and is counted', applied.corrected === 1 && applied.removed === 0);
  check(
    'and never moves the cue: the words were said when they were said',
    applied.cues[0]?.startMs === cues[0]?.startMs && applied.cues[0]?.endMs === cues[0]?.endMs,
  );
  check(
    'and the words it was built from survive for the next edit',
    (applied.cues[0]?.words.length ?? 0) === 2,
  );
}

{
  const cues = buildCues(speaker('ana', [['Um.', 0, 400]]));
  const applied = applyTranscriptEdits(cues, editsOf({ 'ana@0': { removed: true } }));
  check('a removed cue is gone from the burn-in', applied.cues.length === 0 && applied.removed === 1);
}

{
  const cues = buildCues(speaker('ana', [['Hello', 0, 400]]));
  const applied = applyTranscriptEdits(cues, editsOf({ 'ana@999999': { text: 'Nope.' } }));
  check(
    'a correction that matches no cue is reported stale, never guessed at',
    applied.stale.length === 1 && applied.cues[0]?.lines.join(' ') === 'Hello',
    JSON.stringify(applied),
  );
}

{
  // Another speaker's corrections are that speaker's business: this pass must
  // not report them as stale just because they are not in these cues.
  const cues = buildCues(speaker('ana', [['Hello', 0, 400]]));
  const applied = applyTranscriptEdits(cues, editsOf({ 'bo@0': { text: 'Mine.' } }));
  check(
    "another speaker's correction is not stale here",
    applied.stale.length === 0,
    JSON.stringify(applied.stale),
  );
}

{
  const cues = buildCues(speaker('ana', [['Hello', 0, 400]]));
  const before = JSON.stringify(cues);
  const applied = applyTranscriptEdits(cues, editsOf({}));
  check(
    'no corrections changes nothing at all',
    JSON.stringify(applied.cues) === before && applied.corrected === 0,
  );
}

{
  // The band holds two lines. A correction that is longer than the words it
  // replaces must still be wrapped to that, or it would overflow the pill.
  const cues = buildCues(speaker('ana', [['Hi.', 0, 2000]]));
  const applied = applyTranscriptEdits(
    cues,
    editsOf({
      'ana@0': {
        text: 'Good morning and welcome along to the show today, it is lovely to have you here',
      },
    }),
  );
  const lines = applied.cues[0]?.lines ?? [];
  check(
    'a long correction is wrapped to the caption limits',
    lines.length <= CAPTION_LIMITS.maxLines &&
      lines.every((line) => line.length <= CAPTION_LIMITS.maxCharsPerLine),
    JSON.stringify(lines),
  );
}

{
  // One unbroken string cannot be split into two readable lines, and refusing
  // it would silently show the misheard version instead.
  const cues = buildCues(speaker('ana', [['Hi.', 0, 2000]]));
  const applied = applyTranscriptEdits(
    cues,
    editsOf({ 'ana@0': { text: 'a'.repeat(200) } }),
  );
  const lines = applied.cues[0]?.lines ?? [];
  check(
    'text that cannot be wrapped is cut to fit rather than refused',
    lines.length > 0 &&
      lines.length <= CAPTION_LIMITS.maxLines &&
      lines.every((line) => line.length <= CAPTION_LIMITS.maxCharsPerLine),
    JSON.stringify(lines),
  );
}

// --- the thing that makes a key worth having -------------------------------------

{
  // The point of keying by (slug, startMs): the SAME audio rebuilt gives the
  // same keys, so a correction saved after one render lands on the right cue at
  // the next. Rebuild from the same words and apply the same edit.
  const words: readonly (readonly [string, number, number])[] = [
    ['Welcome', 0, 500], ['to', 500, 700], ['the', 700, 900], ['show.', 900, 1600],
    ['With', 2400, 2700], ['Akinwumi.', 2700, 3400],
  ];
  const firstRender = buildCues(speaker('ana', words));
  const key = cueRecordsOf(firstRender).find((record) => record.text.includes('Akinwumi'))?.key;
  const edits = editsOf({ [key ?? '']: { text: 'With Gideon Akinlotan.' } });

  const secondRender = buildCues(speaker('ana', words));
  const applied = applyTranscriptEdits(secondRender, edits);
  check(
    'a correction saved after one render lands on the same cue at the next',
    applied.corrected === 1 &&
      applied.stale.length === 0 &&
      applied.cues.some((cue) => cue.lines.join(' ') === 'With Gideon Akinlotan.'),
    JSON.stringify(applied.cues.map((cue) => cue.lines.join(' '))),
  );
}

{
  // And when the audio IS re-transcribed — a different --enhance moves every
  // start time — the correction must be reported, not slid onto a neighbour.
  const original = buildCues(speaker('ana', [['With', 2400, 2700], ['Akinwumi.', 2700, 3400]]));
  const key = cueRecordsOf(original)[0]?.key ?? '';
  const edits = editsOf({ [key]: { text: 'With Gideon Akinlotan.' } });

  const retranscribed = buildCues(speaker('ana', [['With', 2460, 2760], ['Akinwumi.', 2760, 3460]]));
  const applied = applyTranscriptEdits(retranscribed, edits);
  check(
    'but a re-transcribe reports the correction stale instead of moving it',
    applied.corrected === 0 && applied.stale.length === 1,
    JSON.stringify(applied),
  );
  check(
    'and leaves the new transcript exactly as Whisper heard it',
    applied.cues[0]?.lines.join(' ') === 'With Akinwumi.',
  );
}

// --- what fits in a Firestore document --------------------------------------------

{
  const many = cueRecordsOf(
    buildCues(
      speaker(
        'ana',
        Array.from({ length: 400 }, (_, index) => ['word', index * 1000, index * 1000 + 800] as const),
      ),
    ),
  );
  check(
    'a long session still measures under what a document holds',
    transcriptBytes(many) < MAX_TRANSCRIPT_BYTES,
    `${transcriptBytes(many)} bytes for ${many.length} cue(s)`,
  );
  check('and measuring an empty transcript is not a special case', transcriptBytes([]) > 0);
}

console.log(
  failed === 0
    ? `\n${GREEN}${passed} passed, ${failed} failed${RESET}`
    : `\n${RED}${passed} passed, ${failed} failed${RESET}`,
);
process.exit(failed === 0 ? 0 : 1);
