/**
 * Lands the results fenced missions submitted (P16 §2.5, P16d-5).
 *
 * A row of `task_landings` with a result moves `result_submitted` →
 * `imported` (the slot's `out\result.bundle`, through Timon's quarantine, into
 * `refs/timon/staging/<missionId>`) → `landed`.
 *
 * A `code` task lands on its task branch (`timon/task/<id>`, the chain's for a
 * repair iteration) with a review worktree, and closes DONE without a merged
 * sha: its pipeline's review follows, and only the General integrates it. A
 * worker's code never moves the base (live run of 04/12/2026: three results
 * landed in main unreviewed, and each landing sent the others back).
 * A `merge` task lands compare-and-swap onto the base (local mode only), and
 * closes DONE with the landed sha: "taken over as <sha>".
 *
 * Every move is the conditional `moveLanding`, and one pass runs at a time
 * (a promise latch): a restart between import and landing resumes at the
 * landing, and two passes never land the same row. A failure leaves the task
 * IN_PROGRESS with the row `landing_failed` and its reason; the next pass
 * tries again (reconciliation and every submission start one), and the same
 * failure several passes in a row blocks the task with the result kept. A base that
 * moved sends the task back to PENDING once for a new integration, and blocks
 * it the second time.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfig } from './agent-config.js';
import { daemonMessage } from './daemon-message.js';
import { dbApi, type TaskRow } from './db.js';
import { baseBundleDir, resultBundlePath, windowsFenceOn, winfenceGitDir } from './fenced-landing.js';
import { importResultBundle } from './host/windows-bundle.js';
import { WindowsFenceManifestSchema, type WorkerSlotId } from './host/windows-fence-manifest.js';
import { landStaged, landStagedOnBranch } from './host/windows-landing.js';
import { WORKTREES_ROOT } from './worktree.js';
import { notifyUser } from './notify.js';
import { sweepSlotMissionFolders } from './slot-mission-cleanup.js';
import { landingsToResume, moveLanding, type LandingState, type TaskLanding } from './task-landings.js';

/** Largest result bundle Timon copies out of a slot. */
export const RESULT_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
/** The ref the mission's `git bundle create … HEAD` names. */
export const RESULT_BUNDLE_REF = 'HEAD';
/** Moves of the base a submitted result survives: the next one blocks the task. */
const BASE_MOVES_RETRIED = 1;
/**
 * Passes in a row a result may fail to land for the same reason before its task goes BLOCKED.
 * App-Test 8 (05/12/2026): four results failed every pass for one cause, the task stayed
 * IN_PROGRESS and nobody but a notification knew; BLOCKED wakes the General.
 */
export const LANDING_FAILURES_BEFORE_BLOCK = 3;

export type LandingPumpDeps = {
  enabled(): boolean;
  /** The slot root the fence manifest names; null when it names none. */
  slotRoot(slot: WorkerSlotId): string | null;
  /** The repository the task's base lives in. */
  repoOf(task: TaskRow): string | null;
  /** Timon's own folder for quarantine and staging. */
  gitDir(): string;
  /** Records the sha and closes the task DONE (a `merge` task: its base moved). */
  close(task: TaskRow, sha: string, base: string): Promise<void>;
  /** Closes a `code` task DONE with its result on its task branch: its review follows. */
  closeForReview(task: TaskRow, sha: string, branch: string): Promise<void>;
};

/**
 * The task branch a fenced code task's result lands on: the one its chain
 * already has (a repair iteration inherits the root's), else its own.
 */
export function taskBranchOf(task: Pick<TaskRow, 'id' | 'branch_name'>): string {
  return task.branch_name?.startsWith(TASK_BRANCH_PREFIX) ? task.branch_name : `${TASK_BRANCH_PREFIX}${task.id}`;
}

/**
 * Where the review reads the result: the chain's worktree when it already has
 * one, else the folder an unfenced task of this id would get. Never the empty
 * folder the fenced launch works from (`winfence-<task>`), which is no checkout.
 */
function reviewWorktreeOf(task: Pick<TaskRow, 'id' | 'worktree_path'>): string {
  const own = task.worktree_path;
  if (own && !basename(own).startsWith('winfence-') && dirname(resolve(own)) === resolve(WORKTREES_ROOT)) return own;
  return join(WORKTREES_ROOT, task.id);
}

const TASK_BRANCH_PREFIX = 'timon/task/';

function manifestSlotRoot(slot: WorkerSlotId): string | null {
  try {
    const manifest = WindowsFenceManifestSchema.parse(JSON.parse(readFileSync(join(winfenceGitDir(), 'manifest.json'), 'utf8')));
    return manifest.slots.find((s) => s.id === slot)?.root ?? null;
  } catch {
    return null;
  }
}

