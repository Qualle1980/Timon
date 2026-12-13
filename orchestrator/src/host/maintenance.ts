/**
 * Person-only maintenance helpers for the Windows live install: start a
 * scheduled live-update task, parse argv settings, and run one publish/merge
 * job at a time. Never a shell string; never logs tokens.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { constants as osConstants, setPriority } from 'node:os';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { getHost } from './index.js';
import { killProcessTree } from './kill-tree.js';
import { settingInt } from '../settings.js';

const MAX_LINES = 200;

/** Fallback when the setting cannot be read (same as the setting's default). */
export const MAINTENANCE_CHECK_TIMEOUT_MS = 45 * 60 * 1000;
/** Per-step limit for push, pr-create, merge dry-run and merge. */
export const MAINTENANCE_STEP_TIMEOUT_MS = 5 * 60 * 1000;

const PUBLISH_CHECK_TIMEOUT_SETTING = 'TIMON_PUBLISH_CHECK_TIMEOUT_MS';
const PUBLISH_CHECK_TIMEOUT_MIN_MS = 5 * 60 * 1000;
const PUBLISH_CHECK_TIMEOUT_MAX_MS = 120 * 60 * 1000;

/** Effective publish-check timeout: setting, clamped to 5–120 min, or a test override. */
export function publishCheckTimeoutMs(): number {
  if (checkTimeoutOverrideMs !== null) return checkTimeoutOverrideMs;
  let value: number;
  try { value = settingInt(PUBLISH_CHECK_TIMEOUT_SETTING); } catch { value = MAINTENANCE_CHECK_TIMEOUT_MS; }
  if (!Number.isFinite(value)) return MAINTENANCE_CHECK_TIMEOUT_MS;
  return Math.min(PUBLISH_CHECK_TIMEOUT_MAX_MS, Math.max(PUBLISH_CHECK_TIMEOUT_MIN_MS, Math.round(value)));
}

let checkTimeoutOverrideMs: number | null = null;
let stepTimeoutMs = MAINTENANCE_STEP_TIMEOUT_MS;

/** Absolute Windows worktree under `D:\wt\timon-…` (or any drive). */
export const TIMON_WORKTREE_PATH = /^[A-Za-z]:[\\/]wt[\\/]timon-[a-z0-9-]+$/;

export const LiveUpdateResultSchema = z.object({
  state: z.string().min(1),
  detail: z.string(),
  from: z.string(),
  to: z.string(),
  at: z.string(),
});

export type LiveUpdateResult = z.infer<typeof LiveUpdateResultSchema>;

export type MaintenanceJobKind = 'publish' | 'merge';
export type MaintenanceJobState = 'running' | 'ok' | 'failed';

export type MaintenanceJob = {
  readonly kind: MaintenanceJobKind;
  readonly state: MaintenanceJobState;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly exitCode: number | null;
  readonly lines: readonly string[];
};

type MutableJob = {
  kind: MaintenanceJobKind;
  state: MaintenanceJobState;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  lines: string[];
};

let latest: MutableJob | null = null;
let running = false;

