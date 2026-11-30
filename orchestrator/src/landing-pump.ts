/**
 * Lands the results fenced missions submitted (P16 §2.5, P16d-5).
 *
 * A row of `task_landings` with a result moves `result_submitted` →
 * `imported` (the slot's `out\result.bundle`, through Timon's quarantine, into
 * `refs/timon/staging/<missionId>`) → `landed` (compare-and-swap onto the
 * base, local mode only). Then the task closes DONE with the landed sha and
 * the person reads "taken over as <sha>".
 *
 * Every move is the conditional `moveLanding`, and one pass runs at a time
 * (a promise latch): a restart between import and landing resumes at the
 * landing, and two passes never land the same row. A failure leaves the task
 * IN_PROGRESS with the row `landing_failed` and its reason; the next pass
 * tries again (reconciliation and every submission start one). A base that
 * moved sends the task back to PENDING once for a new integration, and blocks
 * it the second time.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './agent-config.js';
import { daemonMessage } from './daemon-message.js';
import { dbApi, type TaskRow } from './db.js';
import { baseBundleDir, windowsFenceOn, winfenceGitDir } from './fenced-landing.js';
import { importResultBundle } from './host/windows-bundle.js';
import { WindowsFenceManifestSchema, type WorkerSlotId } from './host/windows-fence-manifest.js';
import { landStaged } from './host/windows-landing.js';
import { notifyUser } from './notify.js';
import { landingsToResume, moveLanding, type LandingState, type TaskLanding } from './task-landings.js';

/** Largest result bundle Timon copies out of a slot. */
export const RESULT_BUNDLE_MAX_BYTES = 512 * 1024 * 1024;
/** The ref the mission's `git bundle create … HEAD` names. */
export const RESULT_BUNDLE_REF = 'HEAD';
/** Moves of the base a submitted result survives: the next one blocks the task. */
const BASE_MOVES_RETRIED = 1;

export type LandingPumpDeps = {
  enabled(): boolean;
  /** The slot root the fence manifest names; null when it names none. */
  slotRoot(slot: WorkerSlotId): string | null;
  /** The repository the task's base lives in. */
  repoOf(task: TaskRow): string | null;
  /** Timon's own folder for quarantine and staging. */
  gitDir(): string;
  /** Records the sha and closes the task DONE. */
  close(task: TaskRow, sha: string, base: string): Promise<void>;
};

function manifestSlotRoot(slot: WorkerSlotId): string | null {
  try {
    const manifest = WindowsFenceManifestSchema.parse(JSON.parse(readFileSync(join(winfenceGitDir(), 'manifest.json'), 'utf8')));
    return manifest.slots.find((s) => s.id === slot)?.root ?? null;
  } catch {
    return null;
  }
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

const defaults: LandingPumpDeps = {
  enabled: windowsFenceOn,
  slotRoot: manifestSlotRoot,
  repoOf: (task) => {
    try { return loadConfig(task.agent_name).cwd ?? null; } catch { return null; }
  },
  gitDir: winfenceGitDir,
  close: closeLanded,
};

let deps: LandingPumpDeps = defaults;

/** Tests: replaces some dependencies; `null` restores the defaults. */
export function setLandingPumpDepsForTest(next: Partial<LandingPumpDeps> | null): void {
  deps = next ? { ...defaults, ...next } : defaults;
}

let running: Promise<void> | null = null;
let again = false;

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
      source: join(root, 'out', 'result.bundle'),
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
    await deps.close(task, landed.landedSha, row.base_branch);
    return;
  }
  if (landed.code === 'base_moved') return baseMoved(row, task);
  // checkout_dirty, ref_failed…: the task stays in progress, the next pass tries again.
  return fail(row, state, landed.reason);
}

function fail(row: TaskLanding, from: LandingState, reason: string): void {
  if (!moveLanding(row.task_id, from, 'landing_failed', { reason })) return;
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
