#!/usr/bin/env tsx
/**
 * Offline assertions for session deletion.
 *
 * Everything here is about the two ways a cleanup can be wrong, neither of
 * which a type checker has an opinion about:
 *
 *   1. it deletes something it was told to keep
 *   2. it deletes something that was never part of the session — a backdrop,
 *      another session's recordings, the whole `sessions/` prefix
 *
 * Both are unrecoverable. The recordings are the originals and the backdrops
 * are the host's own uploads, so there is no re-run that puts them back. These
 * run with no network and no credentials, against the pure layer that every
 * delete path goes through.
 *
 * Usage:  npm run test:cleanup
 */
import {
  DEFAULT_CLEANUP_ARGS,
  isLiveState,
  isSessionObjectKey,
  parseCleanupArgs,
  partitionKeys,
  RECORDINGS_PREFIX,
  selectSessions,
  sessionIdFromKey,
  sessionObjectPrefix,
  totalsOf,
  type SessionDeletionPlan,
} from '../src/lib/sessions/cleanup';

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

function throws(label: string, body: () => unknown): void {
  try {
    body();
    check(label, false, 'it returned instead of throwing');
  } catch {
    check(label, true);
  }
}

const SESSION = 'whj9cd5qsa7esdfyz4gs';
const OTHER = 'pmn5kzs8shzmshctk966';
const HOST = 'host-uid-1';

function plan(overrides: Partial<SessionDeletionPlan> = {}): SessionDeletionPlan {
  return {
    sessionId: SESSION,
    hostUid: HOST,
    roomId: 'room',
    state: 'done',
    createdAtServer: 0,
    startedAtServer: null,
    participants: 2,
    objects: [],
    bytes: 0,
    trackDocs: 0,
    incompleteUploads: [],
    foreignKeys: [],
    renderDir: null,
    renderBytes: 0,
    renderFiles: 0,
    clearsRoomActiveSession: false,
    live: false,
    ...overrides,
  };
}

// --- prefixes ----------------------------------------------------------

check(
  'a session prefix is sessions/<id>/',
  sessionObjectPrefix(SESSION) === `sessions/${SESSION}/`,
);
throws('an empty session id has no prefix', () => sessionObjectPrefix(''));
throws('nor does a path-shaped one', () => sessionObjectPrefix('../backdrops'));
throws('nor one with a slash in it', () => sessionObjectPrefix(`${SESSION}/x`));

// --- what belongs to a session -----------------------------------------

check(
  'a recording under the session belongs to it',
  isSessionObjectKey(`sessions/${SESSION}/gideon-abc123.webm`, SESSION),
);
check(
  'a backdrop never belongs to a session',
  !isSessionObjectKey(`backdrops/${HOST}/dusk.jpg`, SESSION),
);
check(
  'another session s recording never belongs to this one',
  !isSessionObjectKey(`sessions/${OTHER}/gideon-abc123.webm`, SESSION),
);
check(
  'a session id that merely starts with this one is not this one',
  !isSessionObjectKey(`sessions/${SESSION}extra/track.webm`, SESSION),
);
check(
  'the prefix itself is not an object',
  !isSessionObjectKey(`sessions/${SESSION}/`, SESSION),
);
check('nor is the recordings root', !isSessionObjectKey(RECORDINGS_PREFIX, SESSION));
check(
  'a nested key under the session still belongs to it',
  isSessionObjectKey(`sessions/${SESSION}/parts/0001.bin`, SESSION),
);

// The guard every delete batch passes through, given a deliberately poisoned
// list: only the session's own two keys survive it.
const mixed = [
  `sessions/${SESSION}/a-1.webm`,
  `backdrops/${HOST}/dusk.jpg`,
  `sessions/${OTHER}/b-2.webm`,
  `sessions/${SESSION}/c-3.webm`,
  'backdrops/',
  '',
];
const split = partitionKeys(mixed, SESSION);
check(
  'partitionKeys keeps only the session s own objects',
  split.own.length === 2 &&
    split.own.every((key) => key.startsWith(`sessions/${SESSION}/`)) &&
    split.foreign.length === 4,
  `own=${split.own.join(',')} foreign=${split.foreign.join(',')}`,
);
check(
  'and never lets a backdrop through',
  !split.own.some((key) => key.startsWith('backdrops/')),
);

// --- reading a session id back out of a key ----------------------------

check(
  'a key names its session',
  sessionIdFromKey(`sessions/${SESSION}/a-1.webm`) === SESSION,
);
check('a backdrop key names no session', sessionIdFromKey(`backdrops/${HOST}/a.jpg`) === null);
check('nor does a short, invalid id', sessionIdFromKey('sessions/x/a.webm') === null);
check('a bare prefix with a valid id still names it', sessionIdFromKey(`sessions/${SESSION}`) === SESSION);

// --- argument parsing ---------------------------------------------------

