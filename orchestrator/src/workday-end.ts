/**
 * End-of-workday run (German UI: Feierabend): one button, ordered background
 * steps, guard contract file. Never issues a shutdown or power-off command.
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { missionNeedsWorkdayWait } from './agent.js';
import {
  BACKUP_CHECK_TABLES,
  verifyBackup,
  type BackupCheckOutcome,
  type RowCountRange,
} from './backup-check.js';
import { backgroundCallStillAllowed } from './background-model-calls.js';
import { config } from './config/load.js';
import { daemonMessage } from './daemon-message.js';
import { db, dbApi } from './db.js';
import { askTheModel, evaluationEnabled } from './evaluation.js';
import {
  runEveningDream,
  runEveningMemory,
  type EveningHooks,
  type EveningStepResult,
} from './evening-thinking.js';
import { judgeUsage } from './evaluation-judge.js';
import { runEveningAdviser, type AdviserHooks, type AdviserResult, type AdviserStepResult } from './evening-adviser.js';
import { abortNightShift, nightShiftExtraMs, recoverNightShiftOnBoot, runNightShift, type NightHooks, type NightStepResult } from './night-shift.js';
import { runEveningNews, type NewsHooks, type NewsStepResult } from './upstream-news.js';
import { runEveningFinish, type FinishHooks, type FinishStepResult } from './workday-finish.js';
import { runEveningUnsaved, type UnsavedHooks, type UnsavedStepResult } from './unsaved-work.js';
import { runHourlyMissionPurge } from './plugins-bundled/missions/purge.js';
import {
  BACKUP_ROUTINE_ID,
  nextRunFromCron,
  runNightlyBackup,
} from './routines.js';
import { createNotification, dismissNewsBefore } from './notifications.js';
import { TIMON_HOME } from './paths.js';
import { settingStr } from './settings.js';
import { runVaultDupeWeek } from './vault-dupe-week.js';
import { configuredVaultRoot } from './vault-root.js';
import { studioDotPending, studioDotPoll, studioUploadRunning } from './studio-hold.js';
import { runNoteLinks, type NoteLinksReport } from './vault-note-links.js';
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
  leftoversDetail,
  listOwnScratchLeftovers,
} from './own-scratch-list.js';
import { saveLeftoversNotice } from './own-scratch-leftovers-store.js';
import {
  CONTRACT_HEARTBEAT_MS,
  RUN_LIMIT_MS,
  STEP_LIMIT_MS,
  WORKDAY_CLI_UPDATE_TASK_SETTING,
  WORKDAY_END_STEPS,
  WORKDAY_END_TASK_SETTING,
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

export type {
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

/**
 * The run this process drives. A run is stopped the moment this is no longer its id (cancel, restart,
 * a newer run): a loop that finds itself stopped touches nothing, so it cannot overwrite a newer state.
 */
let activeRunId: string | null = null;
/** When this process booted, to tell a live guard from one left over from before. */
let bootAtMs = Date.now();
/** Frees the hold and the active run once a finished run has had its chance to power the PC off. */
let releaseTimer: ReturnType<typeof setTimeout> | null = null;
/** After "ready" the PC should go off: if it does not (trial run, guard gone), the hold is released after this. */
const RELEASE_AFTER_READY_MS = { trial: 3 * 60_000, real: 10 * 60_000 } as const;
/** Generation so a late step result cannot mutate a finished step. */
let stepEpoch = 0;

