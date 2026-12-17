/**
 * The check after the evening backup: open the archive that was just written, read it to its end, take the
 * database copy out into a fresh temporary folder, let SQLite check it (`PRAGMA quick_check`) and compare the row
 * counts of a few main tables with what the live database held before and after the backup. The copy is removed
 * in every case, also after an error or a kill.
 *
 * This is NOT a full restore test: nothing is restored, and the secrets zone is not in the archive on purpose
 * (so the secret-key file is not expected there). It finds a damaged or cut-off archive, a database copy that
 * does not open and a copy that lost rows; it cannot tell that every other file would come back.
 *
 * The work runs in a child process (`backup-check-worker.ts`): reading and checking a large archive blocks, and
 * the daemon must keep its loop and be able to end the check at the run limit by killing the child.
 */
import { fork } from 'node:child_process';
import { createReadStream, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createGunzip } from 'node:zlib';
import Database from 'better-sqlite3';
import { tar } from './export.js';
import { TIMON_HOME } from './paths.js';
import { formatBytes, freeBytes } from './storage-failure.js';

/** Tables whose row counts are compared; only those the live database has are asked for. */
export const BACKUP_CHECK_TABLES = ['missions', 'tasks', 'projects', 'project_todo', 'plans'] as const;

/** What the live table held just before and just after the backup; the copy must lie between the two. */
export type RowCountRange = { min: number; max: number };

export type BackupCheckRequest = {
  archive: string;
  /** A folder that exists and is empty; the caller removes it. */
  tmp: string;
  tarPin: string | null;
  counts: Readonly<Record<string, RowCountRange>>;
};

export type BackupCheckFailure = 'unreadable' | 'no_database' | 'quick_check' | 'counts' | 'error';

export type BackupCheckReply =
  | { ok: true; tables: number }
  | { ok: false; code: BackupCheckFailure; message: string };

const TABLE_NAME = /^[a-z_]{1,64}$/;

async function drain(archive: string): Promise<void> {
  // The gzip trailer is read last: a cut-off or damaged archive fails here, whichever `tar` is installed.
  const stream = createReadStream(archive).pipe(createGunzip());
  for await (const chunk of stream) void chunk;
}