/**
 * After a result is landed (imported out of the slot), the mission's folder in
 * that slot is no longer needed: drop it when the mission is finished.
 */
function cleanupLandedSlotFolder(row: TaskLanding): void {
  const root = deps.slotRoot(row.slot);
  if (!root) return;
  const mission = dbApi.getMission(row.mission_id);
  if (!mission || mission.status === 'running' || mission.ended_at == null) return;
  sweepSlotMissionFolders({
    slotRoots: [root],
    missionIds: [row.mission_id],
    lifeOf: (id) => {
      const m = dbApi.getMission(id);
      if (!m) return null;
      return { live: m.status === 'running' || m.ended_at == null, endedAt: m.ended_at };
    },
    landingHolds: () => false,
    minAgeMs: 0,
  });
}

async function closeLanded(task: TaskRow, sha: string, base: string): Promise<void> {
  dbApi.setTaskMergedSha(task.id, sha);
  const fresh = dbApi.getTask(task.id) ?? { ...task, merged_commit_sha: sha };
  // Late: the kanban routes import this module (a submission starts a pass).
  const { closeTask } = await import('./plugins-bundled/kanban/routes.js');
  closeTask(task.id, fresh, 'DONE', { doneComment: `Taken over as ${sha}` });
  notifyUser(`Result taken over as ${sha}`, `Timon landed the submitted result of task "${task.title}" on ${base}.`, {
    taskId: task.id,
    type: 'report',
    message: daemonMessage('task_result_taken_over', { sha, title: task.title, base }),
  });
}

async function closeOnBranch(task: TaskRow, sha: string, branch: string): Promise<void> {
  const { closeTask } = await import('./plugins-bundled/kanban/routes.js');
  closeTask(task.id, task, 'DONE', { doneComment: `Result ${sha} on branch ${branch}, up for review` });
  notifyUser(`Result ready for review: ${task.title}`, `Timon put the submitted result of task "${task.title}" on branch ${branch}. It is reviewed before anything reaches ${task.base_branch ?? 'the base'}.`, {
    taskId: task.id,
    type: 'report',
  });
}

const defaults: LandingPumpDeps = {
  enabled: windowsFenceOn,
  slotRoot: manifestSlotRoot,
  repoOf: (task) => {
    try { return loadConfig(task.agent_name).cwd ?? null; } catch { return null; }
  },
  gitDir: winfenceGitDir,
  close: closeLanded,
  closeForReview: closeOnBranch,
};

let deps: LandingPumpDeps = defaults;

/** Tests: replaces some dependencies; `null` restores the defaults. */
export function setLandingPumpDepsForTest(next: Partial<LandingPumpDeps> | null): void {
  deps = next ? { ...defaults, ...next } : defaults;
}

let running: Promise<void> | null = null;
let again = false;
/**
 * The last failure of each task's landing and how many passes in a row gave it. In memory:
 * a restart only grants a few more passes, and the table keeps its shape.
 */
const failures = new Map<string, { reason: string; count: number }>();

/** One pass over the rows to resume; a call during a pass runs one more after it. */
export function pumpLandings(): Promise<void> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      do {
        again = false;
        await pass();
      } while (again);
    } finally {
      running = null;
    }
  })();
  return running;
}

async function pass(): Promise<void> {
  if (!deps.enabled()) return;
  for (const row of landingsToResume()) {
    try {
      await pumpOne(row);
    } catch (err) {
      console.error(`[landing-pump] task ${row.task_id}: ${(err as Error).message}`);
    }
  }
}

