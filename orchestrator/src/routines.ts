/**
 * Recurring routines. A routine = (cron expression, agent, prompt,
 * task type) which, on each due tick, creates a standard **Kanban task**.
 *
 * Deliberately minimal: the routine does not spawn the agent itself;
 * it just injects the task into the Kanban and lets the dispatcher
 * do its job. Advantage: each run keeps a persistent trace
 * in the Kanban (audit, retry possible if BLOCKED, link
 * to the mission, etc.) — exactly what the user asked for:
 * "on each launch the routine creates the task in the Kanban before
 * running it so that we keep a trace".
 *
 * Exception: the built-in routine `timon-backup-nightly` (step 4.6).
 * A dedicated child exports the backup without blocking the daemon or spawning an LLM.
 */
import { daemonMessage, type DaemonMessage } from './daemon-message.js';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { CronExpressionParser } from 'cron-parser';
import { db, dbApi, type RoutineExtras, type RoutineRow, type TaskType } from './db.js';
import type { ExportResult } from './export.js';
import type { BackupReply, BackupRequest } from './backup-worker.js';
import { backupsDir, BackupSpaceError, listBackupArchives, pruneArchives, type BackupRetention } from './backup-archives.js';
import { config } from './config/load.js';
import { bus } from './bus.js';
import { closePushForAnchor, createNotification } from './notifications.js';
import { TIMON_HOME } from './paths.js';
import { settingInt, settingStr } from './settings.js';
import { scheduleCadenceProblem } from './triggers/schema.js';
import { recordDelivery } from './triggers/store.js';
import { assertSpawnAllowed } from './plugins/policy.js';
import { PLUGIN_OWNER_PREFIX } from './users/api-tokens.js';
import type { BackupArchive } from './plugins/contract/backup.js';
import {
  completeIdempotent,
  ownerFromUserId,
  reserveIdempotent,
  spawnRequestFingerprint,
} from './idempotency.js';
export type { BackupArchive } from './plugins/contract/backup.js';
export { backupArchiveName, backupsDir, BackupSpaceError, listBackupArchives,
  BACKUP_PARTIAL_SUFFIX, BACKUP_SPACE_FACTOR, type BackupRetention } from './backup-archives.js';

const TICK_INTERVAL_MS = 30_000;

export type CreateRoutineInput = {
  name: string;
  agent_name: string;
  prompt: string;
  task_type?: TaskType;
  cron_expr: string;
  enabled?: boolean;
  project?: string | null;
  /** The account creating it; its tasks and missions run on its behalf. */
  ownerUserId?: string | null;
} & RoutineExtras;

