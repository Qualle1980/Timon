/**
 * L1 adaptive admission: the system commit share on Windows.
 *
 * Node has no API for the commit charge, so this asks the OS with ONE fixed
 * command, at low frequency, without a window and with a timeout, and caches
 * the answer. A caller reads the cache synchronously; a stale cache starts a
 * refresh in the background. Any failure is "unknown" (null), never 0 %:
 * an unknown commit share blocks nothing on its own but stays visible.
 *
 * Linux and macOS: unknown (the free-RAM floor and loadavg cover them).
 */
import { getHost } from './index.js';
import type { ExecOpts, ExecResult } from './types.js';

/** The only command this module runs (launch inventory class S: fixed arguments). */
export const COMMIT_CHARGE_ARGS = [
  '-NoProfile',
  '-Command',
  'Get-CimInstance Win32_OperatingSystem | Select TotalVirtualMemorySize,FreeVirtualMemory | ConvertTo-Json',
] as const;

/** Fast enough for admission, slow enough that a PowerShell start every tick never adds load. */
export const COMMIT_SAMPLE_INTERVAL_MS = 30_000;
const COMMIT_TIMEOUT_MS = 10_000;

/** `Win32_OperatingSystem` answers in KB; returns the used share in percent, or null. */
export function parseCommitCharge(stdout: string): number | null {
  let parsed: unknown;
  try { parsed = JSON.parse(stdout); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const row = parsed as Record<string, unknown>;
  // Only real numbers: `Number(null)` is 0 free and would read as a full commit limit.
  const total = row.TotalVirtualMemorySize;
  const free = row.FreeVirtualMemory;
  if (typeof total !== 'number' || typeof free !== 'number') return null;
  if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0 || free < 0 || free > total) return null;
  return Math.round(((total - free) / total) * 1000) / 10;
}

export type CommitSampler = {
  /** The cached share (null = unknown); starts a refresh when the cache is stale. */
  read(): number | null;
  /** Resolves when the refresh in flight (if any) has settled: tests only. */
  refreshing(): Promise<void>;
};

export function createCommitSampler(deps: {
  platform: NodeJS.Platform;
  exec: (name: string, args: string[], opts: ExecOpts) => Promise<ExecResult>;
  now?: () => number;
  intervalMs?: number;
}): CommitSampler {
  const now = deps.now ?? Date.now;
  const interval = deps.intervalMs ?? COMMIT_SAMPLE_INTERVAL_MS;
  let value: number | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<void> | null = null;

  const refresh = (): void => {
    lastAttempt = now();
    inFlight = deps.exec('powershell', [...COMMIT_CHARGE_ARGS], { timeout: COMMIT_TIMEOUT_MS, windowsHide: true })
      .then((r) => { value = r.code === 0 && !r.timedOut ? parseCommitCharge(r.stdout) : null; })
      .catch(() => { value = null; })
      .finally(() => { inFlight = null; });
  };

  return {
    read() {
      if (deps.platform !== 'win32') return null;
      if (!inFlight && now() - lastAttempt >= interval) refresh();
      return value;
    },
    refreshing() {
      return inFlight ?? Promise.resolve();
    },
  };
}

let shared: CommitSampler | null = null;

/** This machine's commit share in percent, or null (unknown, other OS, not read yet). */
export function commitChargePct(): number | null {
  shared ??= createCommitSampler({ platform: process.platform, exec: (name, args, opts) => getHost().execAsync(name, args, opts) });
  return shared.read();
}
