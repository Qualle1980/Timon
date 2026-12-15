/**
 * End-of-workday run (German UI: Feierabend): one button, ordered background
 * steps, guard contract file. Never issues a shutdown or power-off command.
 *
 * Judge progress: `JudgeProgressCallback` is accepted on the deps shape for
 * future wiring into judgeFinishedJobs; this module leaves it unwired.
 */
import { existsSync, statSync } from 'node:fs';
import { backgroundCallStillAllowed } from './background-model-calls.js';
import { db, dbApi } from './db.js';
import { evaluationEnabled, judgeFinishedJobs } from './evaluation.js';
import { reviewWaitingLessons } from './evaluation-lessons.js';
import { runHourlyMissionPurge } from './plugins-bundled/missions/purge.js';
import {
  BACKUP_ROUTINE_ID,
  nextRunFromCron,
  runNightlyBackup,
} from './routines.js';
import { settingStr } from './settings.js';
import { runVaultDupeWeek } from './vault-dupe-week.js';
import {
  readWorkdayEndContract,
  readWorkdayGuardState,
  writeWorkdayEndContract,
} from './workday-end-contract.js';
import {
  isWorkdayEndDispatchHeld,
  setWorkdayEndDispatchHold,
  workdayEndAllowsDispatch,
} from './workday-end-hold.js';
import {
  createWorkdayRun,
  dismissWorkdayReport,
  getWorkdayRun,
  latestWorkdayRun,
  listUnfinishedWorkdayRuns,
  saveWorkdayRun,
} from './workday-end-store.js';
import { runScheduledTaskAndWait, startScheduledTask } from './workday-end-tasks.js';
import {
  CONTRACT_HEARTBEAT_MS,
  RUN_LIMIT_MS,
  STEP_LIMIT_MS,
  WORKDAY_CLI_UPDATE_TASK_SETTING,
  WORKDAY_END_STEPS,
  WORKDAY_END_TASK_SETTING,
  type JudgeProgressCallback,
  type WorkdayContractState,
  type WorkdayEndContract,
  type WorkdayGuardState,
  type WorkdayRun,
  type WorkdayStep,
  type WorkdayStepId,
} from './workday-end-types.js';

export {
  isWorkdayEndDispatchHeld,
  workdayEndAllowsDispatch,
} from './workday-end-hold.js';

const selectLastBuilder = db.prepare(
  `SELECT agent_name AS agent FROM evaluations WHERE subject_kind = 'chain' AND role = 'builder' AND agent_name IS NOT NULL
    ORDER BY rowid DESC LIMIT 1`,
);

export type {
  JudgeProgressCallback,
  WorkdayEndContract,
  WorkdayGuardState,
  WorkdayRun,
  WorkdayStep,
  WorkdayStepId,
} from './workday-end-types.js';
export {
  CONTRACT_HEARTBEAT_MS,
  RUN_LIMIT_MS,
  STEP_LIMIT_MS,
  WORKDAY_CLI_UPDATE_TASK_SETTING,
  WORKDAY_END_STEPS,
  WORKDAY_END_TASK_SETTING,
} from './workday-end-types.js';
export {
  dismissWorkdayReport,
  getWorkdayRun,
  latestWorkdayRun,
} from './workday-end-store.js';
export {
  readWorkdayEndContract,
  readWorkdayGuardState,
  workdayEndContractPath,
  workdayEndGuardPath,
} from './workday-end-contract.js';

let activeRunId: string | null = null;
let cancelRequested = false;
/** Generation so a late step result cannot mutate a finished step. */
let stepEpoch = 0;

export type WorkdayEndDeps = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  listRunningMissions?: () => ReadonlyArray<{ id: string }>;
  startGuardTask?: (name: string) => Promise<{ ok: boolean; detail: string }>;
  runCliUpdateTask?: (
    name: string,
    opts: { deadlineAt: number; cancelled: () => boolean },
  ) => Promise<{ ok: boolean; detail: string; timedOut: boolean }>;
  runJudge?: (progress?: JudgeProgressCallback) => Promise<{ detail: string; done: number | null; total: number | null }>;
  runCleanup?: () => Promise<{ detail: string }>;
  runBackup?: () => Promise<{ out: string; bytes: number }>;
  evaluationOn?: () => boolean;
  judgeOn?: () => boolean;
  advanceBackupNextRun?: () => void;
  /** Accepted for the judge; the default path leaves it unwired. */
  judgeProgress?: JudgeProgressCallback;
};

