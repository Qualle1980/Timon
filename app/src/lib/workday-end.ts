/**
 * Client shapes and pure display logic for the end-of-workday (Feierabend) UI.
 */

export type WorkdayStepId = 'missions' | 'judge' | 'cleanup' | 'cli-update' | 'note-links' | 'memory' | 'dream' | 'backup';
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

/** A known reason: its locale key under `maintenance.workdayEnd.reasons` and the numbers in its sentence. */
export type StepReason = { key: string; vars: Record<string, number> };

/**
 * The sentences of the two thinking steps (`orchestrator/src/evening-thinking.ts`). Their detail joins several
 * with "; ", so each one is mapped on its own. The names after the pattern give the numbers it captures.
 */
const THINKING_REASONS: ReadonlyArray<readonly [RegExp, string, readonly string[]]> = [
  [/^already running, started by its own timer$/, 'thinkingBusy', []],
  [/^switched off \(TIMON_MEMORY_SYNTH_ENABLED\)$/, 'memoryOff', []],
  [/^switched off \(TIMON_DREAM_ENABLED/, 'dreamOff', []],
  [/^no new facts$/, 'memoryNoFacts', []],
  [/^too few new facts$/, 'memoryTooFew', []],
  [/^not allowed \(memory_synth/, 'memoryNotAllowed', []],
  [/^not allowed for the rest \(memory_synth/, 'memoryNotAllowedRest', []],
  [/^all (\d+) call\(s\) failed$/, 'memoryAllFailed', ['calls']],
  [/^(\d+) proposal\(s\) for (\d+) project\(s\)$/, 'memoryProposals', ['proposals', 'projects']],
  [/^nothing to propose after (\d+) call\(s\)$/, 'memoryNothing', ['calls']],
  [/^(\d+) of (\d+) call\(s\) failed$/, 'memorySomeFailed', ['failed', 'calls']],
  [/^time limit reached before the first call$/, 'timeLimitFirst', []],
  [/^time limit reached$/, 'thinkingTimeLimit', []],
  [/^nothing to think about$/, 'dreamNothing', []],
  [/^improve: not allowed/, 'dreamImproveNotAllowed', []],
  [/^improve: no recent work$/, 'dreamNoRecentWork', []],
  [/^improve: all (\d+) call\(s\) failed$/, 'dreamImproveFailed', ['calls']],
  [/^improve: (\d+) proposal\(s\) for (\d+) project\(s\)$/, 'dreamImproveProposals', ['proposals', 'projects']],
  [/^improve: nothing new after (\d+) call\(s\)$/, 'dreamImproveNothing', ['calls']],
  [/^improve: (\d+) of (\d+) call\(s\) failed$/, 'dreamImproveSomeFailed', ['failed', 'calls']],
  [/^improve: projects chosen by work of the last 7 days$/, 'dreamByRecentWork', []],
  [/^opportunity: not allowed/, 'dreamOpportunityNotAllowed', []],
  [/^opportunity: skipped, no objectives and no ideas to go on$/, 'dreamOpportunitySkipped', []],
  [/^opportunity: switched off/, 'dreamOpportunityOff', []],
  [/^opportunity: the call failed$/, 'dreamOpportunityFailed', []],
  [/^opportunity: (\d+) proposal\(s\)$/, 'dreamOpportunityProposals', ['proposals']],
  [/^opportunity: nothing new$/, 'dreamOpportunityNothing', []],
];

function thinkingReason(sentence: string): StepReason | null {
  for (const [pattern, key, names] of THINKING_REASONS) {
    const match = pattern.exec(sentence);
    if (match) return { key, vars: Object.fromEntries(names.map((name, i) => [name, Number(match[i + 1])])) };
  }
  return null;
}

function generalReasonKey(text: string): string | null {
  for (const [pattern, key] of REASONS) if (pattern.test(text)) return key;
  return null;
}

/**
 * Every known reason a step's detail holds, in order. The thinking steps tell several things in one detail
 * (joined with "; "), each mapped on its own; a sentence not known is left out, the daemon's wording is only a hint.
 */
export function stepReasons(step: WorkdayStep): StepReason[] {
  if (step.id !== 'memory' && step.id !== 'dream') {
    const key = generalReasonKey(step.detail);
    return key ? [{ key, vars: {} }] : [];
  }
  const out: StepReason[] = [];
  for (const sentence of step.detail.split('; ')) {
    const known = thinkingReason(sentence);
    if (known) { out.push(known); continue; }
    const key = generalReasonKey(sentence);
    if (key) out.push({ key, vars: {} });
  }
  return out;
}

/** Short reason key for a step's detail, or null when the detail is not one we know. */
export function stepReasonKey(step: WorkdayStep): string | null {
  return stepReasons(step)[0]?.key ?? null;
}
