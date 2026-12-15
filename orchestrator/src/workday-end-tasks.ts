/**
 * Windows scheduled-task helpers for the end-of-workday run.
 * State is read with numeric PowerShell fields so German schtasks text is never parsed.
 */
import { getHost } from './host/index.js';
import { runLiveUpdateTask } from './host/maintenance.js';

/** TaskState enum as int: Unknown=0, Disabled=1, Queued=2, Ready=3, Running=4. */
const STATE_QUEUED = 2;
const STATE_RUNNING = 4;

function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export type ScheduledTaskSnapshot = {
  state: number | null;
  lastRunTime: string | null;
  lastTaskResult: number | null;
};

/**
 * Language-independent snapshot via Get-ScheduledTask / Get-ScheduledTaskInfo.
 * Missing task → null fields with ok=false from the caller.
 */
export async function queryScheduledTask(taskName: string): Promise<{
  ok: boolean;
  detail: string;
  snap: ScheduledTaskSnapshot;
}> {
  const host = getHost();
  const name = psLiteral(taskName);
  const script = [
    `$ErrorActionPreference = 'Stop'`,
    `try {`,
    `  $t = Get-ScheduledTask -TaskName ${name} -TaskPath '\\' -ErrorAction Stop`,
    `  $i = Get-ScheduledTaskInfo -TaskName ${name} -TaskPath '\\'`,
    `  'state=' + [int]$t.State`,
    `  'LastRunTime=' + $(if ($i.LastRunTime) { $i.LastRunTime.ToString('s') } else { '' })`,
    `  'LastTaskResult=' + $i.LastTaskResult`,
    `  exit 0`,
    `} catch {`,
    `  [Console]::Error.WriteLine($_.Exception.Message)`,
    `  exit 1`,
    `}`,
  ].join('; ');
  const result = await host.execAsync('powershell', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
  ], { windowsHide: true, timeout: 30_000 });
  if (result.code !== 0) {
    return {
      ok: false,
      detail: (result.stderr || result.stdout || `query exited ${result.code}`).trim().slice(0, 400),
      snap: { state: null, lastRunTime: null, lastTaskResult: null },
    };
  }
  let state: number | null = null;
  let lastRunTime: string | null = null;
  let lastTaskResult: number | null = null;
  for (const line of (result.stdout || '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === 'state' && /^-?\d+$/.test(value)) state = Number(value);
    else if (key === 'LastRunTime') lastRunTime = value || null;
    else if (key === 'LastTaskResult' && /^-?\d+$/.test(value)) lastTaskResult = Number(value);
  }
  return { ok: true, detail: 'ok', snap: { state, lastRunTime, lastTaskResult } };
}

export async function startScheduledTask(taskName: string): Promise<{ ok: boolean; detail: string }> {
  return runLiveUpdateTask(taskName);
}

function stillBusy(state: number | null): boolean {
  return state === STATE_RUNNING || state === STATE_QUEUED;
}

/** A finished task ends well with result 0; a known other result is a failure, an unknown one is not held against it. */
function finishedOutcome(result: number | null): { ok: boolean; detail: string; timedOut: boolean } {
  if (result !== null && result !== 0) return { ok: false, detail: `failed (result ${result})`, timedOut: false };
  return { ok: true, detail: `finished (result ${result ?? 'unknown'})`, timedOut: false };
}

/**
 * Starts a task and waits until it is no longer Running/Queued, or until deadline.
 * Uses numeric State only. Poll interval is injectable for tests.
 */
export async function runScheduledTaskAndWait(
  taskName: string,
  opts: {
    deadlineAt: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    pollMs?: number;
    start?: typeof startScheduledTask;
    query?: typeof queryScheduledTask;
    cancelled?: () => boolean;
  },
): Promise<{ ok: boolean; detail: string; timedOut: boolean }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => { setTimeout(r, ms).unref?.(); }));
  const start = opts.start ?? startScheduledTask;
  const query = opts.query ?? queryScheduledTask;
  const pollMs = opts.pollMs ?? 2_000;

  const before = await query(taskName);
  if (!before.ok) return { ok: false, detail: before.detail || 'task not found', timedOut: false };

  const started = await start(taskName);
  if (!started.ok) return { ok: false, detail: started.detail, timedOut: false };

  const beforeRun = before.snap.lastRunTime;
  let sawBusy = false;
  while (now() < opts.deadlineAt) {
    if (opts.cancelled?.()) return { ok: false, detail: 'cancelled', timedOut: false };
    const cur = await query(taskName);
    if (!cur.ok) return { ok: false, detail: cur.detail, timedOut: false };
    if (stillBusy(cur.snap.state)) {
      sawBusy = true;
    } else if (sawBusy) {
      return finishedOutcome(cur.snap.lastTaskResult);
    }
    // Quick tasks may finish before we observe Running: a newer LastRunTime while Ready is enough.
    if (
      !stillBusy(cur.snap.state)
      && cur.snap.lastRunTime
      && cur.snap.lastRunTime !== beforeRun
    ) {
      return finishedOutcome(cur.snap.lastTaskResult);
    }
    await sleep(Math.min(pollMs, Math.max(50, opts.deadlineAt - now())));
  }
  return { ok: false, detail: 'scheduled task still running at step limit', timedOut: true };
}