let testDeps: WorkdayEndDeps | null = null;

export function setWorkdayEndDepsForTest(deps: WorkdayEndDeps | null): void {
  testDeps = deps;
}

function clearHold(): void {
  setWorkdayEndDispatchHold(false);
}

function setHold(): void {
  setWorkdayEndDispatchHold(true);
}

function deps(): WorkdayEndDeps {
  return testDeps ?? {};
}

function nowMs(): number {
  return deps().now?.() ?? Date.now();
}

function sleep(ms: number): Promise<void> {
  if (deps().sleep) return deps().sleep!(ms);
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
}

export function workdayEndConfigured(): boolean {
  return settingStr(WORKDAY_END_TASK_SETTING).trim().length > 0;
}

export function workdayEndGuardTaskName(): string {
  return settingStr(WORKDAY_END_TASK_SETTING).trim();
}

export function workdayEndCliUpdateTaskName(): string {
  return settingStr(WORKDAY_CLI_UPDATE_TASK_SETTING).trim();
}

function currentStepId(run: WorkdayRun): WorkdayStepId | null {
  const running = run.steps.find((s) => s.state === 'running');
  if (running) return running.id;
  if (run.state === 'ready' || run.state === 'cancelled' || run.state === 'interrupted') {
    const last = [...run.steps].reverse().find((s) => s.state !== 'waiting');
    return last?.id ?? null;
  }
  const next = run.steps.find((s) => s.state === 'waiting');
  return next?.id ?? null;
}

function contractStateOf(run: WorkdayRun): WorkdayContractState | null {
  if (run.state === 'running' || run.state === 'ready' || run.state === 'cancelled') return run.state;
  return null;
}

function publishContract(run: WorkdayRun): void {
  const state = contractStateOf(run);
  if (!state) return;
  const contract: WorkdayEndContract = {
    runId: run.id,
    state,
    probe: run.probe,
    step: currentStepId(run),
    updatedAt: new Date(nowMs()).toISOString(),
    deadlineAt: run.deadlineAt,
  };
  writeWorkdayEndContract(contract);
}

function persist(run: WorkdayRun): void {
  saveWorkdayRun(run);
  publishContract(run);
}

function stepById(run: WorkdayRun, id: WorkdayStepId): WorkdayStep {
  return run.steps.find((s) => s.id === id)!;
}

function beginStep(run: WorkdayRun, id: WorkdayStepId, detail = ''): number {
  const step = stepById(run, id);
  step.state = 'running';
  step.startedAt = new Date(nowMs()).toISOString();
  step.endedAt = null;
  step.detail = detail;
  const epoch = ++stepEpoch;
  persist(run);
  return epoch;
}

function finishStep(
  run: WorkdayRun,
  id: WorkdayStepId,
  epoch: number,
  state: WorkdayStep['state'],
  detail: string,
  counts?: { done: number | null; total: number | null },
): void {
  if (epoch !== stepEpoch) return;
  const step = stepById(run, id);
  if (step.state !== 'running' && step.state !== 'waiting') return;
  step.state = state;
  step.endedAt = new Date(nowMs()).toISOString();
  step.detail = detail.slice(0, 400);
  if (counts) {
    step.done = counts.done;
    step.total = counts.total;
  }
  persist(run);
}

function patchStepCounts(
  run: WorkdayRun,
  id: WorkdayStepId,
  epoch: number,
  done: number,
  total: number,
  detail?: string,
): void {
  if (epoch !== stepEpoch) return;
  const step = stepById(run, id);
  if (step.state !== 'running') return;
  step.done = done;
  step.total = total;
  if (detail !== undefined) step.detail = detail.slice(0, 400);
  persist(run);
}