async function pumpOne(row: TaskLanding): Promise<void> {
  const task = dbApi.getTask(row.task_id);
  // Closed or blocked by a person meanwhile: their decision stands.
  if (!task || task.status !== 'IN_PROGRESS' || !row.result_sha) return;
  const gitDir = deps.gitDir();
  const stagingRepo = join(gitDir, 'staging.git');
  let state: LandingState = row.state;

  if (state !== 'imported') {
    const root = deps.slotRoot(row.slot);
    if (!root) return fail(row, state, `worker slot ${row.slot} is not in the fence manifest`);
    const baseBundle = join(baseBundleDir(task.id), 'base.bundle');
    const imported = await importResultBundle({
      source: resultBundlePath(root, row.mission_id),
      missionId: row.mission_id,
      expectedSha: row.result_sha,
      baseSha: row.base_sha,
      branch: RESULT_BUNDLE_REF,
      maxBytes: RESULT_BUNDLE_MAX_BYTES,
      quarantineDir: join(gitDir, 'quarantine'),
      stagingRepo,
      ...(existsSync(baseBundle) ? { baseBundle } : {}),
    });
    if (!imported.ok) return fail(row, state, `result import failed (${imported.code}): ${imported.reason}`);
    if (!moveLanding(row.task_id, state, 'imported', { reason: null })) return;
    state = 'imported';
  }

  const repo = deps.repoOf(task);
  if (!repo) return fail(row, state, 'the task\'s agent has no repository folder to land in');
  // A worker's code never moves the base (only the General integrates): it lands on its
  // task branch and goes through the review its pipeline asks for, like an unfenced task.
  if (task.type === 'code') {
    const branch = taskBranchOf(task);
    const worktreePath = reviewWorktreeOf(task);
    const onBranch = await landStagedOnBranch({
      repo,
      stagingRepo,
      stagingRef: `refs/timon/staging/${row.mission_id}`,
      branch,
      resultSha: row.result_sha,
      worktreePath,
    });
    if (!onBranch.ok) return fail(row, state, onBranch.reason);
    if (!moveLanding(row.task_id, 'imported', 'landed', { landed_sha: onBranch.landedSha, reason: null })) return;
    failures.delete(row.task_id);
    cleanupLandedSlotFolder(row);
    // The review reads `base...HEAD` in this worktree (`verification-loop.ts`): set before the close.
    dbApi.setTaskWorktree(task.id, worktreePath, branch, task.base_branch ?? row.base_branch);
    await deps.closeForReview(dbApi.getTask(task.id) ?? task, onBranch.landedSha, branch);
    return;
  }
  const landed = await landStaged({
    repo,
    stagingRepo,
    stagingRef: `refs/timon/staging/${row.mission_id}`,
    baseBranch: row.base_branch,
    baseSha: row.base_sha,
    resultSha: row.result_sha,
    mode: 'local',
  });
  if (landed.ok) {
    if (!moveLanding(row.task_id, 'imported', 'landed', { landed_sha: landed.landedSha, reason: null })) return;
    failures.delete(row.task_id);
    cleanupLandedSlotFolder(row);
    await deps.close(task, landed.landedSha, row.base_branch);
    return;
  }
  if (landed.code === 'base_moved') return baseMoved(row, task);
  // checkout_dirty, ref_failed…: the task stays in progress, the next pass tries again.
  return fail(row, state, landed.reason);
}

function fail(row: TaskLanding, from: LandingState, reason: string): void {
  if (!moveLanding(row.task_id, from, 'landing_failed', { reason })) return;
  const last = failures.get(row.task_id);
  const count = last?.reason === reason ? last.count + 1 : 1;
  if (count >= LANDING_FAILURES_BEFORE_BLOCK) {
    failures.delete(row.task_id);
    console.warn(`[landing-pump] task ${row.task_id}: result ${row.result_sha} failed to land ${count} times (${reason}): BLOCKED`);
    // The row keeps the result: moved back to In progress, the task lands it at the next pass.
    dbApi.updateTaskStatus(row.task_id, 'BLOCKED', {
      blockedReason: `The submitted result ${row.result_sha} failed to land ${count} times in a row: ${reason}. `
        + 'Remove the cause, then move the task back to In progress: Timon keeps the result and lands it at its next pass.',
    });
    return;
  }
  failures.set(row.task_id, { reason, count });
  // Said once per cause, not at every pass.
  if (row.reason === reason) return;
  console.warn(`[landing-pump] task ${row.task_id}: result ${row.result_sha} not landed: ${reason}`);
  const task = dbApi.getTask(row.task_id);
  notifyUser(`Result not landed yet: ${task?.title ?? row.task_id}`, `${reason}. Timon tries again at its next pass.`, {
    taskId: row.task_id,
    type: 'alert',
  });
}

function baseMoved(row: TaskLanding, task: TaskRow): void {
  const attempts = row.attempts + 1;
  if (!moveLanding(row.task_id, 'imported', 'result_submitted', { result_sha: null, reason: 'base branch moved', attempts })) return;
  if (attempts > BASE_MOVES_RETRIED) {
    dbApi.updateTaskStatus(task.id, 'BLOCKED', {
      blockedReason: `The base branch ${row.base_branch} moved twice while this result waited to land. `
        + `Timon stopped integrating it again: update the task's work onto ${row.base_branch}, then move the task back to Pending.`,
      blockedReasonCode: daemonMessage('task_landing_base_moved', { base: row.base_branch }),
    });
    return;
  }
  console.log(`[landing-pump] task ${task.id}: base ${row.base_branch} moved, back to PENDING for a new integration`);
  dbApi.updateTaskStatus(task.id, 'PENDING', {});
}