export type WorkdayEndDeps = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  listRunningMissions?: () => ReadonlyArray<{ id: string }>;
  /** Whether a listed mission still needs waiting; defaults to `missionNeedsWorkdayWait`. */
  missionNeedsWait?: (missionId: string) => boolean;
  /** Whether a studio submit is still preparing or uploading; defaults to the studio's own flag. */
  studioUploading?: () => boolean;
  /** An open picture order at the Dot (the end-of-workday run waits for it within the missions limit) and collecting it now. */
  studioDot?: { pending: () => boolean; poll: () => Promise<void> };
  /** Writes the guard's status file; may throw while the file is locked. */
  writeContract?: (contract: WorkdayEndContract) => void;
  startGuardTask?: (name: string) => Promise<{ ok: boolean; detail: string }>;
  runCliUpdateTask?: (
    name: string,
    opts: { deadlineAt: number; cancelled: () => boolean },
  ) => Promise<{ ok: boolean; detail: string; timedOut: boolean }>;
  runJudge?: (hooks: {
    onProgress: (done: number, total: number) => void;
    stopped: () => boolean;
  }) => Promise<{ detail: string; done: number | null; total: number | null }>;
  runCleanup?: () => Promise<{ detail: string; leftovers?: ReturnType<typeof listOwnScratchLeftovers> }>;
  runNoteLinks?: (opts: { deadlineMs: number }) => Promise<NoteLinksReport>;
  runUnsaved?: (hooks: UnsavedHooks) => Promise<UnsavedStepResult>;
  runNews?: (hooks: NewsHooks) => Promise<NewsStepResult>;
  runFinish?: (hooks: FinishHooks) => Promise<FinishStepResult>;
  runMemory?: (hooks: EveningHooks) => Promise<EveningStepResult>;
  runDream?: (hooks: EveningHooks) => Promise<EveningStepResult>;
  runAdviser?: (hooks: AdviserHooks) => Promise<AdviserStepResult>;
  runNight?: (hooks: NightHooks) => Promise<NightStepResult>;
  /** Stops a night at once; tests watch it. */
  abortNight?: (reason: string) => void;
  nightLimitMs?: number;
  runBackup?: () => Promise<{ out: string; bytes: number }>;
  /** Row counts of the live main tables, read just before and after the backup; tests name them. */
  rowCounts?: () => Record<string, number>;
  runBackupCheck?: (opts: {
    archive: string;
    bytes: number;
    counts: Readonly<Record<string, RowCountRange>>;
    timeoutMs: number;
  }) => Promise<BackupCheckOutcome>;
  evaluationOn?: () => boolean;
  judgeOn?: () => boolean;
  advanceBackupNextRun?: () => void;
  /** Delay between "ready" and releasing the hold; tests shorten it. */
  releaseAfterMs?: (probe: boolean) => number;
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

function disarmRelease(): void {
  if (releaseTimer) clearTimeout(releaseTimer);
  releaseTimer = null;
}

function armRelease(run: WorkdayRun): void {
  disarmRelease();
  const ms = deps().releaseAfterMs?.(run.probe)
    ?? (run.probe ? RELEASE_AFTER_READY_MS.trial : RELEASE_AFTER_READY_MS.real);
  releaseTimer = setTimeout(() => {
    releaseTimer = null;
    if (activeRunId !== run.id) return;
    clearHold();
    activeRunId = null;
  }, ms);
  releaseTimer.unref?.();
}

/** True once this process no longer drives the run (cancelled, replaced, or the process restarted). */
function stopped(run: WorkdayRun): boolean {
  return activeRunId !== run.id;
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
  (deps().writeContract ?? writeWorkdayEndContract)(contract);
}

/** A status that could not be written must not end the evening: the next heartbeat or step writes it again. */
function publishProgress(run: WorkdayRun): void {
  try {
    publishContract(run);
  } catch (err) {
    console.error(`[workday-end] status file not written, going on: ${(err as Error).message}`);
  }
}

function persist(run: WorkdayRun): void {
  saveWorkdayRun(run);
  // A cancel that does not reach the guard would still power the PC off: that one stays an error.
  if (run.state === 'cancelled') publishContract(run);
  else publishProgress(run);
}

function stepById(run: WorkdayRun, id: WorkdayStepId): WorkdayStep {
  return run.steps.find((s) => s.id === id)!;
}