async function withStepTimeout<T>(
  limitMs: number,
  runDeadline: number,
  work: (deadline: number) => Promise<T>,
): Promise<{ timedOut: boolean; value?: T; error?: string }> {
  const deadline = Math.min(nowMs() + limitMs, runDeadline);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve('timeout'); }, Math.max(0, deadline - nowMs()));
    timer.unref?.();
  });
  try {
    const raced = await Promise.race([
      work(deadline).then((value) => ({ kind: 'ok' as const, value })),
      timeout.then(() => ({ kind: 'timeout' as const })),
    ]);
    if (raced.kind === 'timeout') return { timedOut: true };
    return { timedOut: false, value: raced.value };
  } catch (err) {
    return { timedOut, error: (err as Error).message };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stepMissions(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const list = deps().listRunningMissions
    ?? (() => dbApi.listRunningMissions().map((m) => ({ id: m.id })));
  const initial = list();
  const total = initial.length;
  patchStepCounts(run, 'missions', epoch, 0, total, total === 0 ? 'no running missions' : `waiting on ${total} mission(s)`);
  if (total === 0) {
    finishStep(run, 'missions', epoch, 'done', 'no running missions', { done: 0, total: 0 });
    return;
  }
  const ids = new Set(initial.map((m) => m.id));
  const limit = STEP_LIMIT_MS.missions;
  const outcome = await withStepTimeout(limit, runDeadline, async (deadline) => {
    while (nowMs() < deadline) {
      if (cancelRequested) return 'cancelled' as const;
      const still = list().filter((m) => ids.has(m.id));
      patchStepCounts(run, 'missions', epoch, total - still.length, total,
        still.length ? `${still.length} still running` : 'missions finished');
      if (still.length === 0) return 'done' as const;
      await sleep(Math.min(1_000, Math.max(50, deadline - nowMs())));
    }
    return 'timeout' as const;
  });
  if (cancelRequested) {
    finishStep(run, 'missions', epoch, 'failed', 'cancelled', {
      done: stepById(run, 'missions').done, total,
    });
    return;
  }
  if (outcome.timedOut || outcome.value === 'timeout') {
    const still = list().filter((m) => ids.has(m.id)).length;
    finishStep(run, 'missions', epoch, 'timeout',
      `${still} mission(s) still running after the limit; left as they are`,
      { done: total - still, total });
    return;
  }
  finishStep(run, 'missions', epoch, 'done', 'running missions finished', { done: total, total });
}

async function defaultJudge(progress?: JudgeProgressCallback): Promise<{
  detail: string; done: number | null; total: number | null;
}> {
  // progress is accepted and left unwired: evaluation*.ts is owned by another worker.
  void progress;
  const judged = await judgeFinishedJobs();
  const row = selectLastBuilder.get() as { agent: string } | undefined;
  let lessons = 0;
  if (row?.agent) lessons = await reviewWaitingLessons(row.agent);
  return {
    detail: `judged ${judged} job(s), reviewed ${lessons} lesson(s)`,
    done: judged + lessons,
    total: null,
  };
}

async function stepJudge(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const evaluationOn = deps().evaluationOn ?? evaluationEnabled;
  const judgeOn = deps().judgeOn ?? (() => backgroundCallStillAllowed('evaluation_judge'));
  if (!evaluationOn()) {
    finishStep(run, 'judge', epoch, 'skipped', 'evaluator is off (TIMON_EVALUATION_ENABLED)');
    return;
  }
  if (!judgeOn()) {
    finishStep(run, 'judge', epoch, 'skipped', 'evaluation_judge is not in TIMON_BACKGROUND_MODEL_CALLS');
    return;
  }
  const runJudge = deps().runJudge ?? defaultJudge;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.judge, runDeadline, async () =>
    runJudge(deps().judgeProgress));
  if (cancelRequested) {
    finishStep(run, 'judge', epoch, 'failed', 'cancelled');
    return;
  }
  if (outcome.timedOut) {
    finishStep(run, 'judge', epoch, 'timeout', 'judge step reached its time limit');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'judge', epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  finishStep(run, 'judge', epoch, 'done', value.detail, { done: value.done, total: value.total });
}

async function defaultCleanup(): Promise<{ detail: string }> {
  runHourlyMissionPurge();
  const dupe = runVaultDupeWeek();
  if (!dupe.ran) return { detail: `mission purge done; vault dupes skipped (${dupe.reason})` };
  return {
    detail: `mission purge done; vault dupes week ${dupe.week}: ${dupe.proposed}/${dupe.candidates} proposed`,
  };
}

async function stepCleanup(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runCleanup = deps().runCleanup ?? defaultCleanup;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.cleanup, runDeadline, () => runCleanup());
  if (cancelRequested) {
    finishStep(run, 'cleanup', epoch, 'failed', 'cancelled');
    return;
  }
  if (outcome.timedOut) {
    finishStep(run, 'cleanup', epoch, 'timeout', 'cleanup step reached its time limit');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'cleanup', epoch, 'failed', outcome.error);
    return;
  }
  finishStep(run, 'cleanup', epoch, 'done', outcome.value!.detail);
}

