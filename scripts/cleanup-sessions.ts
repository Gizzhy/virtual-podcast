#!/usr/bin/env tsx
/**
 * Delete sessions: recordings, documents and render output.
 *
 *   npm run cleanup:sessions -- --keep <sessionId> --dry-run
 *   npm run cleanup:sessions -- --keep <sessionId>
 *
 * The shape of the command is deliberately inverted. It does not take a list
 * of sessions to delete; it takes the ones to KEEP and deletes the rest, which
 * is what a cleanup actually is, and which means a mistyped id fails safe in
 * the only direction that matters: a typo in `--keep` is caught before
 * anything runs, because the id has to match a session you host.
 *
 * What it touches, per session:
 *   - every object under `sessions/<sessionId>/` in R2
 *   - any multipart upload under that prefix that was never finished
 *   - the `sessions/<sessionId>` document and its whole `tracks` subcollection
 *   - `renders/<sessionId>/` on this machine
 *
 * What it never touches: `backdrops/`, which is host-owned and reused across
 * sessions, and anything named by `--keep`. Both are enforced by prefix in
 * src/lib/sessions/cleanup.ts and re-checked immediately before each delete.
 *
 * Flags:
 *   --keep <sessionId>   keep this session. Repeatable. Required.
 *   --session <id>       only consider these sessions. Repeatable.
 *   --host <uid|email>   whose sessions to clean. Default: the host of --keep.
 *   --dry-run            list what would go, delete nothing.
 *   --yes                skip the confirmation prompt.
 *   --force              allow deleting a session that is still recording.
 *   --keep-local         leave renders/ alone.
 *   --orphans            also delete recording prefixes with no session doc.
 */
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import { getAuth } from 'firebase-admin/auth';
import { loadEnvLocal, requireEnv } from './lib/env';
import { formatBytes, formatClock } from '../src/components/format';
import {
  parseCleanupArgs,
  selectSessions,
  totalsOf,
  type CleanupArgs,
  type SessionDeletionPlan,
} from '../src/lib/sessions/cleanup';
import { adminDb } from '../src/lib/firebase/admin';
import {
  deleteOrphanPrefix,
  executeSessionDeletion,
  findOrphanPrefixes,
  planSessionDeletion,
} from '../src/lib/sessions/cleanup-admin';

const GREEN = '\u001b[32m';
const RED = '\u001b[31m';
const YELLOW = '\u001b[33m';
const DIM = '\u001b[2m';
const BOLD = '\u001b[1m';
const RESET = '\u001b[0m';

loadEnvLocal();

