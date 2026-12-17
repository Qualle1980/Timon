/**
 * Client shapes and pure display logic for the end-of-workday (Feierabend) UI.
 */

export type WorkdayStepId = 'missions' | 'judge' | 'cleanup' | 'cli-update' | 'note-links' | 'backup';
export type WorkdayStepState = 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'timeout';
export type WorkdayRunState = 'running' | 'ready' | 'cancelled' | 'interrupted';

export type WorkdayStep = {
  id: WorkdayStepId;
  state: WorkdayStepState;
  startedAt: string | null;
  endedAt: string | null;
  detail: string;
  done: number | null;
  total: number | null;
};

export type WorkdayRun = {
  id: string;
  state: WorkdayRunState;
  probe: boolean;
  startedAt: string;
  endedAt: string | null;
  deadlineAt: string;
  steps: WorkdayStep[];
  reportDismissed: boolean;
};

export type WorkdayGuardState = {
  runId: string;
  state: 'watching' | 'countdown' | 'cancelled' | 'off';
  shutdownAt: string | null;
  reason: string;
  at: string;
};

export type WorkdayEndStatus = {
  configured: boolean;
  guardTask: string | null;
  cliUpdateTask: string | null;
  hold: boolean;
  current: WorkdayRun | null;
  last: WorkdayRun | null;
  guard: WorkdayGuardState | null;
  contract: { runId: string; state: string; probe: boolean; step: string | null; updatedAt: string; deadlineAt: string } | null;
  /** True while a cancel still does something: the active run, or a guard still counting for an earlier one. */
  cancellable?: boolean;
};

const FAIL_STATES = new Set<WorkdayStepState>(['failed', 'timeout']);
const DONE_STATES = new Set<WorkdayStepState>(['done', 'skipped']);

/** Failed steps first (backup failed at the very top), then the done ones. */
export function orderReportSteps(steps: readonly WorkdayStep[]): WorkdayStep[] {
  const failed = steps.filter((s) => FAIL_STATES.has(s.state));
  const backupFail = failed.filter((s) => s.id === 'backup');
  const otherFail = failed.filter((s) => s.id !== 'backup');
  const done = steps.filter((s) => DONE_STATES.has(s.state));
  return [...backupFail, ...otherFail, ...done];
}

/** Whether the morning card should show for this finished run. */
export function shouldShowMorningReport(run: WorkdayRun | null | undefined, nowMs: number = Date.now()): boolean {
  if (!run || run.reportDismissed) return false;
  if (run.state === 'running') return false;
  // A cancelled run was stopped on purpose: it needs no report.
  if (run.state !== 'ready' && run.state !== 'interrupted') return false;
  // Show after the run ended (morning or later the same night once ready is past).
  const ended = run.endedAt ? Date.parse(run.endedAt) : NaN;
  if (!Number.isFinite(ended)) return false;
  // Hide while the guard is still in countdown for this run.
  return ended <= nowMs;
}

/** The day a run was started, as seen from now on this computer's calendar. */
export function reportDay(run: WorkdayRun, nowMs: number = Date.now()): 'today' | 'yesterday' | 'earlier' {
  const started = new Date(run.startedAt);
  const now = new Date(nowMs);
  // Calendar days, not 24-hour steps: 23:50 is yesterday ten minutes later, and a clock change moves no day.
  if (started.toDateString() === now.toDateString()) return 'today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return started.toDateString() === yesterday.toDateString() ? 'yesterday' : 'earlier';
}

export function runDurationMs(run: WorkdayRun): number | null {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

export function formatDuration(ms: number): { minutes: number; seconds: number } {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  return { minutes: Math.floor(totalSec / 60), seconds: totalSec % 60 };
}

/** Countdown seconds from the guard's shutdownAt, floored at 0. */
export function countdownSeconds(shutdownAt: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (!shutdownAt) return null;
  const at = Date.parse(shutdownAt);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/** "5 von 12" style progress when both counts exist. */
export function stepCountLabel(step: WorkdayStep): { done: number; total: number } | null {
  if (step.done == null || step.total == null) return null;
  return { done: step.done, total: step.total };
}

export function isActiveRun(run: WorkdayRun | null | undefined): boolean {
  return !!run && (run.state === 'running' || run.state === 'ready');
}

/** The run the panel shows: the one this daemon drives, else an earlier one whose guard still counts down. */
export function panelRun(status: WorkdayEndStatus | null | undefined): WorkdayRun | null {
  if (!status) return null;
  if (isActiveRun(status.current)) return status.current;
  return status.cancellable && status.last ? status.last : null;
}

/** Locale keys (under `maintenance.workdayEnd.reasons`) for the daemon's English step details we know. */
const REASONS: ReadonlyArray<[RegExp, string]> = [
  [/TIMON_EVALUATION_ENABLED|evaluation_judge is not in/, 'judgeOff'],
  [/^nothing to judge/, 'nothingToJudge'],
  [/^daily limit of model opinions reached/, 'judgeLimit'],
  [/TIMON_WORKDAY_CLI_UPDATE_TASK is empty/, 'updateTaskNotSet'],
  [/interrupted by daemon restart/, 'interrupted'],
  [/^cancelled$/, 'cancelled'],
  [/time is kept for the backup/, 'keptForBackup'],
  [/2-hour limit/, 'runLimit'],
];

/** Short reason key for a step's detail, or null when the detail is not one we know. */
export function stepReasonKey(step: WorkdayStep): string | null {
  for (const [pattern, key] of REASONS) if (pattern.test(step.detail)) return key;
  return null;
}
