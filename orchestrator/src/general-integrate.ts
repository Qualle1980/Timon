/**
 * The General integrates a reviewed task branch into its base (04/12/2026).
 *
 * The rule of the maintainer's setup: only the General goes to the base, never a
 * worker. With the Windows worker fence on and a main agent seated, the merge
 * task a passed review creates (`verification-loop.ts`) is the General's and is
 * not dispatched to a mission (`awaitsGeneral`). The General checks, then calls
 * `task_integrate` (`POST /api/tasks/:id/integrate`), and the daemon does the
 * rest, as the Claude main session does with its guarded merge command:
 *
 *   1. the review still approves the branch as it stands (`approvalRefusal`);
 *   2. `git merge --no-ff` of the task branch onto the CURRENT base tip, in a
 *      temporary worktree; a conflict is aborted and blocks the merge task with
 *      the files, so the General asks a worker to bring the branch up to date;
 *   3. the base moves by compare-and-swap (`moveBranchCas`): a person's dirty
 *      checkout of it refuses, nothing moves;
 *   4. the merge guard proves the result (`mergeCloseRefusal`), then the merge
 *      task closes DONE with the sha through the usual close, so the doc task
 *      and the job's landing follow as for any merge.
 *
 * A package of a work plan landed by pull request (`plan-pr.ts`) is merged the
 * same way into the plan's branch, which is then pushed to the plan's pull
 * request; merging that pull request stays the person's act on the forge. Any
 * other job that lands through a pull request or an integration branch is
 * refused with its reason.
 */
import { join } from 'node:path';
import { dbApi, type TaskRow } from './db.js';
import { mergeCloseRefusal, mergeSourceBranches, reviewSources, taskRepo } from './code-gate.js';
import { approvalRefusal } from './merge-gate.js';
import { windowsFenceOn } from './fenced-landing.js';
import { mainAgentName } from './main-agent.js';
import { mergeBranchInTemp, moveBranchCas } from './host/windows-landing.js';
import { integrateMergeMessage, WORKTREES_ROOT } from './worktree.js';
import { usesIntegrationBranch } from './git-integration.js';
import { apiError } from './api-error.js';
import { planIntegration, planOfPlanBranch, publishPlanBranch, type PlanPublishDeps } from './plan-pr.js';

/** `tasks.landing` of a merge task that waits for the General. */
export const GENERAL_LANDING = 'general';

/** Whether a passed review's merge goes to the General: the worker fence is on and a main agent is seated. */
export function generalIntegrates(): boolean {
  return windowsFenceOn() && mainAgentName() !== null;
}

/** A merge task the General integrates: never dispatched to a mission. */
export function awaitsGeneral(task: Pick<TaskRow, 'type' | 'landing'>): boolean {
  return task.type === 'merge' && task.landing === GENERAL_LANDING;
}

export type IntegrateResult =
  /**
   * For a package of a work plan: `published`, whether the forge shows the
   * plan's branch with it (false: it waits in the outbox, tried again), and
   * `note`, what reaching the plan's pull request gave.
   */
  | { ok: true; sha: string; base: string; branch: string; published?: boolean; note?: string }
  | { ok: false; status: 404 | 409; body: ReturnType<typeof apiError>; reason: string };

/** Each caller builds its body with a literal code: the app's catalogue of codes reads them (`api-error-codes.test.ts`). */
const refuse = (status: 404 | 409, body: ReturnType<typeof apiError>): IntegrateResult => ({ ok: false, status, body, reason: body.error });

function alreadyMerged(task: TaskRow): IntegrateResult {
  const sha = task.merged_commit_sha ?? 'no sha';
  return refuse(409, apiError('task_already_merged', `task ${task.id.slice(0, 8)} is already integrated (${sha})`, { sha }));
}

/** One integration at a time per repository: two would race for the same base. */
const running = new Map<string, Promise<unknown>>();