async function stepCliUpdate(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const task = workdayEndCliUpdateTaskName();
  if (!task) {
    finishStep(run, 'cli-update', epoch, 'skipped', 'TIMON_WORKDAY_CLI_UPDATE_TASK is empty');
    return;
  }
  const runCli = deps().runCliUpdateTask ?? ((name, opts) =>
    runScheduledTaskAndWait(name, {
      deadlineAt: opts.deadlineAt,
      now: deps().now,
      sleep: deps().sleep,
      cancelled: opts.cancelled,
    }));
  const outcome = await withStepTimeout(STEP_LIMIT_MS['cli-update'], runDeadline, async (deadline) =>
    runCli(task, { deadlineAt: deadline, cancelled: () => cancelRequested }));
  if (cancelRequested) {
    finishStep(run, 'cli-update', epoch, 'failed', 'cancelled');
    return;
  }
  if (outcome.timedOut || outcome.value?.timedOut) {
    finishStep(run, 'cli-update', epoch, 'timeout', outcome.value?.detail || 'cli-update reached its time limit');
    return;
  }
  if (outcome.error || !outcome.value?.ok) {
    finishStep(run, 'cli-update', epoch, 'failed', outcome.error || outcome.value?.detail || 'cli-update failed');
    return;
  }
  finishStep(run, 'cli-update', epoch, 'done', outcome.value.detail);
}

function defaultAdvanceBackupNextRun(): void {
  const row = dbApi.getRoutine(BACKUP_ROUTINE_ID);
  if (!row || row.enabled !== 1) return;
  let nextAt: number;
  try {
    nextAt = nextRunFromCron(row.cron_expr, new Date(nowMs()));
  } catch {
    nextAt = nowMs() + 24 * 60 * 60_000;
  }
  // Past the coming night: if next is still tonight relative to now, skip once more.
  const tomorrow = nowMs() + 12 * 60 * 60_000;
  if (nextAt < tomorrow) {
    try {
      nextAt = nextRunFromCron(row.cron_expr, new Date(nextAt + 60_000));
    } catch {
      nextAt = nowMs() + 24 * 60 * 60_000;
    }
  }
  dbApi.markRoutineRun(BACKUP_ROUTINE_ID, nowMs(), nextAt);
}

async function defaultBackup(): Promise<{ out: string; bytes: number }> {
  const result = await runNightlyBackup(new Date(nowMs()));
  return { out: result.out, bytes: result.bytes };
}

async function stepBackup(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runBackup = deps().runBackup ?? defaultBackup;
  const advance = deps().advanceBackupNextRun ?? defaultAdvanceBackupNextRun;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.backup, runDeadline, () => runBackup());
  if (cancelRequested) {
    finishStep(run, 'backup', epoch, 'failed', 'cancelled');
    return;
  }
  if (outcome.timedOut) {
    finishStep(run, 'backup', epoch, 'timeout', 'backup step reached its time limit');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'backup', epoch, 'failed', outcome.error);
    return;
  }
  const { out, bytes } = outcome.value!;
  if (!out || !existsSync(out)) {
    finishStep(run, 'backup', epoch, 'failed', 'backup archive missing after the run');
    return;
  }
  let size = 0;
  try { size = statSync(out).size; } catch { size = 0; }
  if (size <= 0 || bytes <= 0) {
    finishStep(run, 'backup', epoch, 'failed', 'backup archive is empty');
    return;
  }
  try { advance(); } catch (err) {
    finishStep(run, 'backup', epoch, 'failed', `archive ok but next_run_at not moved: ${(err as Error).message}`);
    return;
  }
  finishStep(run, 'backup', epoch, 'done', `archive ${out} (${bytes} bytes); nightly next_run_at moved`);
}

