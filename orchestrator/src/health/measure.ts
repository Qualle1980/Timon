/**
 * Where the health list's figures come from. Files and folders are read asynchronously (a sleeping or unplugged
 * drive may take seconds to answer); no process is started and no drive is searched.
 */
import { readdir, readFile, stat, statfs } from 'node:fs/promises';
import { freemem } from 'node:os';
import { join, parse } from 'node:path';
import { listAgents } from '../agent.js';
import { getBackendAccount } from '../backends/accounts.js';
import { splitBackendInstance } from '../backends/instance-id.js';
import { installedProfiles, providerDeclaresSignIn } from '../backends/registry.js';
import { providerSignedIn } from '../backends/sign-in-state.js';
import { BACKUP_ARCHIVE_RE, backupsDir } from '../backup-archives.js';
import { db, dbApi } from '../db.js';
import { mainAgentName } from '../main-agent.js';
import { TIMON_HOME } from '../paths.js';
import { BACKUP_ROUTINE_ID, backupFolder } from '../routines.js';
import { workdayEndConfigured } from '../workday-end.js';
import type { BackupFacts, RestartBrake, SignInFact } from './checks.js';

/** A clock that was set back, or a note from another time zone: its own date is not to be trusted. */
const FUTURE_SLACK_MS = 5 * 60_000;

/**
 * The note of an outside launcher that gave up restarting (`<home>/tmp/restart-brake.json`:
 * `{ at, restarts, windowMinutes }`). The note existing is the news: one that is damaged still counts, dated by its
 * file. Timon only reads it.
 */
export async function readRestartBrake(home: string, now: number): Promise<RestartBrake | null> {
  const file = join(home, 'tmp', 'restart-brake.json');
  let written: number;
  let text: string;
  try {
    written = (await stat(file)).mtimeMs;
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let at = written;
  let restarts: number | null = null;
  try {
    // Windows PowerShell writes a byte order mark, which `JSON.parse` refuses.
    const note = JSON.parse(text.replace(/^\uFEFF/, '')) as { at?: unknown; restarts?: unknown } | null;
    const stated = typeof note?.at === 'string' ? Date.parse(note.at) : NaN;
    if (Number.isFinite(stated) && stated <= now + FUTURE_SLACK_MS) at = stated;
    if (Number.isSafeInteger(note?.restarts) && (note!.restarts as number) > 0) restarts = note!.restarts as number;
  } catch { /* Half written or empty. */ }
  return { at: Math.min(at, now), restarts };
}

/** The drive the system runs on: full, it takes every program down with it. */
export function systemDrive(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return `${(env.SystemDrive ?? 'C:').slice(0, 2)}\\`;
  return parse(process.execPath).root || '/';
}

export async function readDisk(dir = systemDrive()): Promise<{ free: number; total: number }> {
  const s = await statfs(dir);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
}

/** Null on macOS: what it calls free leaves out everything it would hand back at once, so it is always low. */
export function readFreeMemory(platform: NodeJS.Platform = process.platform): number | null {
  return platform === 'darwin' ? null : freemem();
}

/** The day of the newest complete archive in `dir`, by its name: a copied file keeps its name, not its date. */
export async function newestBackup(dir: string, ownFolder: boolean): Promise<Pick<BackupFacts, 'reachable' | 'newest'>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    // Timon's own folder is made by the first backup; a chosen one that is gone is a drive that is not there.
    if (ownFolder && (err as NodeJS.ErrnoException).code === 'ENOENT') return { reachable: true, newest: null };
    return { reachable: false, newest: null };
  }
  for (const name of names.filter((n) => BACKUP_ARCHIVE_RE.test(n)).sort().reverse()) {
    const info = await stat(join(dir, name)).catch(() => null);
    if (!info?.isFile() || info.size === 0) continue;
    const [, y, m, d] = BACKUP_ARCHIVE_RE.exec(name)!;
    return { reachable: true, newest: new Date(Number(y), Number(m) - 1, Number(d), 12).getTime() };
  }
  return { reachable: true, newest: null };
}

export async function readBackup(): Promise<BackupFacts> {
  const by = workdayEndConfigured() ? 'workday' : dbApi.getRoutine(BACKUP_ROUTINE_ID)?.enabled === 1 ? 'night' : null;
  if (by === null) return { by, reachable: true, newest: null };
  const dir = backupFolder();
  return { by, ...(await newestBackup(dir, dir === backupsDir(TIMON_HOME))) };
}

/** An agent nobody ran for this long does not make its provider one "in use": the install ships agents as well. */
const IN_USE_MS = 14 * 86_400_000;
const ranLately = db.prepare('SELECT DISTINCT agent_name FROM missions WHERE started_at > ?');

/** The AI programs the General and the lately used agents work with. Asks no provider: the verdicts are kept elsewhere. */
export function readSignIns(now: number): Array<Omit<SignInFact, 'lasting'> & { id: string }> {
  const main = mainAgentName()?.toLowerCase() ?? null;
  const lately = new Set((ranLately.all(now - IN_USE_MS) as Array<{ agent_name: string }>).map((r) => r.agent_name.toLowerCase()));
  const used = new Map<string, boolean>();
  for (const agent of listAgents()) {
    const name = agent.name.toLowerCase();
    if (!agent.backend || (name !== main && !lately.has(name))) continue;
    used.set(agent.backend, used.get(agent.backend) === true || name === main);
  }
  return [...used].flatMap(([id, isMain]) => {
    const { backend, accountId } = splitBackendInstance(id);
    const label = installedProfiles().find((p) => p.id === backend)?.label ?? backend;
    if (accountId) {
      const account = getBackendAccount(accountId);
      return account ? [{ id, name: `${label} (${account.name})`, main: isMain, signedIn: account.status === 'active' }] : [];
    }
    // A provider on a key, or a local one, has no sign-in to lose.
    return providerDeclaresSignIn(backend) ? [{ id, name: label, main: isMain, signedIn: providerSignedIn(backend) }] : [];
  });
}
