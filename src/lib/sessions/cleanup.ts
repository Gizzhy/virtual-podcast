import { isValidId } from '@/lib/ids';
import type { SessionState } from '@/types';

/**
 * What deleting a session involves, worked out before anything is deleted.
 *
 * Pure. Every decision about *which keys may be touched* is made here and
 * tested offline, because the thing this code can get wrong is not "did the
 * delete call succeed" but "did it delete something else". A backdrop lives at
 * `backdrops/<hostUid>/<id>.jpg` and is reusable across sessions; a recording
 * lives at `sessions/<sessionId>/<name>-<trackId>.webm` and belongs to exactly
 * one. Nothing below can turn the second into the first.
 */

/** Every recording in the bucket lives under this prefix. Backdrops do not. */
export const RECORDINGS_PREFIX = 'sessions/';

/**
 * The prefix holding one session's objects.
 *
 * Throws on an id it does not recognise rather than building a prefix from it.
 * An empty or malformed id would otherwise yield `sessions//`, and a listing of
 * that is a listing of nothing — which looks exactly like a session that has
 * already been cleaned, right up until a wider prefix is passed instead.
 */
export function sessionObjectPrefix(sessionId: string): string {
  if (!isValidId(sessionId)) {
    throw new Error(`Refusing to build an object prefix from an invalid session id: ${sessionId}`);
  }
  return `${RECORDINGS_PREFIX}${sessionId}/`;
}

/**
 * Is this key one of the session's own objects?
 *
 * The length check matters: the prefix itself, `sessions/<id>/`, is a
 * zero-length name and never a real object, and `startsWith` alone would
 * accept it.
 */
export function isSessionObjectKey(key: string, sessionId: string): boolean {
  const prefix = sessionObjectPrefix(sessionId);
  return key.startsWith(prefix) && key.length > prefix.length;
}

/**
 * Split keys into the ones this session owns and the ones it does not.
 *
 * Called on every key before it is deleted, including keys that came back from
 * a listing of the session's own prefix — a second check against a value that
 * should already be safe, which is cheap, and the only reason a backdrop or
 * another session's recording could ever end up in a delete batch is a mistake
 * upstream of here.
 */
export function partitionKeys(
  keys: readonly string[],
  sessionId: string,
): { readonly own: readonly string[]; readonly foreign: readonly string[] } {
  const own: string[] = [];
  const foreign: string[] = [];
  for (const key of keys) {
    if (isSessionObjectKey(key, sessionId)) own.push(key);
    else foreign.push(key);
  }
  return { own, foreign };
}

/**
 * The session id a recordings key belongs to, or null.
 *
 * Used to pair the prefixes actually in the bucket against the session
 * documents that exist, which is how an orphaned prefix — recordings whose
 * session document is already gone — is found.
 */
export function sessionIdFromKey(key: string): string | null {
  if (!key.startsWith(RECORDINGS_PREFIX)) return null;
  const rest = key.slice(RECORDINGS_PREFIX.length);
  const slash = rest.indexOf('/');
  const id = slash === -1 ? rest : rest.slice(0, slash);
  return isValidId(id) ? id : null;
}

export interface R2ObjectRef {
  readonly key: string;
  readonly bytes: number;
}

export interface IncompleteUpload {
  readonly key: string;
  readonly uploadId: string;
  readonly startedAt: number | null;
}

export interface SessionDeletionPlan {
  readonly sessionId: string;
  readonly hostUid: string;
  readonly roomId: string;
  readonly state: SessionState;
  readonly createdAtServer: number;
  readonly startedAtServer: number | null;
  readonly participants: number;
  /** Objects under `sessions/<id>/`, as the bucket reports them. */
  readonly objects: readonly R2ObjectRef[];
  readonly bytes: number;
  readonly trackDocs: number;
  /** Multipart uploads that were started and never completed or aborted. */
  readonly incompleteUploads: readonly IncompleteUpload[];
  /**
   * Keys named by this session's track documents that fall outside its own
   * prefix. Always empty in practice — the server builds every key — and
   * reported rather than deleted if it ever is not.
   */
  readonly foreignKeys: readonly string[];
  /** Local render output, when this is running from a terminal. */
  readonly renderDir: string | null;
  readonly renderBytes: number;
  readonly renderFiles: number;
  /** The room still points at this session as the live one. */
  readonly clearsRoomActiveSession: boolean;
  /** Recording has not finished. Deleting this would break a live session. */
  readonly live: boolean;
}

export interface DeletionTotals {
  readonly sessions: number;
  readonly objects: number;
  readonly bytes: number;
  readonly trackDocs: number;
  readonly incompleteUploads: number;
  readonly renderBytes: number;
  readonly renderFiles: number;
}

