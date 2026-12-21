#!/usr/bin/env tsx
/**
 * Client Firestore queries must satisfy the `list` rules they run under.
 *
 * A security rule like
 *
 *     allow list: if resource.data.hostUid == request.auth.uid;
 *
 * is not a filter. Firestore refuses a list query that does not *guarantee*
 * the condition rather than running it and dropping what you may not see,
 * because filtering afterwards would leak which documents exist. So a bare
 * `getDocs(collection(db, 'sessions/<id>/tracks'))` is denied outright — for
 * the host, and even when the collection is empty.
 *
 * That is not hypothetical. It took the whole sessions page down with
 * "Missing or insufficient permissions" the moment the strict rules were
 * deployed: both the sessions list and the settings page read a session's
 * tracks as a bare collection, which had never matched the rule. Nothing in
 * the type system, the lint or the build had an opinion about it, and the
 * offline tests could not: rules only exist on the server.
 *
 * So this checks the one thing that is checkable without a network — that the
 * source does not spell out a query whose rule it cannot satisfy. It is a
 * source scan, which is unusual here, and it is the test that would have
 * caught the bug.
 *
 * Usage:  npm run test:queries
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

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

/** Client-side code: anything that runs under the security rules. */
const CLIENT_ROOTS = ['src/app', 'src/components', 'src/hooks'];

/** Server code bypasses the rules entirely, so it is not scanned. */
function isServerFile(file: string): boolean {
  return file.includes(`${path.sep}api${path.sep}`) || file.endsWith('-admin.ts');
}

async function sourceFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.tsx?$/.test(entry.name) && !isServerFile(full)) found.push(full);
    }
  };
  await walk(root);
  return found;
}

/**
 * Collections whose `list` rule tests a field of the document, and the filter
 * a query must therefore carry. Keep this in step with firestore.rules.
 */
const LIST_RULES: readonly {
  readonly collection: string;
  /** How the path is written in the source. */
  readonly pathCall: string;
  readonly requiredFilter: RegExp;
  readonly helper?: string;
}[] = [
  {
    collection: 'sessions/<id>/tracks',
    pathCall: 'paths.tracks(',
    requiredFilter: /where\(\s*'hostUid'/,
    helper: 'sessionTracksQuery',
  },
  {
    collection: 'sessions',
    pathCall: 'paths.sessions',
    requiredFilter: /where\(\s*'hostUid'/,
  },
  {
    collection: 'rooms',
    pathCall: 'paths.rooms',
    requiredFilter: /where\(\s*'hostUid'/,
  },
  {
    collection: 'backdrops',
    pathCall: 'paths.backdrops',
    requiredFilter: /where\(\s*'hostUid'/,
  },
];

/**
 * The text of the call the path appears in.
 *
 * Only a `collection(...)` reaches a list rule; `doc(db, paths.sessions, id)`
 * is a `get` and is governed by a different rule entirely, so it is left
 * alone. The window is the statement the path sits in, which is where any
 * `where` clause would have to be.
 */
function listCallsIn(source: string, pathCall: string): string[] {
  const calls: string[] = [];
  let from = 0;
  for (;;) {
    const at = source.indexOf(pathCall, from);
    if (at < 0) break;
    from = at + pathCall.length;

    // Back up to the start of the statement, forward to its end.
    const start = Math.max(
      source.lastIndexOf(';', at),
      source.lastIndexOf('\n\n', at),
    );
    const end = source.indexOf(';', at);
    const statement = source.slice(start < 0 ? 0 : start, end < 0 ? source.length : end);

    // `collection(db, paths.x)` is a list; `doc(db, paths.x, id)` is a get.
    if (/collection\(/.test(statement)) calls.push(statement);
  }
  return calls;
}

async function main(): Promise<void> {
  const files: string[] = [];
  for (const root of CLIENT_ROOTS) files.push(...(await sourceFiles(root)));
  check('found client source to scan', files.length > 0, `${files.length} file(s)`);

  // The helper exists and carries the filter itself.
  const schema = await readFile('src/lib/firebase/schema.ts', 'utf8');
  check(
    'schema: sessionTracksQuery carries the hostUid filter the rule requires',
    /export function sessionTracksQuery[\s\S]{0,400}?where\('hostUid', '==', hostUid\)/.test(schema),
  );

  for (const file of files) {
    const source = await readFile(file, 'utf8');
    for (const rule of LIST_RULES) {
      for (const statement of listCallsIn(source, rule.pathCall)) {
        const satisfied =
          rule.requiredFilter.test(statement) ||
          (rule.helper !== undefined && statement.includes(rule.helper));
        check(
          `${path.relative('.', file)}: listing ${rule.collection} is constrained to the ` +
            'caller, as its rule requires',
          satisfied,
          satisfied ? '' : statement.trim().replace(/\s+/g, ' ').slice(0, 120),
        );
      }
    }
  }

  // The scan is only worth anything if it can actually fail.
  const bare = "const snapshot = await getDocs(collection(db, paths.tracks(session.id)))";
  check(
    'the scan rejects the exact query that broke the sessions page',
    listCallsIn(bare, 'paths.tracks(').length === 1 &&
      !/where\(\s*'hostUid'/.test(listCallsIn(bare, 'paths.tracks(')[0] ?? ''),
  );
  const viaDoc = "const ref = doc(db, paths.sessions, sessionId)";
  check(
    'and ignores a single-document get, which is a different rule',
    listCallsIn(viaDoc, 'paths.sessions').length === 0,
  );

  console.log(`\n${failed === 0 ? GREEN : RED}${passed} passed, ${failed} failed${RESET}`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