function beginStep(run: WorkdayRun, id: WorkdayStepId, detail = ''): number {
  if (stopped(run)) return stepEpoch;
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
  result?: WorkdayStep['result'],
): void {
  if (epoch !== stepEpoch || stopped(run)) return;
  const step = stepById(run, id);
  if (step.state !== 'running' && step.state !== 'waiting') return;
  step.state = state;
  step.endedAt = new Date(nowMs()).toISOString();
  step.detail = detail.slice(0, 400);
  if (counts) {
    step.done = counts.done;
    step.total = counts.total;
  }
  if (result !== undefined) step.result = result;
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
  if (epoch !== stepEpoch || stopped(run)) return;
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
  const needsWait = deps().missionNeedsWait ?? missionNeedsWorkdayWait;
  const waiting = () => list().filter((m) => needsWait(m.id));
  // A studio submit that is still preparing or uploading may finish first; a job that computes at Kaggle holds nothing.
  // An open picture order at the Dot counts the same way: the pictures may arrive within the limit, then the job is uploaded
  // and started before the PC goes off. The limit is not raised; what has not arrived is collected after the next start.
  const uploadRunning = deps().studioUploading ?? studioUploadRunning;
  const dot = deps().studioDot ?? { pending: studioDotPending, poll: studioDotPoll };
  const studioUploading = (): boolean => uploadRunning() || dot.pending();
  const initial = waiting();
  // Asked again in every round: the General may hand a job in while this step already waits for its mission.
  let studioSeen = studioUploading();
  let total = initial.length + (studioSeen ? 1 : 0);
  patchStepCounts(run, 'missions', epoch, 0, total, total === 0 ? 'no running missions'
    : `waiting on ${initial.length} mission(s)${studioSeen ? ' and a studio upload' : ''}`);
  if (total === 0) {
    finishStep(run, 'missions', epoch, 'done', 'no running missions', { done: 0, total: 0 });
    return;
  }
  const ids = new Set(initial.map((m) => m.id));
  const limit = STEP_LIMIT_MS.missions;
  const outcome = await withStepTimeout(limit, runDeadline, async (deadline) => {
    let nextPoll = 0;
    while (nowMs() < deadline) {
      if (stopped(run)) return 'cancelled' as const;
      // Every minute: collect the mailbox (the studio moves the job on by itself when all pictures are there).
      if (dot.pending() && nowMs() >= nextPoll) {
        nextPoll = nowMs() + 60_000;
        void dot.poll().catch(() => undefined);
      }
      const still = waiting().filter((m) => ids.has(m.id));
      const uploading = studioUploading();
      if (uploading && !studioSeen) {
        studioSeen = true;
        total += 1;
      }
      const left = still.length + (uploading ? 1 : 0);
      patchStepCounts(run, 'missions', epoch, total - left, total,
        left ? `${left} still running` : 'missions finished');
      if (left === 0) return 'done' as const;
      await sleep(Math.min(1_000, Math.max(50, deadline - nowMs())));
    }
    return 'timeout' as const;
  });
  if (stopped(run)) return;
  if (outcome.timedOut || outcome.value === 'timeout') {
    const still = waiting().filter((m) => ids.has(m.id)).length + (studioSeen && studioUploading() ? 1 : 0);
    finishStep(run, 'missions', epoch, 'timeout',
      `${still} mission(s) still running after the limit; left as they are`,
      { done: total - still, total });
    return;
  }
  finishStep(run, 'missions', epoch, 'done', 'running missions finished', { done: total, total });
}

/** Why the judge step asked about nothing: the day's opinions are used up, or nothing was waiting. */
export function emptyJudgeDetail(usage: { today: number; cap: number }): string {
  return usage.today >= usage.cap
    ? `daily limit of model opinions reached (${usage.today} of ${usage.cap}): not asked`
    : 'nothing to judge: no finished job or run waits for an opinion and no wording waits for review';
}