export function totalsOf(plans: readonly SessionDeletionPlan[]): DeletionTotals {
  return plans.reduce<DeletionTotals>(
    (total, plan) => ({
      sessions: total.sessions + 1,
      objects: total.objects + plan.objects.length,
      bytes: total.bytes + plan.bytes,
      trackDocs: total.trackDocs + plan.trackDocs,
      incompleteUploads: total.incompleteUploads + plan.incompleteUploads.length,
      renderBytes: total.renderBytes + plan.renderBytes,
      renderFiles: total.renderFiles + plan.renderFiles,
    }),
    {
      sessions: 0,
      objects: 0,
      bytes: 0,
      trackDocs: 0,
      incompleteUploads: 0,
      renderBytes: 0,
      renderFiles: 0,
    },
  );
}

export function isLiveState(state: SessionState): boolean {
  return state === 'recording' || state === 'countdown';
}

/** How many Firestore writes one plan costs, for batching. */
export const FIRESTORE_BATCH_LIMIT = 400;

/** The most keys one DeleteObjects call may carry. */
export const DELETE_BATCH_LIMIT = 1000;

export interface CleanupArgs {
  /** Session ids that must survive, whatever else is asked for. */
  readonly keep: readonly string[];
  /** Only consider these sessions. Empty means every session the host owns. */
  readonly only: readonly string[];
  /** Whose sessions to clean. Null means: take it from the kept session. */
  readonly host: string | null;
  readonly dryRun: boolean;
  readonly assumeYes: boolean;
  /** Delete a session that is still recording. */
  readonly force: boolean;
  /** Leave `renders/` alone. */
  readonly keepLocal: boolean;
  /** Also delete `sessions/<id>/` prefixes with no session document at all. */
  readonly orphans: boolean;
}

export const DEFAULT_CLEANUP_ARGS: CleanupArgs = {
  keep: [],
  only: [],
  host: null,
  dryRun: false,
  assumeYes: false,
  force: false,
  keepLocal: false,
  orphans: false,
};

/**
 * Parse the cleanup command line.
 *
 * Pure, and strict: an unknown flag or a missing value stops the run rather
 * than being ignored. A typo in `--keep` that silently did nothing would
 * delete the one session that was meant to survive, so this is the one place
 * where leniency would be dangerous rather than kind.
 */
export function parseCleanupArgs(argv: readonly string[]): CleanupArgs {
  const keep: string[] = [];
  const only: string[] = [];
  let host: string | null = null;
  let dryRun = false;
  let assumeYes = false;
  let force = false;
  let keepLocal = false;
  let orphans = false;

  const value = (index: number, flag: string): string => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`${flag} needs a value`);
    }
    return next;
  };

  const sessionValue = (index: number, flag: string): string => {
    const id = value(index, flag);
    if (!isValidId(id)) throw new Error(`${flag} ${id} is not a session id`);
    return id;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    switch (arg) {
      case '--keep':
        keep.push(sessionValue(index, '--keep'));
        index += 1;
        break;
      case '--session':
        only.push(sessionValue(index, '--session'));
        index += 1;
        break;
      case '--host':
        host = value(index, '--host');
        index += 1;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--yes':
      case '-y':
        assumeYes = true;
        break;
      case '--force':
        force = true;
        break;
      case '--keep-local':
        keepLocal = true;
        break;
      case '--orphans':
        orphans = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (dryRun && assumeYes) {
    throw new Error('--dry-run and --yes contradict each other: one looks, the other deletes');
  }

  const kept = new Set(keep);
  const clash = only.filter((id) => kept.has(id));
  if (clash.length > 0) {
    throw new Error(`--session and --keep name the same session: ${clash.join(', ')}`);
  }

  return { keep, only, host, dryRun, assumeYes, force, keepLocal, orphans };
}

/**
 * Which of the host's sessions this run would delete.
 *
 * `keep` wins over everything, including an explicit `--session`, which is
 * checked in parseCleanupArgs as well: a kept id that could be overridden by
 * another flag is not kept at all.
 */
export function selectSessions(
  sessions: readonly { readonly id: string; readonly hostUid: string }[],
  args: CleanupArgs,
  hostUid: string,
): {
  readonly doomed: readonly string[];
  readonly kept: readonly string[];
  readonly otherHost: readonly string[];
} {
  const kept = new Set(args.keep);
  const only = new Set(args.only);
  const doomed: string[] = [];
  const keptIds: string[] = [];
  const otherHost: string[] = [];

  for (const session of sessions) {
    if (session.hostUid !== hostUid) {
      otherHost.push(session.id);
      continue;
    }
    if (kept.has(session.id)) {
      keptIds.push(session.id);
      continue;
    }
    if (only.size > 0 && !only.has(session.id)) {
      keptIds.push(session.id);
      continue;
    }
    doomed.push(session.id);
  }

  return { doomed, kept: keptIds, otherHost };
}
