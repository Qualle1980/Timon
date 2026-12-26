/**
 * The Windows job around every mission CLI (P16b slice 3): `confine()` of the
 * Windows host hands the CLI to timon-winfence (`native/timon-winfence`,
 * `host/windows-fence-binary.ts`), which runs it in an anonymous job object:
 * a stop ends the whole tree, even a grandchild whose parent is already gone
 * (`taskkill /T` alone misses it), the tree has a memory limit, a process
 * limit, and no process can break away.
 *
 * This is NOT a file fence. The mission still reads and writes everything its
 * account can: the fence state stays `unfenced`, the thread label `UNFENCED`,
 * and `TIMON_WINDOWS_UNATTENDED` decides as before (`launch-gate.ts`).
 *
 * Never a failed start because of the job: no launcher, a launcher that does
 * not answer, a command the launcher cannot start directly (a `cmd.exe` shim)
 * or a request the contract refuses all start the CLI as before, with one
 * warning line per cause and daemon life.
 *
 * The request names no environment variable: the launcher then hands the CLI
 * its own environment, the one the daemon spawned it with, so the mission's
 * secrets never sit in the request file. The file lives under
 * `TIMON_HOME/run/winfence`, which no mission reaches, and is removed once the
 * launch is over (`release`), or at the next daemon start.
 */
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IsolationTarget } from './isolation.js';
import { encodeWinfenceRun, normalizeWinPath, WinfenceContractError, type WinfenceRun } from './windows-fence-contract.js';
import type { WinfenceStatus } from './windows-fence-binary.js';

/** `host.isolation.windows` (`config/schema.ts`). */
export type WindowsJobSettings = {
  readonly job: boolean;
  /** null: a job without a memory limit. */
  readonly jobMemoryMb: number | null;
  readonly maxProcesses: number;
};

/** What `confine()` returns: the command to spawn, and what to call once its process is over. */
export type ConfinedCommand = { cmd: string; args: string[]; release?: () => void };

export interface WindowsJobDeps {
  /** Read at every launch: `host.isolation.windows.job: false` applies to the next one. */
  settings(): WindowsJobSettings;
  /** `winfenceStatus()`: not cached, a launcher altered meanwhile shows at the next launch. */
  status(): WinfenceStatus;
  timonHome(): string;
  /**
   * What the host would start for `cmd`: the program file (an npm shim already
   * turned into its runtime and script) and its arguments. Null when only
   * `cmd.exe` can start it, which the launcher does not do.
   */
  resolve(cmd: string, args: string[]): { file: string; args: string[] } | null;
  /** The long final spelling of a path (the wire refuses `JDOEXX~1`); the path itself when it cannot be read. */
  finalPath?(path: string): string;
  warn?(line: string): void;
}

/** How often the launcher reads the job's peak memory. */
export const WINDOWS_JOB_POLL_MS = 2000;

export function windowsJobRequestDir(timonHome: string): string {
  return join(timonHome, 'run', 'winfence');
}

export function windowsJobRequestFile(timonHome: string, unit: string): string {
  return join(windowsJobRequestDir(timonHome), `${unit}.request`);
}

const warned = new Set<string>();

export function resetWindowsJobForTest(): void {
  warned.clear();
  swept.clear();
}

function warnOnce(deps: WindowsJobDeps, cause: string): void {
  if (warned.has(cause)) return;
  warned.add(cause);
  (deps.warn ?? ((line: string) => console.warn(line)))(`[resources] mission launched without a Windows job: ${cause}`);
}

/** A request is read once, when the launcher starts: one an earlier daemon left is never read again. */
const swept = new Set<string>();

function sweepRequests(timonHome: string): void {
  if (swept.has(timonHome)) return;
  swept.add(timonHome);
  try {
    rmSync(windowsJobRequestDir(timonHome), { recursive: true, force: true });
  } catch (err) {
    console.warn(`[resources] stale Windows job requests left in place: ${(err as Error).message}`);
  }
}

function defaultFinalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** The request for one launch: mode `job`, no variable, breakaway refused. */
export function windowsJobRun(program: string, args: readonly string[], cwd: string, unit: string, settings: WindowsJobSettings): WinfenceRun {
  return {
    mode: 'job',
    requestId: unit.replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 128) || 'mission',
    program: normalizeWinPath(program),
    args: [...args],
    cwd: normalizeWinPath(cwd),
    env: {},
    rw: [],
    // Mode `job` sets no ACL: the root only satisfies the contract's cwd rule.
    ro: [normalizeWinPath(cwd)],
    capabilitySid: null,
    limits: {
      jobMemoryBytes: settings.jobMemoryMb === null ? null : settings.jobMemoryMb * 1024 * 1024,
      activeProcesses: settings.maxProcesses,
      killOnClose: true,
      allowBreakaway: false,
      killAtMemoryLimit: true,
      pollMs: WINDOWS_JOB_POLL_MS,
    },
  };
}

/** Wraps a mission command in the Windows job, or returns it unchanged with one warning. */
export function confineInWindowsJob(
  cmd: string,
  args: string[],
  unit: string,
  target: IsolationTarget | undefined,
  deps: WindowsJobDeps,
): ConfinedCommand {
  const unchanged: ConfinedCommand = { cmd, args };
  const settings = deps.settings();
  if (!settings.job) return unchanged;
  const status = deps.status();
  if (status.state !== 'ready') {
    warnOnce(deps, `${status.reason}${status.state === 'tampered' ? ' (the release looks altered)' : ''}`);
    return unchanged;
  }
  const direct = deps.resolve(cmd, args);
  if (!direct) {
    warnOnce(deps, `${cmd} starts only through cmd.exe, which the Windows job launcher does not run`);
    return unchanged;
  }
  const finalPath = deps.finalPath ?? defaultFinalPath;
  const timonHome = target?.timonHome ?? deps.timonHome();
  let bytes: Buffer;
  try {
    const run = windowsJobRun(finalPath(direct.file), direct.args, finalPath(target?.cwd ?? process.cwd()), unit, settings);
    bytes = encodeWinfenceRun(run, []);
  } catch (err) {
    if (!(err instanceof WinfenceContractError)) throw err;
    warnOnce(deps, `the launch cannot be written as a job request (${err.code})`);
    return unchanged;
  }
  const file = windowsJobRequestFile(timonHome, unit);
  try {
    sweepRequests(timonHome);
    mkdirSync(windowsJobRequestDir(timonHome), { recursive: true });
    writeFileSync(file, bytes, { mode: 0o600 });
  } catch (err) {
    warnOnce(deps, `the job request cannot be written (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`);
    return unchanged;
  }
  let released = false;
  return {
    cmd: status.binary,
    args: ['run', '--request', file],
    release: () => {
      if (released) return;
      released = true;
      try {
        rmSync(file, { force: true });
      } catch { /* swept at the next daemon start */ }
    },
  };
}