/** A stored extras list, read as none when it is missing or malformed. */
function storedList(raw: string | null): string[] {
  try {
    const value: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * What a routine copies onto each task it opens. A task starts with zero MCP
 * server by default (only its role's and its own extras): the routine carries
 * the extras its agent needs at every run, rather than a person adding them to
 * each task by hand. The agent's own config is never inherited silently.
 */
export function routineTaskExtras(r: Pick<RoutineRow, keyof RoutineExtras>): {
  extraSkills: string[]; extraMcpServers: string[]; extraAllowedTools: string[];
} {
  return {
    extraSkills: storedList(r.extra_skills),
    extraMcpServers: storedList(r.extra_mcp_servers),
    extraAllowedTools: storedList(r.extra_allowed_tools),
  };
}

/** Computes the next tick of a cron expression. Throws if invalid. */
export function nextRunFromCron(expr: string, from: Date = new Date()): number {
  const it = CronExpressionParser.parse(expr, { currentDate: from });
  return it.next().getTime();
}

export function validateCron(expr: string): void {
  // Run and discard — if invalid, parse throws a readable error.
  CronExpressionParser.parse(expr);
  // Called on writes only (a routine re-read is never re-checked), hence the floor here.
  const tooOften = scheduleCadenceProblem(expr);
  if (tooOften) throw new Error(tooOften);
}

export function createRoutine(input: CreateRoutineInput): RoutineRow {
  validateCron(input.cron_expr);
  const id = randomUUID();
  const enabled = input.enabled ?? true;
  const nextAt = enabled ? nextRunFromCron(input.cron_expr) : null;
  dbApi.createRoutine({
    id,
    name: input.name,
    agent_name: input.agent_name,
    prompt: input.prompt,
    task_type: input.task_type ?? 'chore',
    cron_expr: input.cron_expr,
    enabled: enabled ? 1 : 0,
    project: input.project ?? null,
    owner_user_id: input.ownerUserId ?? null,
    extra_skills: input.extra_skills ?? null,
    extra_mcp_servers: input.extra_mcp_servers ?? null,
    extra_allowed_tools: input.extra_allowed_tools ?? null,
    last_run_at: null,
    next_run_at: nextAt,
  });
  const row = dbApi.getRoutine(id);
  if (!row) throw new Error('routine vanished post-insert');
  return row;
}

export function updateRoutine(
  id: string,
  fields: Partial<Omit<CreateRoutineInput, 'cron_expr'>> & { cron_expr?: string },
): RoutineRow {
  const row = dbApi.getRoutine(id);
  if (!row) throw new Error(`routine not found: ${id}`);
  // If the cron or enabled is touched, recompute next_run_at.
  let nextAt: number | null | undefined;
  const willBeEnabled = fields.enabled === undefined ? row.enabled === 1 : fields.enabled;
  const willBeCron = fields.cron_expr ?? row.cron_expr;
  // A cron kept as it was is not re-checked: a routine saved before the floor
  // must stay renamable and switchable off — not back on.
  const switchedOn = row.enabled !== 1 && willBeEnabled;
  if ((fields.cron_expr && fields.cron_expr !== row.cron_expr) || switchedOn) validateCron(willBeCron);
  if (fields.cron_expr !== undefined || fields.enabled !== undefined) {
    nextAt = willBeEnabled ? nextRunFromCron(willBeCron) : null;
  }
  dbApi.updateRoutine(id, {
    name: fields.name,
    agent_name: fields.agent_name,
    prompt: fields.prompt,
    task_type: fields.task_type,
    cron_expr: fields.cron_expr,
    enabled: fields.enabled,
    project: fields.project,
    extra_skills: fields.extra_skills,
    extra_mcp_servers: fields.extra_mcp_servers,
    extra_allowed_tools: fields.extra_allowed_tools,
    next_run_at: nextAt,
  });
  return dbApi.getRoutine(id)!;
}

/** Stable id: `timon backup enable` is idempotent, not a new UUID. */
export const BACKUP_ROUTINE_ID = 'timon-backup-nightly';
export const BACKUP_CRON = '30 3 * * *';
/** Default of `TIMON_BACKUP_KEEP`; the setting decides (`backupRetention`). */
export const BACKUP_KEEP = 7;
export const BACKUP_NAME = 'Nightly backup';
/** The name the backup routine was seeded with before it was English. */
const LEGACY_BACKUP_NAME = 'Backup nocturne'; // french-ok: the old seeded name, matched to rename it
/** Schema sentinel — never dispatched, the tick runs the export itself. */
export const BACKUP_AGENT = 'timon';
const BACKUP_PROMPT =
  'timon export --out ~/.timon/backups/timon-<date>.tar.gz every night at 03:30, '
  + 'then prune by TIMON_BACKUP_KEEP and TIMON_BACKUP_MAX_AGE_DAYS.';
/** Consecutive failed nights before the user is alerted. */
export const BACKUP_ALERT_AFTER_FAILURES = 3;
export const BACKUP_FAILURES_KEY = 'backup.consecutive_failures';
/** One card at a time for the backup, whatever the cause. */
export const BACKUP_ALERT_ANCHOR = 'backup:nightly';

/**
 * Read at each prune, not at boot: a value changed in Settings applies to the
 * next backup without a restart. Bounds are enforced on write; a value forced
 * out of range through the environment falls back rather than deleting every
 * archive (`keep` 0) or none.
 */
export function backupRetention(): BackupRetention {
  const keep = settingInt('TIMON_BACKUP_KEEP');
  const maxAgeDays = settingInt('TIMON_BACKUP_MAX_AGE_DAYS');
  return {
    keep: Number.isInteger(keep) && keep >= 1 ? keep : BACKUP_KEEP,
    maxAgeDays: Number.isInteger(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 0,
  };
}

/**
 * Where the nightly archives go: `TIMON_BACKUP_DIR`, else the home's `backups/`. Read at each use,
 * like the retention. A relative path, only possible through the environment, is not followed: it
 * would depend on the folder the daemon was started from.
 */
export function backupFolder(): string {
  const chosen = settingStr('TIMON_BACKUP_DIR')?.trim();
  return chosen && isAbsolute(chosen) ? resolve(chosen) : backupsDir();
}

/**
 * Keeps the `keep` newest archives (name order = date order) and drops those
 * older than `maxAgeDays`. The newest archive survives both rules: a clock set
 * wrong, or a max age shorter than the gap since the last backup, must never
 * leave the folder empty. Only complete archives count: an export in progress
 * or cut short carries `.partial` and is never one of the `keep`.
 *
 * A `pre-rebuild-<date>.db` snapshot follows the archives: it goes once `keep`
 * archives are newer than it, or once it is past `maxAgeDays` with at least
 * one newer archive. Nightly failures therefore never remove it.
 * Returns the names removed.
 */
export function pruneBackupArchives(
  dir: string = backupFolder(),
  retention: number | BackupRetention = backupRetention(),
  now: Date = new Date(),
): string[] {
  return pruneArchives(dir, typeof retention === 'number' ? { keep: retention, maxAgeDays: 0 } : retention, now);
}

function backupFailureCount(): number {
  const raw = Number(dbApi.getAllSettings()[BACKUP_FAILURES_KEY] ?? 0);
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

function hasOpenBackupAlert(): boolean {
  return dbApi.listActiveNotificationsByAnchorPrefix(BACKUP_ALERT_ANCHOR, 'alert')
    .some((n) => n.anchor === BACKUP_ALERT_ANCHOR);
}

function raiseBackupAlert(title: string, body: string, message: DaemonMessage): void {
  // A card the user has not dismissed yet is enough; a dismissed one comes back
  // the next failed night.
  if (hasOpenBackupAlert()) return;
  createNotification({ type: 'alert', title, body, source: 'backup', anchor: BACKUP_ALERT_ANCHOR, message });
}

/**
 * Every failed night counts, persisted so a restart does not reset it. A disk
 * too full is alerted at once: it will not heal by itself. Any other cause is
 * alerted from the third night in a row, so one bad night stays quiet.
 * Never throws: the caller is already handling the backup's own error.
 */
function noteBackupFailure(err: unknown): void {
  try {
    const failures = backupFailureCount() + 1;
    dbApi.setSetting(BACKUP_FAILURES_KEY, String(failures));
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof BackupSpaceError) {
      raiseBackupAlert(
        'Nightly backup skipped: disk almost full',
        `${message}. Free some space on this disk; older backups can be deleted from the backups folder.`,
        daemonMessage('backup_disk_full', { error: message }),
      );
    } else if (failures >= BACKUP_ALERT_AFTER_FAILURES) {
      raiseBackupAlert(
        `Nightly backup failed ${failures} nights in a row`,
        `Last error: ${message}. No new backup has been written since the first of these failures.`,
        daemonMessage('backup_failed_nights', { nights: failures, error: message }),
      );
    }
  } catch (noteErr) {
    console.error(`[routines] backup failure not recorded: ${(noteErr as Error).message}`);
  }
}

/** Attempts at one occurrence before it is given up until the next scheduled run. */
export const BACKUP_MAX_ATTEMPTS = 5;
const BACKUP_BACKOFF_BASE_MS = 60_000;
const BACKUP_BACKOFF_MAX_MS = 15 * 60_000;

/** Wait before the next attempt, after the `attempt`-th failure: 1, 2, 4, 8 minutes. */
export function backupBackoffMs(attempt: number): number {
  return Math.min(BACKUP_BACKOFF_MAX_MS, BACKUP_BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

/**
 * Retry state of the occurrence being attempted. In memory on purpose: a
 * restart gets a fresh budget, the way a reboot does for anything else.
 */
let backupRetry: { occurrence: number; attempts: number; retryAt: number } | null = null;

/** Test seam: the retry state of the occurrence being attempted (null = none). */
export function backupRetryState(reset = false): { occurrence: number; attempts: number; retryAt: number } | null {
  if (reset) backupRetry = null;
  return backupRetry;
}

/** Local calendar day of the last successful backup; null: there was none. */
function lastBackupDay(): string | null {
  const at = dbApi.getRoutine(BACKUP_ROUTINE_ID)?.last_run_at;
  if (!at) return null;
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** The retries ran out: one alert per open card, with the cause and the last good backup. */
function noteBackupGivenUp(err: unknown, attempts: number): void {
  try {
    const message = err instanceof Error ? err.message : String(err);
    const last = lastBackupDay();
    raiseBackupAlert(
      'Nightly backup failed',
      `Gave up after ${attempts} attempts; the next try is at the next scheduled run. Last error: ${message}. ${last ? `Last successful backup: ${last}.` : 'There is no successful backup yet.'}`,
      last ? daemonMessage('backup_gave_up', { attempts, error: message, last }) : daemonMessage('backup_gave_up_first', { attempts, error: message }),
    );
  } catch (noteErr) {
    console.error(`[routines] backup alert not raised: ${(noteErr as Error).message}`);
  }
}

function noteBackupSuccess(): void {
  try {
    if (backupFailureCount() > 0) dbApi.deleteSetting(BACKUP_FAILURES_KEY);
    if (dbApi.dismissNotificationsByAnchor(BACKUP_ALERT_ANCHOR, 'alert') > 0) {
      closePushForAnchor(BACKUP_ALERT_ANCHOR);
      bus.publish({ kind: 'notifications_changed', ownerUserId: null });
    }
  } catch (err) {
    console.error(`[routines] backup success not recorded: ${(err as Error).message}`);
  }
}

export type BackupStatus = {
  enabled: boolean;
  cron: string;
  keep: number;
  /** 0 = no age limit. */
  max_age_days: number;
  dir: string;
  last_run_at: number | null;
  next_run_at: number | null;
  archives: BackupArchive[];
  routine: RoutineRow | null;
};

export function backupStatus(): BackupStatus {
  const row = dbApi.getRoutine(BACKUP_ROUTINE_ID) ?? null;
  const retention = backupRetention();
  return {
    enabled: row?.enabled === 1,
    cron: row?.cron_expr ?? BACKUP_CRON,
    keep: retention.keep,
    max_age_days: retention.maxAgeDays,
    dir: backupFolder(),
    last_run_at: row?.last_run_at ?? null,
    next_run_at: row?.next_run_at ?? null,
    archives: listBackupArchives(backupFolder()),
    routine: row,
  };
}

/** Idempotent: creates or re-enables the canonical 03:30 routine. */
export function enableBackupRoutine(): BackupStatus {
  const existing = dbApi.getRoutine(BACKUP_ROUTINE_ID);
  if (existing) {
    updateRoutine(BACKUP_ROUTINE_ID, {
      name: BACKUP_NAME,
      agent_name: BACKUP_AGENT,
      prompt: BACKUP_PROMPT,
      task_type: 'chore',
      cron_expr: BACKUP_CRON,
      enabled: true,
      project: null,
    });
  } else {
    validateCron(BACKUP_CRON);
    dbApi.createRoutine({
      id: BACKUP_ROUTINE_ID,
      name: BACKUP_NAME,
      agent_name: BACKUP_AGENT,
      prompt: BACKUP_PROMPT,
      task_type: 'chore',
      cron_expr: BACKUP_CRON,
      enabled: 1,
      project: null,
      last_run_at: null,
      next_run_at: nextRunFromCron(BACKUP_CRON),
    });
    if (!dbApi.getRoutine(BACKUP_ROUTINE_ID)) {
      throw new Error('backup routine vanished post-insert');
    }
  }
  mkdirSync(backupFolder(), { recursive: true });
  return backupStatus();
}

/**
 * Marker of the one-time default (TODO #476): once set, the boot never touches
 * the backup routine again. That is what tells "never configured" from "the
 * user turned it off": a routine row disabled, or deleted, after the marker
 * stays as the user left it.
 */
export const BACKUP_DEFAULT_KEY = 'backup.default_on.applied_at';

/**
 * The backup is on by default, on new installs as on existing ones. Runs at
 * every boot of the routines module and acts once: no routine row yet → it is
 * created enabled; a row already there (enabled or disabled by someone) is
 * left alone. A failure leaves the marker unset, so the next boot retries.
 */
export function applyBackupDefault(): 'created' | 'kept' | 'already' {
  if (dbApi.getAllSettings()[BACKUP_DEFAULT_KEY]) return 'already';
  const outcome = dbApi.getRoutine(BACKUP_ROUTINE_ID) ? 'kept' : 'created';
  if (outcome === 'created') enableBackupRoutine();
  dbApi.setSetting(BACKUP_DEFAULT_KEY, String(Date.now()));
  return outcome;
}

/**
 * Archive under `backupFolder()`, by default `$TIMON_HOME/backups/` (never a test's real `~/.timon`:
 * `TIMON_HOME` is the process's). Secrets excluded, like `timon export`.
 */
function backupInChild(when: number, occurrence: number | null, replace = false): Promise<BackupReply> {
  const request: BackupRequest = { dir: backupFolder(), when, occurrence, retention: backupRetention(), tarPin: config().host.binaries.tar ?? null, replace };
  const sourceMode = import.meta.url.endsWith('.ts');
  return new Promise((accept, reject) => {
    const child = fork(new URL(sourceMode ? './backup-worker.ts' : './backup-worker.js', import.meta.url), [], {
      execPath: process.execPath,
      execArgv: sourceMode ? ['--import', 'tsx'] : [],
      env: { ...process.env, TIMON_HOME: resolve(TIMON_HOME) },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    let reply: BackupReply | undefined;
    child.once('message', (message: BackupReply) => { reply = message; });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0 && reply) accept(reply);
      else reject(new Error(`Backup worker exited without proof (${signal ?? code})`));
    });
    child.send(request, (err) => { if (err) reject(err); });
  });
}

function backupError(reply: { message: string; space?: { needed: number; free: number } }): Error {
  return reply.space ? new BackupSpaceError(reply.space.needed, reply.space.free, backupFolder()) : new Error(reply.message);
}

/** `replace`: a second run on one day replaces that day's archive instead of being refused. */
export async function runNightlyBackup(when = new Date(), opts: { replace?: boolean } = {}): Promise<ExportResult> {
  const reply = await backupInChild(when.getTime(), null, opts.replace);
  if (reply.state === 'verified' && reply.result) {
    noteBackupSuccess();
    return reply.result;
  }
  if (reply.state === 'failed' || reply.state === 'blocked') {
    const err = backupError(reply);
    if (reply.state === 'failed') noteBackupFailure(err);
    throw err;
  }
  throw new Error(reply.state === 'busy' ? 'Backup already running' : 'Backup worker did not return an export result');
}

let backupReserved = false;

function giveUpBackupOccurrence(occurrence: number, err: unknown, attempts: number): void {
  try {
    db.transaction(() => {
      const current = dbApi.getRoutine(BACKUP_ROUTINE_ID);
      if (current?.enabled !== 1 || current.next_run_at !== occurrence) return;
      let nextAt: number;
      try { nextAt = nextRunFromCron(current.cron_expr); }
      catch { nextAt = Date.now() + 60_000; }
      recordDelivery({ triggerId: BACKUP_ROUTINE_ID, status: 'error', reason: (err as Error).message });
      // Not a successful run: last_run_at keeps the last good backup.
      dbApi.updateRoutine(BACKUP_ROUTINE_ID, { next_run_at: nextAt });
    }).immediate();
  } catch (closeErr) {
    console.error(`[routines] backup occurrence not closed: ${(closeErr as Error).message}`);
  }
  noteBackupFailure(err);
  noteBackupGivenUp(err, attempts);
}

async function tickBackup(occurrence: number): Promise<void> {
  if (backupReserved) return;
  if (backupRetry?.occurrence === occurrence && Date.now() < backupRetry.retryAt) return;
  backupReserved = true;
  try {
    const reply = await backupInChild(Date.now(), occurrence);
    if (reply.state === 'busy') return;
    if (reply.state === 'blocked') throw backupError(reply);
    const committed = db.transaction(() => {
      const current = dbApi.getRoutine(BACKUP_ROUTINE_ID);
      if (current?.enabled !== 1 || current.next_run_at !== occurrence) return false;
      let nextAt: number;
      try { nextAt = nextRunFromCron(current.cron_expr); }
      catch { nextAt = Date.now() + 60_000; }
      if (reply.state === 'failed') {
        recordDelivery({ triggerId: BACKUP_ROUTINE_ID, status: 'error', reason: reply.message });
        // A failed export isn't a new successful run.
        dbApi.updateRoutine(BACKUP_ROUTINE_ID, { next_run_at: nextAt });
      } else if (reply.state === 'verified' && reply.occurrence === occurrence) {
        recordDelivery({ triggerId: BACKUP_ROUTINE_ID, status: 'received',
          deliveryKey: `backup:${BACKUP_ROUTINE_ID}:${occurrence}`,
          reason: `backup ${reply.recovered ? 'recovered ' : ''}${reply.bytes} bytes` });
        dbApi.markRoutineRun(BACKUP_ROUTINE_ID, reply.startedAt, nextAt);
      } else {
        throw new Error('Backup worker returned no proof for this occurrence');
      }
      return true;
    }).immediate();
    if (!committed) return;
    backupRetry = null;
    if (reply.state === 'failed') {
      noteBackupFailure(backupError(reply));
      console.error(`[routines] backup failed: ${reply.message}`);
    } else if (reply.state === 'verified') {
      noteBackupSuccess();
      console.log(`[routines] backup ${reply.recovered ? 'recovered ' : ''}${reply.out} (${reply.bytes} octets)`);
    }
  } catch (err) {
    // A lost worker, invalid proof, or failed SQL commit leaves the occurrence
    // due, but not forever: back off, and after a few attempts close it until
    // the next scheduled run, with one alert.
    const attempts = (backupRetry?.occurrence === occurrence ? backupRetry.attempts : 0) + 1;
    if (attempts < BACKUP_MAX_ATTEMPTS) {
      const wait = backupBackoffMs(attempts);
      backupRetry = { occurrence, attempts, retryAt: Date.now() + wait };
      console.error(`[routines] backup not confirmed (attempt ${attempts}/${BACKUP_MAX_ATTEMPTS}, retry in ${Math.round(wait / 1000)}s): ${(err as Error).message}`);
    } else {
      backupRetry = null;
      console.error(`[routines] backup not confirmed, giving up until the next scheduled run (${attempts} attempts): ${(err as Error).message}`);
      giveUpBackupOccurrence(occurrence, err, attempts);
    }
  } finally {
    backupReserved = false;
  }
}

function nextAtAfter(r: RoutineRow, now: number): number {
  try { return nextRunFromCron(r.cron_expr); }
  catch { return now + 60_000; }
}

/**
 * One due occurrence: reservation key is routine id + due time. The task (or
 * backup) and the advance of next_run_at commit together so a crash neither
 * loses nor doubles the run; two ticks cannot both fire the same due.
 */
function fireDueRoutine(r: RoutineRow, dueAt: number, now: number, inject?: () => void): void {
  // Nightly backup must NOT use a reservation: a crash mid-export must run
  // again at the next start (pre-P04 behaviour). It never comes through here:
  // `tickBackup` runs it in its worker and leaves the occurrence due until the
  // export is proven. Ordinary routines stay reserved.
  if (r.id === BACKUP_ROUTINE_ID) throw new Error('the backup routine runs through tickBackup, never a reservation');

  const owner = ownerFromUserId(r.owner_user_id);
  const key = `${r.id}:${dueAt}`;
  const fingerprint = spawnRequestFingerprint({
    agent: r.agent_name,
    mission: r.prompt,
    // Routine-specific stamps live in source_meta so the shared hasher accepts them.
    source_meta: { routine_id: r.id, due_at: dueAt },
  });

  if (r.owner_user_id?.startsWith(PLUGIN_OWNER_PREFIX)) {
    assertSpawnAllowed(r.owner_user_id.slice(PLUGIN_OWNER_PREFIX.length), now, 'ctx.routines');
  }

  db.transaction(() => {
    const reserved = reserveIdempotent({ scope: 'routine', owner, key, fingerprint });
    if (reserved.kind === 'replay' || reserved.kind === 'in_progress' || reserved.kind === 'ambiguous') {
      if (dbApi.getRoutine(r.id)?.next_run_at === dueAt) {
        dbApi.markRoutineRun(r.id, now, nextAtAfter(r, now));
      }
      return;
    }
    if (reserved.kind === 'fingerprint_conflict') {
      throw new Error('routine idempotency fingerprint conflict');
    }
    if (reserved.kind === 'unavailable') {
      throw new Error(reserved.message);
    }
    inject?.();
    const taskId = randomUUID();
    dbApi.createTask(taskId, r.name, r.agent_name, {
      description: r.prompt,
      type: r.task_type,
      priority: 3,
      ownerUserId: r.owner_user_id,
      ...routineTaskExtras(r),
    });
    dbApi.setTaskRoutine(taskId, r.id);
    dbApi.markRoutineRun(r.id, now, nextAtAfter(r, now));
    completeIdempotent({ scope: 'routine', owner, key, missionId: taskId });
    console.log(`[routines] ${r.id} (${r.name}) → task ${taskId}`);
    recordDelivery({ triggerId: r.id, status: 'received', result: [{ type: 'task', ok: true, id: taskId }] });
  })();
}

/**
 * Test helper: run one due stamp through the same atomic path as the tick,
 * with an optional injection point inside the transaction (before the task).
 */
export async function runRoutineDueTickForTests(
  routineId: string,
  dueAt: number,
  inject?: () => void,
): Promise<void> {
  const r = dbApi.getRoutine(routineId);
  if (!r) throw new Error(`routine not found: ${routineId}`);
  if (r.id === BACKUP_ROUTINE_ID) {
    inject?.();
    await tickBackup(dueAt);
    return;
  }
  fireDueRoutine(r, dueAt, Date.now(), inject);
}

/**
 * Tick: for each due routine, creates a Kanban task and moves
 * next_run_at to the next occurrence of the cron. Non-fatal on an individual
 * error: log and carry on with the others.
 *
 * The backup routine opens NO task: the export runs here.
 */
export async function tickRoutines(): Promise<void> {
  const due = dbApi.listDueRoutines();
  await Promise.all(due.map(async (r) => {
    if (r.id === BACKUP_ROUTINE_ID) {
      if (r.next_run_at !== null && Number.isSafeInteger(r.next_run_at)) await tickBackup(r.next_run_at);
      return;
    }
    const now = Date.now();
    const dueAt = r.next_run_at;
    if (dueAt === null) return;
    try {
      fireDueRoutine(r, dueAt, now);
    } catch (err) {
      console.error(`[routines] tick failed for ${r.id}:`, (err as Error).message);
      recordDelivery({ triggerId: r.id, status: 'error', reason: (err as Error).message });
      // Move next_run_at forward anyway so as not to loop on the same
      // broken routine on every tick (30s).
      try {
        dbApi.markRoutineRun(r.id, now, nextAtAfter(r, now));
      } catch { /* */ }
    }
  }));
}

/**
 * Installs seeded before the backup routine had an English name still show the
 * old one. Renamed once, and only while it is the seeded name: a name the user
 * chose stays.
 */
export function renameLegacyBackupRoutine(): boolean {
  const row = dbApi.getRoutine(BACKUP_ROUTINE_ID);
  if (row?.name !== LEGACY_BACKUP_NAME) return false;
  dbApi.updateRoutine(BACKUP_ROUTINE_ID, { name: BACKUP_NAME });
  return true;
}

export function startRoutines(): () => void {
  try {
    renameLegacyBackupRoutine();
  } catch (err) {
    console.warn(`[routines] backup routine not renamed: ${(err as Error).message}`);
  }
  try {
    if (applyBackupDefault() === 'created') console.log('[routines] nightly backup enabled by default (03:30)');
  } catch (err) {
    console.warn(`[routines] default backup not enabled: ${(err as Error).message}`);
  }
  // Catches up NULL next_run_at from a migration from an old version,
  // or routines created without next_run_at (odd cases).
  for (const r of dbApi.listRoutines()) {
    if (r.enabled === 1 && r.next_run_at === null) {
      try {
        const nextAt = nextRunFromCron(r.cron_expr);
        dbApi.markRoutineRun(r.id, r.last_run_at ?? Date.now(), nextAt);
      } catch (err) {
        console.warn(`[routines] invalid cron for ${r.id}: ${(err as Error).message}`);
      }
    }
  }
  // First tick immediately, then the interval.
  tickRoutines().catch((err) => console.error('[routines] initial tick error:', err));
  const timer = setInterval(() => {
    tickRoutines().catch((err) => console.error('[routines] tick error:', err));
  }, TICK_INTERVAL_MS);
  console.log(`[routines] started (interval=${TICK_INTERVAL_MS}ms)`);
  return () => clearInterval(timer);
}