/** JSON array of argv from a setting string; null when empty or invalid. */
export function parseArgvSetting(raw: string): string[] | null {
  const text = raw.trim();
  if (!text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  if (!parsed.every((item) => typeof item === 'string' && item.length > 0)) return null;
  return parsed as string[];
}

/** Last live-update result file; unreadable or invalid shape → null. */
export function readLiveUpdateResult(path: string): LiveUpdateResult | null {
  if (!path.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    const result = LiveUpdateResultSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * Starts a Windows scheduled task (`schtasks /Run /TN <name>`) through the host
 * adapter with an argument array. Does not wait for the task: it may stop this
 * daemon. Returns whether schtasks accepted the run.
 */
export async function runLiveUpdateTask(taskName: string): Promise<{ ok: boolean; detail: string }> {
  const host = getHost();
  const result = await host.execAsync('schtasks', ['/Run', '/TN', taskName], {
    windowsHide: true,
    timeout: 30_000,
  });
  if (result.code === 0) return { ok: true, detail: (result.stdout || result.stderr || 'started').trim().slice(0, 400) };
  return {
    ok: false,
    detail: (result.stderr || result.stdout || `schtasks exited ${result.code}`).trim().slice(0, 400),
  };
}

export function latestMaintenanceJob(): MaintenanceJob | null {
  return latest ? { ...latest, lines: [...latest.lines] } : null;
}

export function maintenanceJobBusy(): boolean {
  return running;
}

function pushLine(job: MutableJob, line: string): void {
  const clean = line.replace(/[^\x20-\x7e\t]/g, '?');
  if (!clean.trim()) return;
  job.lines.push(clean.slice(0, 2000));
  if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
}

/** Drop every variable whose name contains TOKEN or SECRET (case-insensitive). */
export function scrubMaintenanceEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (/TOKEN|SECRET/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

type RunArgvResult = { code: number | null; timedOut: boolean };

function attachLineBuffer(
  child: ChildProcess,
  job: MutableJob,
): void {
  let outBuf = '';
  let errBuf = '';
  const flush = (held: string, stream: 'out' | 'err', final: boolean): string => {
    const parts = held.split(/\r?\n/);
    const rest = final ? '' : (parts.pop() ?? '');
    for (const line of parts) {
      if (!line && !final) continue;
      pushLine(job, stream === 'err' ? `[err] ${line}` : line);
    }
    return rest;
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    if (latest !== job || job.state !== 'running') return;
    outBuf = flush(outBuf + chunk.toString('utf8'), 'out', false);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (latest !== job || job.state !== 'running') return;
    errBuf = flush(errBuf + chunk.toString('utf8'), 'err', false);
  });
  const endBuffers = () => {
    if (latest !== job || job.state !== 'running') return;
    if (outBuf) outBuf = flush(outBuf, 'out', true);
    if (errBuf) errBuf = flush(errBuf, 'err', true);
  };
  child.on('close', endBuffers);
  child.on('error', endBuffers);
}

function runArgv(
  argv: readonly string[],
  opts: { cwd?: string; lowPriority?: boolean; timeoutMs: number },
): Promise<RunArgvResult> {
  return new Promise((resolve) => {
    const [file, ...args] = argv;
    if (!file) {
      resolve({ code: 1, timedOut: false });
      return;
    }
    const job = latest;
    const child = spawn(file, args, {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: scrubMaintenanceEnv(process.env),
    });
    if (opts.lowPriority && child.pid != null) {
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
      } catch { /* Best effort: the job still runs. */ }
    }
    if (job && job.state === 'running') attachLineBuffer(child, job);

    let settled = false;
    let timedOut = false;
    const settle = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (job && job.state === 'running') {
        pushLine(job, `step timed out after ${opts.timeoutMs} ms`);
      }
      // Windows: taskkill /T /F /PID through the host layer (argument array).
      killProcessTree(child);
    }, opts.timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      if (job && job.state === 'running') pushLine(job, `failed to start: ${err.message}`);
      settle(1);
    });
    child.on('close', (code) => settle(timedOut ? 1 : code));
  });
}

async function finish(job: MutableJob, code: number | null): Promise<void> {
  job.exitCode = code;
  job.state = code === 0 ? 'ok' : 'failed';
  job.endedAt = new Date().toISOString();
  running = false;
}

/**
 * Background publish: optional check (low priority, worktree as last arg), then
 * publish argv + `push`, then publish argv + `pr-create`, cwd = worktree.
 * One job at a time; returns false when busy.
 */