async function defaultJudge(hooks: {
  onProgress: (done: number, total: number) => void;
  stopped: () => boolean;
}): Promise<{ detail: string; done: number | null; total: number | null }> {
  const { judged, lessons, done, total } = await askTheModel({ onProgress: hooks.onProgress, stopped: hooks.stopped });
  // Nothing was asked: say why, and show no counter (it would read "0 of 0").
  if (total === 0) return { detail: emptyJudgeDetail(judgeUsage(nowMs())), done: null, total: null };
  return {
    detail: `judged ${judged} job(s) or run(s), adopted ${lessons} lesson(s)`,
    done,
    total,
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
  const outcome = await withStepTimeout(STEP_LIMIT_MS.judge, runDeadline, async (deadline) =>
    runJudge({
      // A queue of nothing is no progress: "0 of 0" would read as work that is not there.
      onProgress: (done, total) => { if (total > 0) patchStepCounts(run, 'judge', epoch, done, total); },
      // The time limit stops the work too: the race alone would leave it asking in the background.
      stopped: () => stopped(run) || nowMs() >= deadline,
    }));
  if (stopped(run)) return;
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

async function defaultCleanup(): Promise<{ detail: string; leftovers?: ReturnType<typeof listOwnScratchLeftovers> }> {
  runHourlyMissionPurge();
  const dupe = runVaultDupeWeek();
  const purge = dupe.ran
    ? `mission purge done; vault dupes week ${dupe.week}: ${dupe.proposed}/${dupe.candidates} proposed`
    : `mission purge done; vault dupes skipped (${dupe.reason})`;
  // List only: never delete, never ask. A failure here must not stop backup or shutdown.
  let leftovers: ReturnType<typeof listOwnScratchLeftovers> | undefined;
  let leftoversLine = 'leftovers list skipped';
  try {
    leftovers = listOwnScratchLeftovers();
    saveLeftoversNotice(leftovers);
    leftoversLine = leftoversDetail(leftovers);
  } catch (err) {
    console.error(`[workday-end] leftovers list failed: ${(err as Error).message}`);
    leftoversLine = 'leftovers list failed';
  }
  return { detail: `${purge}; ${leftoversLine}`, leftovers };
}

async function stepCleanup(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runCleanup = deps().runCleanup ?? defaultCleanup;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.cleanup, runDeadline, () => runCleanup());
  if (stopped(run)) return;
  if (outcome.timedOut) {
    finishStep(run, 'cleanup', epoch, 'timeout', 'cleanup step reached its time limit');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'cleanup', epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  const leftovers = value.leftovers;
  finishStep(
    run,
    'cleanup',
    epoch,
    'done',
    value.detail,
    leftovers
      ? { done: leftovers.forgottenCount, total: leftovers.entries.length }
      : undefined,
    leftovers
      ? {
          leftovers: {
            forgottenCount: leftovers.forgottenCount,
            forgottenBytes: leftovers.forgottenBytes,
            recentCount: leftovers.recentCount,
            truncated: leftovers.truncated,
            workDir: leftovers.workDir,
            entries: leftovers.forgotten,
          },
        }
      : undefined,
  );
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
    runCli(task, { deadlineAt: deadline, cancelled: () => stopped(run) }));
  if (stopped(run)) return;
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

async function defaultNoteLinks(opts: { deadlineMs: number }): Promise<NoteLinksReport> {
  const root = configuredVaultRoot();
  if (!root) {
    return {
      preview: true,
      linked: 0,
      leftWithoutReason: 0,
      skipped: 0,
      items: [],
      detail: 'vault off; note-links skipped',
    };
  }
  return runNoteLinks({ root, deadlineMs: opts.deadlineMs });
}

async function stepNoteLinks(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  if (!configuredVaultRoot() && !deps().runNoteLinks) {
    finishStep(run, 'note-links', epoch, 'skipped', 'vault off; note-links skipped');
    return;
  }
  const runLinks = deps().runNoteLinks ?? defaultNoteLinks;
  const outcome = await withStepTimeout(STEP_LIMIT_MS['note-links'], runDeadline, async (deadline) =>
    runLinks({ deadlineMs: deadline }));
  if (stopped(run)) return;
  if (outcome.timedOut) {
    finishStep(run, 'note-links', epoch, 'timeout', 'note-links step reached its time limit');
    return;
  }
  if (outcome.error) {
    // A failure never stops shutdown: record it and continue.
    finishStep(run, 'note-links', epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  const total = value.linked + value.leftWithoutReason + value.skipped;
  finishStep(
    run,
    'note-links',
    epoch,
    'done',
    value.detail,
    { done: value.linked, total },
    {
      noteLinks: {
        preview: value.preview,
        linked: value.linked,
        leftWithoutReason: value.leftWithoutReason,
        skipped: value.skipped,
        entries: value.items.slice(0, 200).map((item) => ({
          path: item.path,
          action: item.action,
          link: item.link,
          reason: item.reason,
        })),
      },
    },
  );
}

/**
 * The `unsaved` step: reads every project repository, offline, and reports what no commit or remote holds.
 * A failure never stops the shutdown; the backup keeps its reserved time.
 */
async function stepUnsaved(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runRead = deps().runUnsaved ?? runEveningUnsaved;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.unsaved, runDeadline, async (deadline) =>
    runRead({
      stopped: () => stopped(run) || nowMs() >= deadline,
      onProgress: (done, total) => { if (total > 0) patchStepCounts(run, 'unsaved', epoch, done, total); },
    }));
  if (stopped(run)) return;
  if (outcome.timedOut) {
    finishStep(run, 'unsaved', epoch, 'timeout', 'time limit reached');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'unsaved', epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  finishStep(
    run, 'unsaved', epoch, value.state, value.detail,
    { done: value.done, total: value.total },
    value.result ? { unsaved: value.result } : undefined,
  );
}

/**
 * The `finish` step: closes what is certainly dead (`workday-finish.ts`).
 * A failure never stops the other steps or the shutdown.
 */
async function stepFinish(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runPass = deps().runFinish ?? runEveningFinish;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.finish, runDeadline, async (deadline) =>
    runPass({ stopped: () => stopped(run) || nowMs() >= deadline, now: nowMs }));
  if (stopped(run)) return;
  if (outcome.timedOut) {
    finishStep(run, 'finish', epoch, 'timeout', 'time limit reached');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'finish', epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  finishStep(run, 'finish', epoch, value.state, value.detail, { done: value.done, total: value.total });
}

/**
 * The `news` step: the release notes of the watched repositories since the last look, reviewed by one model call
 * without tools when the person allowed it (`upstream-news.ts`). A failure never stops the shutdown.
 */
async function stepNews(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runReview = deps().runNews ?? runEveningNews;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.news, runDeadline, async (deadline) =>
    runReview({ stopped: () => stopped(run) || nowMs() >= deadline, now: nowMs }));
  if (stopped(run)) return;
  if (outcome.timedOut) {
    finishStep(run, 'news', epoch, 'timeout', 'time limit reached');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'news', epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  finishStep(
    run, 'news', epoch, value.state, value.detail,
    { done: value.done, total: value.total },
    value.result ? { news: value.result } : undefined,
  );
}

/**
 * The two thinking steps. Each ends before its next model call once the run is cancelled or its time is
 * used up; what they say about themselves is the reason in `detail` (see `evening-thinking.ts`).
 */
async function stepThinking(
  run: WorkdayRun,
  epoch: number,
  runDeadline: number,
  id: 'memory' | 'dream',
): Promise<void> {
  const runPass = id === 'memory'
    ? deps().runMemory ?? runEveningMemory
    : deps().runDream ?? runEveningDream;
  const outcome = await withStepTimeout(STEP_LIMIT_MS[id], runDeadline, async (deadline) =>
    runPass({
      // The time limit stops the work too: the race alone would leave it asking in the background.
      stopped: () => stopped(run) || nowMs() >= deadline,
      onProgress: (done, total) => { if (total > 0) patchStepCounts(run, id, epoch, done, total); },
    }));
  if (stopped(run)) return;
  if (outcome.timedOut) {
    finishStep(run, id, epoch, 'timeout', 'time limit reached');
    return;
  }
  if (outcome.error) {
    // A failure never stops shutdown: record it and go on to the backup.
    finishStep(run, id, epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  finishStep(run, id, epoch, value.state, value.detail, { done: value.done, total: value.total });
}

/**
 * The `adviser` step: the independent model decides what waits for the person (memory rules, forgotten
 * leftovers, ideas of the dreaming). It is one of the steps cut when time runs out; a failure never
 * stops the shutdown, and the backup keeps its reserved time (`evening-adviser.ts`).
 */
async function stepAdviser(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runPass = deps().runAdviser ?? runEveningAdviser;
  let partial: AdviserResult | undefined;
  const outcome = await withStepTimeout(STEP_LIMIT_MS.adviser, runDeadline, async (deadline) =>
    runPass({
      stopped: () => stopped(run) || nowMs() >= deadline,
      onProgress: (done, total) => { if (total > 0) patchStepCounts(run, 'adviser', epoch, done, total); },
      onPartial: (result) => { partial = result; },
    }));
  if (stopped(run)) return;
  // What was decided before the limit is applied already: the report keeps it.
  if (outcome.timedOut) {
    finishStep(run, 'adviser', epoch, 'timeout', 'time limit reached', undefined, partial ? { adviser: structuredClone(partial) } : undefined);
    return;
  }
  if (outcome.error) {
    finishStep(run, 'adviser', epoch, 'failed', outcome.error, undefined, partial ? { adviser: structuredClone(partial) } : undefined);
    return;
  }
  const value = outcome.value!;
  finishStep(
    run, 'adviser', epoch, value.state, value.detail,
    { done: value.done, total: value.total },
    value.result ? { adviser: value.result } : undefined,
  );
}

function abortNight(reason: string): void {
  try {
    (deps().abortNight ?? abortNightShift)(reason);
  } catch (err) {
    console.error(`[workday-end] night shift not stopped: ${(err as Error).message}`);
  }
}

/**
 * The `night` step: the General's one thing for the night (`night-shift.ts`). Cut like every step;
 * a night that did not end by itself is stopped here, and the backup and the power-off follow.
 */
async function stepNight(run: WorkdayRun, epoch: number, runDeadline: number): Promise<void> {
  const runPass = deps().runNight ?? runNightShift;
  const outcome = await withStepTimeout(deps().nightLimitMs ?? STEP_LIMIT_MS.night, runDeadline, async (deadline) =>
    // The night ends its conversation minutes before this, to close itself and read its result in time.
    runPass({ runId: run.id, deadline, stopped: () => stopped(run), probe: run.probe }));
  if (stopped(run)) return;
  if (outcome.timedOut) {
    abortNight('time limit reached');
    finishStep(run, 'night', epoch, 'timeout', 'time limit reached; not finished');
    return;
  }
  if (outcome.error) {
    abortNight('the night shift failed');
    finishStep(run, 'night', epoch, 'failed', outcome.error);
    return;
  }
  const value = outcome.value!;
  finishStep(run, 'night', epoch, value.state, value.detail);
}

/** Moves the nightly backup past the coming night: the one just made covers it. */
export function defaultAdvanceBackupNextRun(): void {
  const row = dbApi.getRoutine(BACKUP_ROUTINE_ID);
  if (!row || row.enabled !== 1) return;
  let nextAt: number;
  try {
    nextAt = nextRunFromCron(row.cron_expr, new Date(nowMs()));
  } catch {
    nextAt = nowMs() + 24 * 60 * 60_000;
  }
  // The backup just made covers the next 24 hours: pressed at 14:00, 03:30 is 13.5 h away and would run again.
  const tomorrow = nowMs() + 24 * 60 * 60_000;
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
  // The button may be pressed twice on one day: the later state replaces the earlier archive.
  const result = await runNightlyBackup(new Date(nowMs()), { replace: true });
  return { out: result.out, bytes: result.bytes };
}

/** The live row counts of the main tables; a table this build does not have is left out. */
function defaultRowCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of BACKUP_CHECK_TABLES) {
    try {
      out[table] = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    } catch { /* not a table of this build */ }
  }
  return out;
}

/** What the check needs of a finished backup: the archive and the range each row count may lie in. */
type BackupMade = { archive: string; bytes: number; counts: Record<string, RowCountRange> };

async function stepBackup(run: WorkdayRun, epoch: number, runDeadline: number): Promise<BackupMade | null> {
  const runBackup = deps().runBackup ?? defaultBackup;
  const advance = deps().advanceBackupNextRun ?? defaultAdvanceBackupNextRun;
  const rowCounts = deps().rowCounts ?? defaultRowCounts;
  let before: Record<string, number> = {};
  try { before = rowCounts(); } catch { before = {}; }
  const outcome = await withStepTimeout(STEP_LIMIT_MS.backup, runDeadline, () => runBackup());
  if (stopped(run)) return null;
  if (outcome.timedOut) {
    finishStep(run, 'backup', epoch, 'timeout', 'backup step reached its time limit');
    return null;
  }
  if (outcome.error) {
    finishStep(run, 'backup', epoch, 'failed', outcome.error);
    return null;
  }
  const { out, bytes } = outcome.value!;
  if (!out || !existsSync(out)) {
    finishStep(run, 'backup', epoch, 'failed', 'backup archive missing after the run');
    return null;
  }
  let size = 0;
  try { size = statSync(out).size; } catch { size = 0; }
  if (size <= 0 || bytes <= 0) {
    finishStep(run, 'backup', epoch, 'failed', 'backup archive is empty');
    return null;
  }
  let after: Record<string, number> = {};
  try { after = rowCounts(); } catch { after = {}; }
  // The copy was taken somewhere between the two readings: its count lies between them.
  const counts: Record<string, RowCountRange> = {};
  for (const [table, a] of Object.entries(before)) {
    const b = after[table];
    if (b !== undefined) counts[table] = { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const made: BackupMade = { archive: out, bytes, counts };
  try { advance(); } catch (err) {
    finishStep(run, 'backup', epoch, 'failed', `archive ok but next_run_at not moved: ${(err as Error).message}`);
    return made;
  }
  finishStep(run, 'backup', epoch, 'done', `archive ${out} (${bytes} bytes); nightly next_run_at moved`);
  return made;
}

async function defaultBackupCheck(opts: {
  archive: string;
  bytes: number;
  counts: Readonly<Record<string, RowCountRange>>;
  timeoutMs: number;
}): Promise<BackupCheckOutcome> {
  let dbBytes: number | null = null;
  try { dbBytes = statSync(join(TIMON_HOME, 'timon.db')).size; } catch { dbBytes = null; }
  return verifyBackup({ ...opts, dbBytes, tarPin: config().host.binaries.tar ?? null });
}

/** A failed check is loud: the archive stays (so do the older ones), but nobody may think it is proven. */
function notifyBackupCheckFailed(detail: string): void {
  try {
    createNotification({
      type: 'alert',
      title: 'Backup check failed',
      body: `The backup just made did not pass its check: ${detail}. The archive and the older backups were kept; make a new backup and look at this one before relying on it.`,
      source: 'backup',
      anchor: 'backup:check',
      message: daemonMessage('backup_check_failed', { detail }),
    });
  } catch (err) {
    console.error(`[workday-end] backup check notice not written: ${(err as Error).message}`);
  }
}

async function stepBackupCheck(
  run: WorkdayRun,
  epoch: number,
  runDeadline: number,
  made: BackupMade | null,
): Promise<void> {
  if (!made) {
    finishStep(run, 'backup-check', epoch, 'skipped', 'no new archive to check: the backup did not finish');
    return;
  }
  const check = deps().runBackupCheck ?? defaultBackupCheck;
  const deadline = Math.min(nowMs() + STEP_LIMIT_MS['backup-check'], runDeadline);
  const outcome = await withStepTimeout(STEP_LIMIT_MS['backup-check'], runDeadline, () =>
    check({ archive: made.archive, bytes: made.bytes, counts: made.counts, timeoutMs: Math.max(0, deadline - nowMs()) }));
  if (stopped(run)) return;
  if (outcome.timedOut) {
    finishStep(run, 'backup-check', epoch, 'timeout', 'time limit reached');
    return;
  }
  if (outcome.error) {
    finishStep(run, 'backup-check', epoch, 'failed', `the check could not run (${outcome.error.slice(0, 200)})`);
    notifyBackupCheckFailed('the check could not run');
    return;
  }
  const value = outcome.value!;
  finishStep(run, 'backup-check', epoch, value.state, value.detail);
  if (value.state === 'failed') notifyBackupCheckFailed(value.detail);
}

async function runSteps(run: WorkdayRun): Promise<void> {
  const runDeadline = Date.parse(run.deadlineAt);
  // Every step before the backup stops early enough that the backup, the most important one, still gets its turn,
  // and the backup stops early enough that its check does.
  const afterBackup = runDeadline - STEP_LIMIT_MS['backup-check'];
  const beforeBackup = afterBackup - STEP_LIMIT_MS.backup;
  // The time the night shift added to this run belongs to it alone: the other steps end where they did before.
  const nightExtra = Math.max(0, runDeadline - Date.parse(run.startedAt) - RUN_LIMIT_MS);
  let made: BackupMade | null = null;
  const heartbeat = setInterval(() => {
    if (stopped(run)) return;
    const live = getWorkdayRun(run.id);
    if (live && (live.state === 'running' || live.state === 'ready')) publishProgress(live);
  }, CONTRACT_HEARTBEAT_MS);
  heartbeat.unref?.();

  try {
    for (const id of WORKDAY_END_STEPS) {
      if (stopped(run)) break;
      const bound = id === 'backup-check' ? runDeadline : id === 'backup' ? afterBackup
        : id === 'night' ? beforeBackup : beforeBackup - nightExtra;
      if (nowMs() >= runDeadline) {
        // Mark remaining waiting steps as timeout/skipped under the run limit.
        for (const step of run.steps) {
          if (step.state === 'waiting') {
            step.state = 'timeout';
            step.detail = nightExtra > 0 ? 'run reached its time limit' : 'run reached the 2-hour limit';
            step.endedAt = new Date(nowMs()).toISOString();
          }
        }
        persist(run);
        break;
      }
      if (nowMs() >= bound) {
        const step = stepById(run, id);
        step.state = 'timeout';
        step.detail = 'left out: the time is kept for the backup';
        step.endedAt = new Date(nowMs()).toISOString();
        persist(run);
        continue;
      }
      const epoch = beginStep(run, id);
      if (id === 'missions') await stepMissions(run, epoch, bound);
      else if (id === 'judge') await stepJudge(run, epoch, bound);
      else if (id === 'cleanup') await stepCleanup(run, epoch, bound);
      else if (id === 'cli-update') await stepCliUpdate(run, epoch, bound);
      else if (id === 'note-links') await stepNoteLinks(run, epoch, bound);
      else if (id === 'unsaved') await stepUnsaved(run, epoch, bound);
      else if (id === 'finish') await stepFinish(run, epoch, bound);
      else if (id === 'news') await stepNews(run, epoch, bound);
      else if (id === 'memory' || id === 'dream') await stepThinking(run, epoch, bound, id);
      else if (id === 'adviser') await stepAdviser(run, epoch, bound);
      else if (id === 'night') await stepNight(run, epoch, bound);
      else if (id === 'backup') made = await stepBackup(run, epoch, bound);
      else if (id === 'backup-check') await stepBackupCheck(run, epoch, bound, made);
    }
  } finally {
    clearInterval(heartbeat);
  }

  // Cancelled, replaced or restarted meanwhile: the row, the contract and the hold belong to someone else now.
  if (stopped(run)) return;
  // The evening is done: what was reported before it began is cleared. What it raised itself (a failed
  // backup check) and the morning briefing are newer and stay.
  try { dismissNewsBefore(Date.parse(run.startedAt)); } catch (err) {
    console.error(`[workday-end] notifications not cleared: ${(err as Error).message}`);
  }
  const live = getWorkdayRun(run.id) ?? run;
  live.state = 'ready';
  live.endedAt = new Date(nowMs()).toISOString();
  // Ready means the power-off may proceed; dispatch stays held through the countdown, then the timer lets go.
  persist(live);
  armRelease(live);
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
  const deadlineAt = new Date(startedAtMs + RUN_LIMIT_MS + nightShiftExtraMs(opts.probe)).toISOString();
  const run = createWorkdayRun({
    probe: opts.probe,
    startedAt: new Date(startedAtMs).toISOString(),
    deadlineAt,
  });
  disarmRelease();
  // Active from the start, so a cancel while the guard task starts is seen and the run can be stopped.
  activeRunId = run.id;
  // Contract first, then the guard task (exact start order).
  publishContract(run);

  const startGuard = deps().startGuardTask ?? startScheduledTask;
  const started = await startGuard(task);
  // Cancelled (or replaced) while the guard task started: stop here, set no hold, save nothing.
  if (stopped(run)) return { ok: true, run: getWorkdayRun(run.id) ?? run };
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
  void runSteps(run).catch((err) => {
    console.error(`[workday-end] run failed: ${(err as Error).message}`);
    if (stopped(run)) return;
    const live = getWorkdayRun(run.id);
    if (live && live.state === 'running') {
      live.state = 'ready';
      live.endedAt = new Date(nowMs()).toISOString();
      for (const step of live.steps) {
        if (step.state !== 'waiting' && step.state !== 'running') continue;
        step.detail = step.state === 'waiting' ? 'not run: the evening run stopped early' : 'the evening run stopped early';
        step.state = 'failed';
        step.endedAt = live.endedAt;
      }
      persist(live);
      armRelease(live);
    }
  });
  return { ok: true, run: getWorkdayRun(run.id) ?? run };
}

/** Tells the guard to stand down for a run this process no longer drives: only the contract changes. */
function cancelContractOf(run: WorkdayRun): void {
  const contract = readWorkdayEndContract();
  if (!contract || contract.runId !== run.id || contract.state === 'cancelled') return;
  writeWorkdayEndContract({ ...contract, state: 'cancelled', updatedAt: new Date(nowMs()).toISOString() });
}

export function cancelWorkdayEnd(): { ok: true; run: WorkdayRun | null } | { ok: false; code: string; message: string } {
  const id = activeRunId ?? latestWorkdayRun()?.id ?? null;
  if (!id) return { ok: false, code: 'workday_end_idle', message: 'no workday-end run to cancel' };
  const run = getWorkdayRun(id);
  if (!run) return { ok: false, code: 'workday_end_idle', message: 'no workday-end run to cancel' };
  if (run.state === 'cancelled') return { ok: true, run };
  if (activeRunId !== run.id) {
    // Not driven by this process. An interrupted run keeps its row (it is what happened), but the guard may
    // still be counting down for it. A finished one is no false report either: only the contract changes.
    cancelContractOf(run);
    return { ok: true, run };
  }
  disarmRelease();
  abortNight('cancelled by the person');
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
 * is never restored. The contract is left alone: a restart after a crash must not
 * tell the guard to stand down, it sees the stale file and powers the PC off.
 */
export function recoverWorkdayEndOnBoot(): WorkdayRun[] {
  clearHold();
  disarmRelease();
  activeRunId = null;
  stepEpoch += 1;
  bootAtMs = nowMs();
  try {
    recoverNightShiftOnBoot();
  } catch (err) {
    console.error(`[workday-end] night shift not recovered: ${(err as Error).message}`);
  }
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
    out.push(run);
  }
  return out;
}

export type WorkdayEndStatus = {
  configured: boolean;
  guardTask: string | null;
  cliUpdateTask: string | null;
  hold: boolean;
  /** The latest run, only while this process drives it. */
  current: WorkdayRun | null;
  last: WorkdayRun | null;
  guard: WorkdayGuardState | null;
  contract: WorkdayEndContract | null;
  /** True when a cancel still does something: the active run, or a guard that is still counting for an earlier one. */
  cancellable: boolean;
};

function guardStillCountsFor(run: WorkdayRun, guard: WorkdayGuardState | null, contract: WorkdayEndContract | null): boolean {
  if (!guard || guard.runId !== run.id) return false;
  if (guard.state !== 'watching' && guard.state !== 'countdown') return false;
  if (contract && contract.runId === run.id && contract.state === 'cancelled') return false;
  const at = Date.parse(guard.at);
  const fresh = Number.isFinite(at) && at >= bootAtMs;
  return fresh || nowMs() < Date.parse(run.deadlineAt);
}

export function workdayEndStatus(): WorkdayEndStatus {
  const last = latestWorkdayRun();
  const active = last !== null && activeRunId === last.id;
  const current = active && last && (last.state === 'running' || last.state === 'ready') ? last : null;
  const guard = readWorkdayGuardState();
  const contract = readWorkdayEndContract();
  const orphan = last !== null && !active && last.state !== 'cancelled' && guardStillCountsFor(last, guard, contract);
  return {
    configured: workdayEndConfigured(),
    guardTask: workdayEndGuardTaskName() || null,
    cliUpdateTask: workdayEndCliUpdateTaskName() || null,
    hold: isWorkdayEndDispatchHeld(),
    current,
    last,
    guard,
    contract,
    cancellable: current !== null || orphan,
  };
}

/** Test-only: reset in-memory orchestration state. */
export function resetWorkdayEndForTest(): void {
  clearHold();
  disarmRelease();
  activeRunId = null;
  stepEpoch = 0;
  bootAtMs = Date.now();
  testDeps = null;
}