const args = parseCleanupArgs(['--keep', SESSION, '--dry-run']);
check(
  '--keep and --dry-run parse',
  args.keep.length === 1 && args.keep[0] === SESSION && args.dryRun && !args.assumeYes,
);
check(
  '--keep is repeatable',
  parseCleanupArgs(['--keep', SESSION, '--keep', OTHER]).keep.length === 2,
);
check(
  'nothing is on by default',
  !DEFAULT_CLEANUP_ARGS.dryRun &&
    !DEFAULT_CLEANUP_ARGS.assumeYes &&
    !DEFAULT_CLEANUP_ARGS.force &&
    !DEFAULT_CLEANUP_ARGS.orphans &&
    DEFAULT_CLEANUP_ARGS.keep.length === 0,
);
throws('an unknown flag stops the run', () => parseCleanupArgs(['--kep', SESSION]));
throws('--keep with no value stops the run', () => parseCleanupArgs(['--keep']));
throws('--keep followed by another flag stops the run', () =>
  parseCleanupArgs(['--keep', '--dry-run']),
);
throws('a session id that is not one stops the run', () =>
  parseCleanupArgs(['--keep', 'not an id']),
);
throws('--dry-run and --yes contradict each other', () =>
  parseCleanupArgs(['--keep', SESSION, '--dry-run', '--yes']),
);
throws('keeping and naming the same session contradicts itself', () =>
  parseCleanupArgs(['--keep', SESSION, '--session', SESSION]),
);
check(
  '--host takes an email',
  parseCleanupArgs(['--keep', SESSION, '--host', 'someone@example.com']).host ===
    'someone@example.com',
);

// --- choosing which sessions go -----------------------------------------

const inventory = [
  { id: SESSION, hostUid: HOST },
  { id: OTHER, hostUid: HOST },
  { id: 'y6axcda8rmvqr6hq7acx', hostUid: HOST },
  { id: 'zzz9cd5qsa7esdfyz4gs', hostUid: 'someone-else' },
];

const chosen = selectSessions(inventory, parseCleanupArgs(['--keep', SESSION]), HOST);
check(
  'everything but the kept session goes',
  chosen.doomed.length === 2 &&
    !chosen.doomed.includes(SESSION) &&
    chosen.kept.includes(SESSION),
  `doomed=${chosen.doomed.join(',')}`,
);
check(
  'another host s session is never touched',
  chosen.otherHost.length === 1 &&
    chosen.otherHost[0] === 'zzz9cd5qsa7esdfyz4gs' &&
    !chosen.doomed.includes('zzz9cd5qsa7esdfyz4gs'),
);

const narrowed = selectSessions(
  inventory,
  parseCleanupArgs(['--keep', SESSION, '--session', OTHER]),
  HOST,
);
check(
  '--session narrows the run to one session',
  narrowed.doomed.length === 1 && narrowed.doomed[0] === OTHER,
  `doomed=${narrowed.doomed.join(',')}`,
);

check(
  'keeping every session deletes nothing',
  selectSessions(
    inventory,
    parseCleanupArgs([
      '--keep',
      SESSION,
      '--keep',
      OTHER,
      '--keep',
      'y6axcda8rmvqr6hq7acx',
    ]),
    HOST,
  ).doomed.length === 0,
);

// A host uid that matches nothing must delete nothing, rather than falling
// back to "all sessions" — the failure mode of a mistyped --host.
check(
  'an unknown host deletes nothing',
  selectSessions(inventory, parseCleanupArgs(['--keep', SESSION]), 'nobody').doomed.length === 0,
);

// --- live sessions -------------------------------------------------------

check('a recording session is live', isLiveState('recording'));
check('so is one counting down', isLiveState('countdown'));
check('a finished one is not', !isLiveState('done'));
check('nor is an idle one', !isLiveState('idle'));

// --- totals --------------------------------------------------------------

const totals = totalsOf([
  plan({
    objects: [
      { key: `sessions/${SESSION}/a.webm`, bytes: 1000 },
      { key: `sessions/${SESSION}/b.webm`, bytes: 2000 },
    ],
    bytes: 3000,
    trackDocs: 2,
    renderBytes: 500,
    renderFiles: 3,
    incompleteUploads: [{ key: `sessions/${SESSION}/c.webm`, uploadId: 'u', startedAt: null }],
  }),
  plan({ sessionId: OTHER, objects: [{ key: `sessions/${OTHER}/a.webm`, bytes: 7 }], bytes: 7 }),
]);
check(
  'totals add up across sessions',
  totals.sessions === 2 &&
    totals.objects === 3 &&
    totals.bytes === 3007 &&
    totals.trackDocs === 2 &&
    totals.incompleteUploads === 1 &&
    totals.renderBytes === 500 &&
    totals.renderFiles === 3,
  JSON.stringify(totals),
);
check('nothing to delete totals zero', totalsOf([]).sessions === 0 && totalsOf([]).bytes === 0);

console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
if (failed > 0) process.exit(1);