export async function integrateTaskBranch(taskId: string, publish: PlanPublishDeps = {}): Promise<IntegrateResult> {
  const task = dbApi.getTask(taskId);
  if (!task) return refuse(404, apiError('task_not_found', 'Task not found.'));
  if (!awaitsGeneral(task)) {
    return refuse(409, apiError('task_not_general_merge', `task ${taskId.slice(0, 8)} is not a merge task waiting for the General`));
  }
  if (task.status === 'DONE') return alreadyMerged(task);
  const repo = chainRepo(task);
  if (!repo) return refuse(409, apiError('integrate_no_repository', 'the task has no repository to integrate in'));
  const previous = running.get(repo) ?? Promise.resolve();
  const turn = previous.catch(() => undefined).then(() => integrate(task, repo, publish));
  running.set(repo, turn);
  try {
    return await turn;
  } finally {
    if (running.get(repo) === turn) running.delete(repo);
  }
}

async function integrate(stale: TaskRow, repo: string, publish: PlanPublishDeps): Promise<IntegrateResult> {
  // Read again inside the lock: an integration before this one may have closed it.
  const task = dbApi.getTask(stale.id) ?? stale;
  if (task.status === 'DONE') return alreadyMerged(task);
  // A package of a work plan landed by pull request goes into the plan's branch
  // (one pull request per plan): a local merge there, then a push to the plan's
  // pull request. Any other job on an integration branch is still refused.
  const plan = task.integration_mode === 'pr' && task.landing !== 'pr' && task.base_branch
    ? planOfPlanBranch(task, task.base_branch) : null;
  if (!plan && (task.integration_mode === 'pr' || task.landing === 'pr' || usesIntegrationBranch(task.integration_mode))) {
    return refuse(409, apiError('integrate_remote_not_yet', 'this job lands through a pull request or an integration branch: the General integrates local task branches and packages of a work plan only'));
  }
  const deps = depTasks(task);
  const open = deps.filter((d) => d.status !== 'DONE');
  if (open.length > 0) {
    const waiting = open.map((d) => `${d.type} ${d.id.slice(0, 8)} (${d.status})`).join(', ');
    return refuse(409, apiError('integrate_deps_open', `the merge waits for ${waiting}`, { waiting }));
  }
  for (const review of deps.filter((d) => d.type === 'review')) {
    const held = approvalRefusal(review, reviewSources(review.id), (id) => dbApi.listTasksByVerificationRoot(id));
    if (held) return refuse(409, apiError('integrate_not_approved', held.reason, { reason: held.reason }));
  }
  const sources = mergeSourceBranches(task);
  if (sources.length === 0) {
    return refuse(409, apiError('integrate_branch_unknown', 'no task branch found in the merge task\'s dependencies'));
  }
  if (sources.length > 1) {
    const branches = sources.join(', ');
    return refuse(409, apiError('integrate_branches_several', `several branches to integrate (${branches}): integrate them one task at a time`, { branches }));
  }
  const branch = sources[0]!;
  const base = task.base_branch ?? 'main';

  const merged = await mergeBranchInTemp({
    repo,
    base,
    branch,
    tempPath: join(WORKTREES_ROOT, `integrate-${task.id}`),
    message: integrateMergeMessage(base),
  });
  if (!merged.ok) {
    if (merged.code === 'conflict') {
      const reason = `The General's integration stopped on a conflict: ${merged.reason}. `
        + `Nothing moved in ${base}. Have a worker bring ${branch} up to date with ${base} (a code task on that branch), then integrate again.`;
      dbApi.updateTaskStatus(task.id, 'BLOCKED', { blockedReason: reason });
      console.warn(`[general-integrate] merge ${task.id} → BLOCKED: ${merged.reason}`);
      return refuse(409, apiError('integrate_conflict', reason, { branch, base, files: merged.files?.slice(0, 10).join(', ') ?? '' }));
    }
    return refuse(409, apiError('integrate_git_failed', merged.reason, { reason: merged.reason }));
  }

  // The outbox first (transactional outbox): the commit to publish is recorded
  // before the plan's branch moves, so a daemon stopped between the move and
  // the push still knows what the pull request lacks (`plan-publish-outbox.ts`).
  const outbox = plan?.branch ? planIntegration(plan, plan.branch, repo) : undefined;
  if (outbox) dbApi.setIntegrationPublishPending(outbox.id, merged.mergeSha);
  const moved = await moveBranchCas({ repo, branch: base, oldSha: merged.baseSha, newSha: merged.mergeSha });
  if (!moved.ok && outbox) dbApi.clearIntegrationPublishPending(outbox.id, merged.mergeSha);
  if (!moved.ok) {
    if (moved.code === 'base_moved') return refuse(409, apiError('integrate_base_moved', `${base} moved during the integration: integrate again`, { base }));
    if (moved.code === 'checkout_dirty') return refuse(409, apiError('integrate_checkout_dirty', moved.reason, { reason: moved.reason }));
    return refuse(409, apiError('integrate_git_failed', moved.reason, { reason: moved.reason }));
  }

  // The merge guard proves what landed, as for a merger's close, in the chain's
  // repository: the General's own folder is no checkout of the project.
  const guard = mergeCloseRefusal({ ...task, worktree_path: repo }, merged.mergeSha);
  if (guard) {
    // A merge the guard did not prove is no package to publish on its own.
    if (outbox) dbApi.clearIntegrationPublishPending(outbox.id, merged.mergeSha);
    const reason = `${base} now holds ${merged.mergeSha}, but the merge guard refuses to close: ${guard}`;
    dbApi.updateTaskStatus(task.id, 'BLOCKED', { blockedReason: reason });
    console.error(`[general-integrate] merge ${task.id}: ${reason}`);
    return refuse(409, apiError('merge_not_proven', reason, { detail: guard }));
  }
  dbApi.setTaskMergedSha(task.id, merged.mergeSha);
  const fresh = dbApi.getTask(task.id) ?? { ...task, merged_commit_sha: merged.mergeSha };
  // Late: the kanban routes import this module.
  const { closeTask } = await import('./plugins-bundled/kanban/routes.js');
  closeTask(task.id, fresh, 'DONE', { doneComment: `Integrated by the General: ${branch} into ${base} as ${merged.mergeSha}` });
  console.log(`[general-integrate] merge ${task.id}: ${branch} → ${base} as ${merged.mergeSha}`);
  if (!plan) return { ok: true, sha: merged.mergeSha, base, branch };
  // The package is in the plan's branch whatever the forge answers next: the
  // pull request shows it once pushed, and reaches the target only by the
  // person's merge there.
  const published = await publishPlanBranch(dbApi.getPlan(plan.id) ?? plan, repo, publish);
  if (!published.pushed) console.warn(`[general-integrate] merge ${task.id}: ${published.detail}`);
  return { ok: true, sha: merged.mergeSha, base, branch, published: published.pushed, note: published.detail };
}

/**
 * The repository the chain's code lives in: its code task's checkout (the
 * review worktree of a fenced result is a linked worktree of the project), else
 * that coder's folder. Never the merge task's own agent folder: the General
 * works in no project.
 */
function chainRepo(task: TaskRow): string | null {
  for (const dep of depTasks(task)) {
    const code = dep.type === 'code' ? dep
      : dep.type === 'review' && dep.verification_root_id ? dbApi.getTask(dep.verification_root_id) ?? null
        : null;
    const repo = code ? taskRepo(code) : null;
    if (repo) return repo;
  }
  return null;
}

function depTasks(task: TaskRow): TaskRow[] {
  let ids: string[] = [];
  try { ids = JSON.parse(task.deps) as string[]; } catch { /* no deps */ }
  return ids.map((id) => dbApi.getTask(id)).filter((t): t is TaskRow => !!t);
}