async function runSteps(run: WorkdayRun): Promise<void> {
  const runDeadline = Date.parse(run.deadlineAt);
  const heartbeat = setInterval(() => {
    if (activeRunId !== run.id) return;
    const live = getWorkdayRun(run.id);
    if (live && (live.state === 'running' || live.state === 'ready')) publishContract(live);
  }, CONTRACT_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    for (const id of WORKDAY_END_STEPS) {
      if (cancelRequested) break;
      if (nowMs() >= runDeadline) {
        // Mark remaining waiting steps as timeout/skipped under the run limit.
        for (const step of run.steps) {
          if (step.state === 'waiting') {
            step.state = 'timeout';
            step.detail = 'run reached the 2-hour limit';
            step.endedAt = new Date(nowMs()).toISOString();
          }
        }
        persist(run);
        break;
      }
      const epoch = beginStep(run, id);
      if (id === 'missions') await stepMissions(run, epoch, runDeadline);
      else if (id === 'judge') await stepJudge(run, epoch, runDeadline);
      else if (id === 'cleanup') await stepCleanup(run, epoch, runDeadline);
      else if (id === 'cli-update') await stepCliUpdate(run, epoch, runDeadline);
      else if (id === 'backup') await stepBackup(run, epoch, runDeadline);
    }
  } finally {
    clearInterval(heartbeat);
  }

  const live = getWorkdayRun(run.id) ?? run;
  if (cancelRequested || live.state === 'cancelled') {
    live.state = 'cancelled';
    live.endedAt = live.endedAt ?? new Date(nowMs()).toISOString();
    clearHold();
    activeRunId = null;
    persist(live);
    return;
  }
  live.state = 'ready';
  live.endedAt = new Date(nowMs()).toISOString();
  // Hold stays until cancel or process end: ready means power-off may proceed.
  // Dispatch stay blocked until cancel/restart so nothing new starts during countdown.
  persist(live);
  activeRunId = live.id;
}

export type StartWorkdayEndResult =
  | { ok: true; run: WorkdayRun }
  | { ok: false; code: string; message: string; detail?: string };

/**
 * Starts one run. Writes the contract file first, then starts the guard task.
 * Empty setting or a task that cannot start: clear error, no run, no hold.
 */
export async function startWorkdayEnd(opts: { probe: boolean }): Promise<StartWorkdayEndResult> {
  if (activeRunId || isWorkdayEndDispatchHeld()) {
    return { ok: false, code: 'workday_end_busy', message: 'a workday-end run is already in progress' };
  }
  const unfinished = listUnfinishedWorkdayRuns();
  if (unfinished.length > 0) {
    return { ok: false, code: 'workday_end_busy', message: 'a workday-end run is already in progress' };
  }
  const task = workdayEndGuardTaskName();
  if (!task) {
    return {
      ok: false,
      code: 'workday_end_not_configured',
      message: 'TIMON_WORKDAY_END_TASK is empty: set the Windows scheduled task name for the guard',
    };
  }

  const startedAtMs = nowMs();
  const deadlineAt = new Date(startedAtMs + RUN_LIMIT_MS).toISOString();
  const run = createWorkdayRun({
    probe: opts.probe,
    startedAt: new Date(startedAtMs).toISOString(),
    deadlineAt,
  });
  cancelRequested = false;
  // Contract first, then the guard task (exact start order).
  publishContract(run);

  const startGuard = deps().startGuardTask ?? startScheduledTask;
  const started = await startGuard(task);
  if (!started.ok) {
    run.state = 'cancelled';
    run.endedAt = new Date(nowMs()).toISOString();
    for (const step of run.steps) {
      if (step.state === 'waiting') {
        step.state = 'skipped';
        step.detail = 'guard task failed to start';
        step.endedAt = run.endedAt;
      }
    }
    saveWorkdayRun(run);
    writeWorkdayEndContract({
      runId: run.id,
      state: 'cancelled',
      probe: run.probe,
      step: null,
      updatedAt: new Date(nowMs()).toISOString(),
      deadlineAt: run.deadlineAt,
    });
    clearHold();
    activeRunId = null;
    return {
      ok: false,
      code: 'workday_end_guard_failed',
      message: 'the workday-end guard task could not be started',
      detail: started.detail,
    };
  }

  setHold();
  activeRunId = run.id;
  void runSteps(run).catch((err) => {
    console.error(`[workday-end] run failed: ${(err as Error).message}`);
    const live = getWorkdayRun(run.id);
    if (live && live.state === 'running') {
      live.state = 'ready';
      live.endedAt = new Date(nowMs()).toISOString();
      persist(live);
    }
  });
  return { ok: true, run: getWorkdayRun(run.id) ?? run };
}