/** The checking itself; runs in the worker, and directly in tests. */
export async function checkBackupArchive(req: BackupCheckRequest): Promise<BackupCheckReply> {
  try {
    await drain(req.archive);
  } catch (err) {
    return { ok: false, code: 'unreadable', message: (err as Error).message };
  }
  let extracted = false;
  let last = '';
  // GNU tar and bsdtar both store the members as `./name`; try the plain name too.
  for (const prefix of ['./', '']) {
    try {
      tar(['-xzf', req.archive, '-C', req.tmp, `${prefix}timon.db`]);
      extracted = true;
      break;
    } catch (err) {
      last = (err as Error).message;
    }
  }
  if (!extracted) {
    const missing = /not found|not in archive|does not exist/i.test(last);
    return { ok: false, code: missing ? 'no_database' : 'unreadable', message: last };
  }
  let db: Database.Database | null = null;
  try {
    db = new Database(join(req.tmp, 'timon.db'), { readonly: true, fileMustExist: true });
    const rows = db.pragma('quick_check') as { quick_check: string }[];
    if (rows.length !== 1 || rows[0]?.quick_check !== 'ok') {
      return { ok: false, code: 'quick_check', message: rows.slice(0, 3).map((r) => r.quick_check).join(' | ').slice(0, 300) };
    }
    const differ: string[] = [];
    let compared = 0;
    for (const [table, range] of Object.entries(req.counts)) {
      if (!TABLE_NAME.test(table)) continue;
      let n: number;
      try {
        n = (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
      } catch {
        differ.push(`${table}: missing in the archive`);
        continue;
      }
      compared += 1;
      if (n < range.min || n > range.max) {
        differ.push(`${table}: ${n} in the archive, ${range.min === range.max ? range.max : `${range.min} to ${range.max}`} now`);
      }
    }
    if (differ.length > 0) return { ok: false, code: 'counts', message: differ.join(', ') };
    return { ok: true, tables: compared };
  } catch (err) {
    return { ok: false, code: 'quick_check', message: (err as Error).message.slice(0, 300) };
  } finally {
    db?.close();
  }
}

export type BackupCheckRunner = (req: BackupCheckRequest, timeoutMs: number) => Promise<BackupCheckReply | 'timeout'>;

/** Forks the worker; ends it at the deadline. Never throws. */
export const runBackupCheckInChild: BackupCheckRunner = (req, timeoutMs) => new Promise((accept) => {
  const sourceMode = import.meta.url.endsWith('.ts');
  let done = false;
  const finish = (value: BackupCheckReply | 'timeout'): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    accept(value);
  };
  const child = fork(new URL(sourceMode ? './backup-check-worker.ts' : './backup-check-worker.js', import.meta.url), [], {
    execPath: process.execPath,
    execArgv: sourceMode ? ['--import', 'tsx'] : [],
    env: { ...process.env, TIMON_HOME: resolve(TIMON_HOME) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
    // The answer waits for `close`: only a child that is gone can no longer write into the folder the caller removes.
    setTimeout(() => finish('timeout'), 5_000).unref?.();
  }, Math.max(0, timeoutMs));
  timer.unref?.();
  let reply: BackupCheckReply | undefined;
  child.once('message', (message: BackupCheckReply) => { reply = message; });
  child.once('error', (err) => finish({ ok: false, code: 'error', message: err.message }));
  child.once('close', (code, signal) => {
    if (timedOut) { finish('timeout'); return; }
    finish(reply ?? { ok: false, code: 'error', message: `the check process ended without an answer (${signal ?? code})` });
  });
  child.send(req, (err) => { if (err) finish({ ok: false, code: 'error', message: err.message }); });
});

export type BackupCheckOutcome = {
  state: 'done' | 'failed' | 'skipped' | 'timeout';
  /** English sentences joined by "; "; `app/src/lib/workday-end.ts` maps the known ones (BACKUP_CHECK_REASONS). */
  detail: string;
};

export type VerifyBackupOptions = {
  archive: string;
  /** What `exportTimon` reported for the archive. */
  bytes: number;
  counts: Readonly<Record<string, RowCountRange>>;
  /** Size of the live database file: the copy cannot be larger. Null when unknown. */
  dbBytes: number | null;
  timeoutMs: number;
  tarPin: string | null;
  /** Tests: the fresh folder's parent, free space and the worker. */
  tmpRoot?: string;
  freeBytes?: (dir: string) => number | null;
  run?: BackupCheckRunner;
};

/** Room for the database copy: its size (never more than the live file) with a margin, else a guess from the archive. */
export function spaceNeeded(archiveBytes: number, dbBytes: number | null): number {
  const margin = 64 * 1024 * 1024;
  return dbBytes !== null ? Math.ceil(dbBytes * 1.1) + margin : archiveBytes * 5 + margin;
}

const NOT_RESTORE = 'not a full restore test';

export async function verifyBackup(opts: VerifyBackupOptions): Promise<BackupCheckOutcome> {
  const stat = lstatSync(opts.archive, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size <= 0) return { state: 'failed', detail: 'archive missing or empty' };
  const root = opts.tmpRoot ?? tmpdir();
  const free = (opts.freeBytes ?? freeBytes)(root);
  const needed = spaceNeeded(stat.size, opts.dbBytes);
  if (free !== null && free < needed) {
    return {
      state: 'skipped',
      detail: `not enough free space for the check (${formatBytes(free)} free, about ${formatBytes(needed)} needed); ${NOT_RESTORE}`,
    };
  }
  const tmp = mkdtempSync(join(root, 'timon-backup-check-'));
  try {
    const reply = await (opts.run ?? runBackupCheckInChild)({ archive: opts.archive, tmp, tarPin: opts.tarPin, counts: opts.counts }, opts.timeoutMs);
    if (reply === 'timeout') return { state: 'timeout', detail: 'time limit reached' };
    if (reply.ok) {
      return {
        state: 'done',
        detail: `archive read to its end; database copy passes the quick check; row counts match in ${reply.tables} table(s); ${NOT_RESTORE}`,
      };
    }
    const why: Record<BackupCheckFailure, string> = {
      unreadable: 'archive could not be read to its end',
      no_database: 'archive holds no database copy',
      quick_check: 'database copy failed the quick check',
      counts: 'row counts differ from the snapshot',
      error: 'the check could not run',
    };
    // The reason's own words stay in brackets for the person who looks closer (the interface shows them as a hint).
    return { state: 'failed', detail: `${why[reply.code]} (${reply.message.slice(0, 200)}); ${NOT_RESTORE}` };
  } finally {
    // Always, also after an error: a copy of the whole database must not stay in the temp folder.
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
