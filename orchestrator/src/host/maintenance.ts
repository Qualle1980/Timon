/**
 * Person-only maintenance helpers for the Windows live install: start a
 * scheduled live-update task, parse argv settings, and run one publish/merge
 * job at a time. Never a shell string; never logs tokens.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { constants as osConstants, setPriority } from 'node:os';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { getHost } from './index.js';

const MAX_LINES = 200;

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

function runArgv(
  argv: readonly string[],
  opts: { cwd?: string; lowPriority?: boolean },
): Promise<{ code: number | null }> {
  return new Promise((resolve) => {
    const [file, ...args] = argv;
    if (!file) {
      resolve({ code: 1 });
      return;
    }
    const child = spawn(file, args, {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    if (opts.lowPriority && child.pid != null) {
      try {
        setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
      } catch { /* Best effort: the job still runs. */ }
    }
    const onChunk = (chunk: Buffer, stream: 'out' | 'err'): void => {
      if (!latest || latest.state !== 'running') return;
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        pushLine(latest, stream === 'err' ? `[err] ${line}` : line);
      }
    };
    child.stdout?.on('data', (c: Buffer) => onChunk(c, 'out'));
    child.stderr?.on('data', (c: Buffer) => onChunk(c, 'err'));
    child.on('error', (err) => {
      if (latest && latest.state === 'running') pushLine(latest, `failed to start: ${err.message}`);
      resolve({ code: 1 });
    });
    child.on('close', (code) => resolve({ code }));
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
      const check = await runArgv([...opts.checkArgv, opts.worktree], { cwd: opts.worktree, lowPriority: true });
      if (check.code !== 0) {
        pushLine(job, `check exited ${check.code}`);
        await finish(job, check.code);
        return;
      }
      pushLine(job, 'check ok');
    }
    pushLine(job, `push: ${opts.publishArgv.join(' ')} push`);
    const push = await runArgv([...opts.publishArgv, 'push'], { cwd: opts.worktree });
    if (push.code !== 0) {
      pushLine(job, `push exited ${push.code}`);
      await finish(job, push.code);
      return;
    }
    pushLine(job, 'push ok');
    pushLine(job, `pr-create: ${opts.publishArgv.join(' ')} pr-create`);
    const pr = await runArgv([...opts.publishArgv, 'pr-create'], { cwd: opts.worktree });
    if (pr.code !== 0) pushLine(job, `pr-create exited ${pr.code}`);
    else pushLine(job, 'pr-create ok');
    await finish(job, pr.code);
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
    const dry = await runArgv([...opts.mergeArgv, pr, '--dry-run'], {});
    if (dry.code !== 0) {
      pushLine(job, `dry-run exited ${dry.code}`);
      await finish(job, dry.code);
      return;
    }
    pushLine(job, 'dry-run ok');
    pushLine(job, `merge: ${opts.mergeArgv.join(' ')} ${pr}`);
    const real = await runArgv([...opts.mergeArgv, pr], {});
    if (real.code !== 0) pushLine(job, `merge exited ${real.code}`);
    else pushLine(job, 'merge ok');
    await finish(job, real.code);
  })();

  return true;
}

/** Test-only: clear the in-memory job. */
export function resetMaintenanceJobsForTest(): void {
  latest = null;
  running = false;
}