export function cancelWorkdayEnd(): { ok: true; run: WorkdayRun | null } | { ok: false; code: string; message: string } {
  const id = activeRunId ?? latestWorkdayRun()?.id ?? null;
  if (!id) return { ok: false, code: 'workday_end_idle', message: 'no workday-end run to cancel' };
  const run = getWorkdayRun(id);
  if (!run) return { ok: false, code: 'workday_end_idle', message: 'no workday-end run to cancel' };
  if (run.state === 'cancelled' || run.state === 'interrupted') {
    clearHold();
    return { ok: true, run };
  }
  cancelRequested = true;
  run.state = 'cancelled';
  run.endedAt = new Date(nowMs()).toISOString();
  for (const step of run.steps) {
    if (step.state === 'running') {
      step.state = 'failed';
      step.detail = step.detail || 'cancelled';
      step.endedAt = run.endedAt;
    } else if (step.state === 'waiting') {
      step.state = 'skipped';
      step.detail = 'cancelled';
      step.endedAt = run.endedAt;
    }
  }
  clearHold();
  activeRunId = null;
  stepEpoch += 1;
  persist(run);
  return { ok: true, run };
}

/**
 * On daemon start: unfinished runs become `interrupted`, and the dispatch hold
 * is never restored.
 */
export function recoverWorkdayEndOnBoot(): WorkdayRun[] {
  clearHold();
  activeRunId = null;
  cancelRequested = false;
  stepEpoch += 1;
  const unfinished = listUnfinishedWorkdayRuns();
  const out: WorkdayRun[] = [];
  for (const run of unfinished) {
    run.state = 'interrupted';
    run.endedAt = new Date(nowMs()).toISOString();
    for (const step of run.steps) {
      if (step.state === 'running') {
        step.state = 'failed';
        step.detail = step.detail || 'interrupted by daemon restart';
        step.endedAt = run.endedAt;
      } else if (step.state === 'waiting') {
        step.state = 'skipped';
        step.detail = 'interrupted by daemon restart';
        step.endedAt = run.endedAt;
      }
    }
    saveWorkdayRun(run);
    // Do not leave a stale "running" contract after restart.
    writeWorkdayEndContract({
      runId: run.id,
      state: 'cancelled',
      probe: run.probe,
      step: currentStepId(run),
      updatedAt: new Date(nowMs()).toISOString(),
      deadlineAt: run.deadlineAt,
    });
    out.push(run);
  }
  return out;
}

export type WorkdayEndStatus = {
  configured: boolean;
  guardTask: string | null;
  cliUpdateTask: string | null;
  hold: boolean;
  current: WorkdayRun | null;
  last: WorkdayRun | null;
  guard: WorkdayGuardState | null;
  contract: WorkdayEndContract | null;
};

export function workdayEndStatus(): WorkdayEndStatus {
  const last = latestWorkdayRun();
  const current = last && (last.state === 'running' || last.state === 'ready') ? last : null;
  return {
    configured: workdayEndConfigured(),
    guardTask: workdayEndGuardTaskName() || null,
    cliUpdateTask: workdayEndCliUpdateTaskName() || null,
    hold: isWorkdayEndDispatchHeld(),
    current,
    last,
    guard: readWorkdayGuardState(),
    contract: readWorkdayEndContract(),
  };
}

/** Test-only: reset in-memory orchestration state. */
export function resetWorkdayEndForTest(): void {
  clearHold();
  activeRunId = null;
  cancelRequested = false;
  stepEpoch = 0;
  testDeps = null;
}