export function startPublishJob(opts: {
  worktree: string;
  publishArgv: readonly string[];
  checkArgv: readonly string[] | null;
}): boolean {
  if (running) return false;
  if (!TIMON_WORKTREE_PATH.test(opts.worktree) || !isAbsolute(opts.worktree)) return false;
  try {
    if (!statSync(opts.worktree).isDirectory()) return false;
  } catch {
    return false;
  }
  if (!existsSync(opts.worktree)) return false;

  running = true;
  const job: MutableJob = {
    kind: 'publish',
    state: 'running',
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    lines: [],
  };
  latest = job;

  void (async () => {
    if (opts.checkArgv) {
      pushLine(job, `check: ${opts.checkArgv.join(' ')} ${opts.worktree}`);
      const check = await runArgv([...opts.checkArgv, opts.worktree], {
        cwd: opts.worktree, lowPriority: true, timeoutMs: publishCheckTimeoutMs(),
      });
      if (check.timedOut || check.code !== 0) {
        pushLine(job, check.timedOut ? 'check timed out' : `check exited ${check.code}`);
        await finish(job, check.code ?? 1);
        return;
      }
      pushLine(job, 'check ok');
    }
    pushLine(job, `push: ${opts.publishArgv.join(' ')} push`);
    const push = await runArgv([...opts.publishArgv, 'push'], { cwd: opts.worktree, timeoutMs: stepTimeoutMs });
    if (push.timedOut || push.code !== 0) {
      pushLine(job, push.timedOut ? 'push timed out' : `push exited ${push.code}`);
      await finish(job, push.code ?? 1);
      return;
    }
    pushLine(job, 'push ok');
    pushLine(job, `pr-create: ${opts.publishArgv.join(' ')} pr-create`);
    const pr = await runArgv([...opts.publishArgv, 'pr-create'], { cwd: opts.worktree, timeoutMs: stepTimeoutMs });
    if (pr.timedOut) pushLine(job, 'pr-create timed out');
    else if (pr.code !== 0) pushLine(job, `pr-create exited ${pr.code}`);
    else pushLine(job, 'pr-create ok');
    await finish(job, pr.code ?? 1);
  })();

  return true;
}

/**
 * Background merge: merge argv + `<pr> --dry-run`, then for real only if dry-run
 * exited 0. One job at a time; returns false when busy.
 */
export function startMergeJob(opts: {
  pr: number;
  mergeArgv: readonly string[];
}): boolean {
  if (running) return false;
  if (!Number.isInteger(opts.pr) || opts.pr < 1) return false;

  running = true;
  const job: MutableJob = {
    kind: 'merge',
    state: 'running',
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    lines: [],
  };
  latest = job;
  const pr = String(opts.pr);

  void (async () => {
    pushLine(job, `dry-run: ${opts.mergeArgv.join(' ')} ${pr} --dry-run`);
    const dry = await runArgv([...opts.mergeArgv, pr, '--dry-run'], { timeoutMs: stepTimeoutMs });
    if (dry.timedOut || dry.code !== 0) {
      pushLine(job, dry.timedOut ? 'dry-run timed out' : `dry-run exited ${dry.code}`);
      await finish(job, dry.code ?? 1);
      return;
    }
    pushLine(job, 'dry-run ok');
    pushLine(job, `merge: ${opts.mergeArgv.join(' ')} ${pr}`);
    const real = await runArgv([...opts.mergeArgv, pr], { timeoutMs: stepTimeoutMs });
    if (real.timedOut) pushLine(job, 'merge timed out');
    else if (real.code !== 0) pushLine(job, `merge exited ${real.code}`);
    else pushLine(job, 'merge ok');
    await finish(job, real.code ?? 1);
  })();

  return true;
}

/** Test-only: clear the in-memory job. */
export function resetMaintenanceJobsForTest(): void {
  latest = null;
  running = false;
}

/** Test-only: shorten per-step timeouts so a hung child fails quickly. */
export function setMaintenanceTimeoutsForTest(checkMs: number, stepMs: number): void {
  checkTimeoutOverrideMs = checkMs;
  stepTimeoutMs = stepMs;
}

/** Test-only: restore the production timeout constants. */
export function resetMaintenanceTimeoutsForTest(): void {
  checkTimeoutOverrideMs = null;
  stepTimeoutMs = MAINTENANCE_STEP_TIMEOUT_MS;
}