const RENDER_ROOT = path.resolve(process.cwd(), 'renders');

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} `)).trim();
    return answer === 'DELETE';
  } finally {
    rl.close();
  }
}

/**
 * Whose sessions to clean.
 *
 * Taken from the kept session by default rather than asked for, because the
 * host uid is not something anybody has memorised and a wrong one typed at a
 * terminal would either do nothing or — far worse — scope the run to somebody
 * else's sessions. The session you named as worth keeping is proof of which
 * account this is about.
 */
async function resolveHost(args: CleanupArgs): Promise<{ uid: string; from: string }> {
  if (args.host) {
    if (args.host.includes('@')) {
      const user = await getAuth().getUserByEmail(args.host);
      return { uid: user.uid, from: `--host ${args.host}` };
    }
    return { uid: args.host, from: '--host' };
  }

  if (args.keep.length === 0) {
    throw new Error(
      'Nothing to go on: pass --keep <sessionId> (whose host owns this run) or --host <uid|email>.',
    );
  }

  const hosts = new Set<string>();
  for (const sessionId of args.keep) {
    const plan = await planSessionDeletion(sessionId); // read-only; nothing is deleted
    hosts.add(plan.hostUid);
  }
  if (hosts.size > 1) {
    throw new Error(
      'The sessions in --keep are hosted by different accounts. Pass --host to say which one to clean.',
    );
  }
  const [uid] = [...hosts];
  if (!uid) throw new Error('Could not work out the host from --keep');
  return { uid, from: `the host of ${args.keep[0]}` };
}

function describePlan(plan: SessionDeletionPlan): string {
  const lines: string[] = [];
  const when = formatClock(plan.startedAtServer ?? plan.createdAtServer);
  lines.push(
    `  ${BOLD}${plan.sessionId}${RESET}  ${DIM}${when} · ${plan.state} · ` +
      `${plan.participants} participant(s)${RESET}`,
  );
  lines.push(
    `    R2        ${plan.objects.length} object(s), ${formatBytes(plan.bytes)}` +
      `  ${DIM}sessions/${plan.sessionId}/${RESET}`,
  );
  for (const object of plan.objects) {
    lines.push(`              ${DIM}${object.key} · ${formatBytes(object.bytes)}${RESET}`);
  }
  if (plan.incompleteUploads.length > 0) {
    lines.push(`    Uploads   ${plan.incompleteUploads.length} unfinished multipart upload(s)`);
    for (const upload of plan.incompleteUploads) {
      lines.push(
        `              ${DIM}${upload.key} · ${upload.uploadId.slice(0, 16)}…` +
          `${upload.startedAt ? ` · started ${formatClock(upload.startedAt)}` : ''}${RESET}`,
      );
    }
  }
  lines.push(
    `    Firestore 1 session doc + ${plan.trackDocs} track doc(s)` +
      (plan.clearsRoomActiveSession
        ? `  ${YELLOW}· clears rooms/${plan.roomId}.activeSessionId${RESET}`
        : ''),
  );
  lines.push(
    plan.renderDir
      ? `    Local     ${plan.renderDir} · ${plan.renderFiles} file(s), ${formatBytes(plan.renderBytes)}`
      : `    Local     ${DIM}no renders/${plan.sessionId}/ on this machine${RESET}`,
  );
  if (plan.live) {
    lines.push(`    ${RED}STILL RECORDING — needs --force${RESET}`);
  }
  if (plan.foreignKeys.length > 0) {
    lines.push(
      `    ${YELLOW}Not touching ${plan.foreignKeys.length} key(s) named by this session ` +
        `but outside its prefix:${RESET}`,
    );
    for (const key of plan.foreignKeys) lines.push(`              ${YELLOW}${key}${RESET}`);
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = parseCleanupArgs(process.argv.slice(2));
  requireEnv([
    'FIREBASE_PROJECT_ID',
    'FIREBASE_CLIENT_EMAIL',
    'FIREBASE_PRIVATE_KEY',
    'R2_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_BUCKET',
  ]);

  // Touch Firestore first: this is what registers the default Firebase app,
  // and resolveHost may need Auth, which would otherwise find no app at all.
  const db = adminDb();
  const host = await resolveHost(args);

  console.log(`\n${BOLD}Cleanup${RESET}  ${DIM}host ${host.uid} (from ${host.from})${RESET}`);
  if (args.dryRun) console.log(`${YELLOW}--dry-run: nothing will be deleted.${RESET}`);

  const snapshot = await db.collection('sessions').get();
  const all = snapshot.docs.map((document) => ({
    id: document.id,
    hostUid: typeof document.get('hostUid') === 'string' ? (document.get('hostUid') as string) : '',
  }));

  // A kept id that matches nothing is a typo, and a typo here means the one
  // session that was supposed to survive is not in the keep set at all.
  const existing = new Set(all.map((session) => session.id));
  const missingKeep = args.keep.filter((id) => !existing.has(id));
  if (missingKeep.length > 0) {
    throw new Error(
      `--keep names ${missingKeep.join(', ')}, which is not a session in this project. ` +
        'Refusing to run: check the id.',
    );
  }

  const { doomed, kept, otherHost } = selectSessions(all, args, host.uid);

  console.log(
    `${DIM}${all.length} session(s) in the project · ${kept.length} kept · ` +
      `${otherHost.length} hosted by someone else · ${doomed.length} to delete${RESET}`,
  );
  for (const id of kept) console.log(`  ${GREEN}keep${RESET}  ${id}`);
  for (const id of otherHost) console.log(`  ${DIM}skip  ${id} (another host)${RESET}`);

  if (doomed.length === 0) {
    console.log(`\n${GREEN}Nothing to delete.${RESET}`);
  }

  const plans: SessionDeletionPlan[] = [];
  for (const sessionId of doomed) {
    plans.push(
      await planSessionDeletion(sessionId, {
        requireHostUid: host.uid,
        renderRoot: args.keepLocal ? null : RENDER_ROOT,
      }),
    );
  }

  if (plans.length > 0) {
    console.log(`\n${BOLD}Would delete${RESET}`);
    for (const plan of plans) console.log(describePlan(plan));
  }

  const orphans = args.orphans || args.dryRun ? await findOrphanPrefixes(existing) : [];
  const orphansToDelete = args.orphans ? orphans.filter((o) => !args.keep.includes(o.sessionId)) : [];
  if (orphans.length > 0) {
    console.log(
      `\n${YELLOW}${orphans.length} recording prefix(es) in R2 with no session document:${RESET}`,
    );
    for (const orphan of orphans) {
      console.log(
        `  sessions/${orphan.sessionId}/ · ${orphan.objects} object(s), ${formatBytes(orphan.bytes)}`,
      );
    }
    console.log(
      args.orphans
        ? `${YELLOW}--orphans: these will be deleted. Nothing records who hosted them.${RESET}`
        : `${DIM}Left alone. Pass --orphans to delete them too.${RESET}`,
    );
  }

  const totals = totalsOf(plans);
  const orphanBytes = orphansToDelete.reduce((total, orphan) => total + orphan.bytes, 0);
  const orphanObjects = orphansToDelete.reduce((total, orphan) => total + orphan.objects, 0);

  console.log(`\n${BOLD}Total${RESET}`);
  console.log(`  Sessions   ${totals.sessions}`);
  console.log(
    `  R2         ${totals.objects + orphanObjects} object(s), ` +
      `${formatBytes(totals.bytes + orphanBytes)}`,
  );
  console.log(`  Uploads    ${totals.incompleteUploads} unfinished`);
  console.log(`  Firestore  ${totals.sessions} session doc(s) + ${totals.trackDocs} track doc(s)`);
  console.log(`  Local      ${totals.renderFiles} file(s), ${formatBytes(totals.renderBytes)}`);

  if (plans.length === 0 && orphansToDelete.length === 0) return;

  const live = plans.filter((plan) => plan.live);
  if (live.length > 0 && !args.force) {
    throw new Error(
      `${live.length} session(s) are still recording: ${live
        .map((plan) => plan.sessionId)
        .join(', ')}. Stop them first, or pass --force.`,
    );
  }

  if (args.dryRun) {
    console.log(`\n${YELLOW}Dry run. Nothing was deleted.${RESET}`);
    console.log(
      `${DIM}Run it again without --dry-run to delete, or add --yes to skip the prompt.${RESET}`,
    );
    return;
  }

  console.log(
    `\n${RED}This deletes the original recordings. They are not anywhere else.${RESET}`,
  );
  if (!args.assumeYes && !(await confirm(`Type DELETE to confirm:`))) {
    console.log(`${DIM}Nothing was deleted.${RESET}`);
    return;
  }

  for (const plan of plans) {
    const result = await executeSessionDeletion(plan, { force: args.force });
    console.log(
      `${GREEN}deleted${RESET} ${result.sessionId} ${DIM}· ${result.objectsDeleted} object(s), ` +
        `${formatBytes(result.bytesDeleted)} · ${result.trackDocsDeleted} track doc(s)` +
        `${result.uploadsAborted > 0 ? ` · ${result.uploadsAborted} upload(s) aborted` : ''}` +
        `${result.renderDirDeleted ? ` · ${result.renderDirDeleted}` : ''}` +
        `${result.roomCleared ? ' · room cleared' : ''}${RESET}`,
    );
    if (result.skippedKeys.length > 0) {
      console.log(`  ${YELLOW}left alone: ${result.skippedKeys.join(', ')}${RESET}`);
    }
  }

  for (const orphan of orphansToDelete) {
    const result = await deleteOrphanPrefix(orphan.sessionId);
    console.log(
      `${GREEN}deleted${RESET} sessions/${orphan.sessionId}/ ${DIM}· ${result.objects} object(s), ` +
        `${formatBytes(result.bytes)}${RESET}`,
    );
  }

  console.log(`\n${GREEN}Done.${RESET}`);
}

main().catch((error: unknown) => {
  console.error(`\n${RED}${error instanceof Error ? error.message : String(error)}${RESET}`);
  process.exit(1);
});
