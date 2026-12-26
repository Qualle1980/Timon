/**
 * Verification loop: turns an agent that writes code into a system that
 * produces reliable code, by systematically wiring a code → review (→ code →
 * review ... bounded) cycle after every finished `code` task.
 *
 * Wiring: no listener here any more. `task-chain.ts` owns the single
 * `task_done` subscription and calls `runVerificationChain` — so the chain
 * starts from the task's CLOSURE, no longer from the death of the process that
 * ran it.
 *
 * Why that move (2026-08-21): `mission_complete` is only emitted on idle reap
 * (`TIMON_REAP_IDLE_MS` = 600,000 ms), not on closure. Measured that same
 * morning: review `98e28f1a` closed at 09:47:28 with `changes_requested`, code
 * task iter:2 created at 09:58 — 11 minutes during which the Kanban was empty
 * and the job looked finished. Systematic on every code → review → merge → doc
 * chain, not an edge case.
 *
 * Welcome side effect: the registration-order constraint disappears.
 * `task_done` is published BY the write that sets status=DONE
 * (dbApi.updateTaskStatus / setTaskStatusOnly), so the status is in the
 * database by construction when our handlers run — no more need to register
 * after `startDispatcher()`.
 *
 * Flow:
 *   1. `code` task → DONE with a non-empty diff → automatically spawns a
 *      `review` task on the same worktree (inherited through deps in the
 *      dispatcher). The iteration stays at 1 and `verification_root_id` points
 *      at the original code task.
 *   2. `review` task → DONE → we parse `done_comment` to extract a structured
 *      verdict (`pass` or `changes_requested`).
 *      - `pass` → stop, the merger (or the human) takes over.
 *      - `changes_requested` → respawn a `code` task at iteration N+1, deps on
 *        the review, worktree pre-filled (reuses the root's branch).
 *   3. MAX_ITERATIONS cap. A review that would ask for iteration MAX+1
 *      → we mark the root task BLOCKED with an explicit blocked_reason
 *      (escalation visible on the Kanban). No `ask_user` here: it requires a
 *      live mission_id and a tool_use_id (see permissions.ts), which is
 *      incompatible with a post-mortem trigger on the orchestrator side.
 *
 * Safeguards:
 *   - No second review/merge if one already depends on the task (the agent
 *     may have created it by hand through the timon-task skill). For the
 *     repair iteration the test is stricter: only a `code` task of the SAME
 *     chain at iteration N+1 counts — a series task merely pre-wired behind the
 *     review is not an answer to it (TODO #322).
 *   - Unknown verdict or empty done_comment → no-op + warning (a stall is
 *     preferable to an empty loop).
 *   - `chore`/`doc`/`research` tasks are ignored (code/review only).
 */
import { randomUUID } from 'node:crypto';
import { dbApi, isCodeOnlyPipeline, planItemAcceptance, type TaskRow } from './db.js';
import { loadConfig } from './agent.js';
import { taskProjectSlug } from './task-project.js';
import { readRoles } from './projects.js';
import { inheritedLlm, resolveRoleAgent } from './agent-seed.js';
import { notifyUser } from './notify.js';
import { daemonMessage, type DaemonMessage } from './daemon-message.js';
import { warnSandboxCascadeAhead } from './sandbox-cascade.js';
import { effectiveReviewVerdict, parseReviewDecision, parseReviewVerdict, reviewRanChecks, type ParsedReview, type ReviewDecision } from './review-verdict.js';
import { windowsFenceOn } from './fenced-landing.js';
import { LENS_BRIEF, REVIEW_ROLES, correctionRoundRoles, fanIn, filesOfDiffStat, isReviewRole, parseReviewRoles, requiredReviewRoles, type ReviewRole } from './review-roles.js';
import { execFileHost } from './host/index.js';
import { integrateMergeMessage } from './worktree.js';
import { branchWork, correctionUnchanged, outsideGit, reviewBinding, taskRepo } from './code-gate.js';
import { hookOutcome, observe, runFieldsOf } from './supervision/hooks.js';
import { noteReviewFindingSafely } from './lessons.js';
import { GENERAL_LANDING, generalIntegrates } from './general-integrate.js';
import { mainAgentName } from './main-agent.js';
import { ACCEPTANCE_HEADING, MAX_REVIEW_ROUNDS } from './plan-stage.js';

const exec = execFileHost;
// Two full attempts per chain, the first one included (the maintainer 05/12/2026): after the second
// review without a pass the General analyses the cause instead of a blind third round.
// The number lives with the plan stages, which show "round n/2" from the same value.
const MAX_ITERATIONS = MAX_REVIEW_ROUNDS;

// Parsing a review verdict lives in `review-verdict.ts`: it is shared with the
// dispatcher (dispatch gate for pre-created merge tasks). Re-exported here so
// existing imports keep working.
export { parseReviewVerdict };

async function diffSummary(task: TaskRow): Promise<{ stat: string; hasChanges: boolean } | null> {
  if (!task.worktree_path || !task.base_branch) return null;
  try {
    const r = await exec(
      'git',
      ['-C', task.worktree_path, 'diff', '--stat', `${task.base_branch}...HEAD`],
      { timeout: 5_000 },
    );
    const stat = r.stdout.trim();
    return { stat, hasChanges: stat.length > 0 };
  } catch {
    return null;
  }
}

/** Longest commit listing put into a review brief. */
const INTEGRATED_STAT_MAX_LINES = 200;

/** The coder's own commits on a branch its base already contains. */
type IntegratedWork = { start: string; head: string; count: number; stat: string };

/**
 * What a review reads when the coder merged the branch into its base and
 * `base...HEAD` is empty (TODO #1012): the first-parent commits since the
 * branch was created, never an empty diff. Null when the branch has none, or
 * when git cannot tell.
 */
async function integratedWork(task: TaskRow): Promise<IntegratedWork | null> {
  if (!task.worktree_path) return null;
  const work = branchWork(task.worktree_path, task.branch_name);
  if (!work?.start || work.commits.length === 0) return null;
  try {
    const r = await exec(
      'git',
      ['-C', task.worktree_path, 'log', '--first-parent', '--no-merges', '--stat', '--format=%h %s',
        `${work.start}..${work.head}`],
      { timeout: 5_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const lines = r.stdout.trim().split('\n');
    const stat = lines.length > INTEGRATED_STAT_MAX_LINES
      ? [...lines.slice(0, INTEGRATED_STAT_MAX_LINES), `… (${lines.length - INTEGRATED_STAT_MAX_LINES} more lines)`].join('\n')
      : lines.join('\n');
    return { start: work.start, head: work.head, count: work.commits.length, stat };
  } catch {
    return null;
  }
}

function projectOfTask(task: TaskRow): string | null {
  try {
    const cfg = loadConfig(task.agent_name);
    return taskProjectSlug(task, cfg);
  } catch {
    return null;
  }
}

/** Host cwd of a task's agent (project root) — required to seed a child agent.
 *  Null if the config cannot be read. */
function cwdOfTask(task: TaskRow): string | null {
  try {
    return loadConfig(task.agent_name).cwd ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves the agent to assign to an auto-generated `review`/`merge` task, with
 * a sane default: the roles.json `<type>.agent` override if there is one,
 * OTHERWISE the `<slug>.<role>` convention — the agent being seeded along the
 * way through resolveRoleAgent. That way a project WITHOUT roles.json still
 * gets a dedicated reviewer/merger instead of seeing the review skipped or the
 * merge falling back on the main agent. `cwd` is needed for the seed (host path
 * of the project root).
 */
export function roleAgentForProject(
  slug: string | null,
  cwd: string | null,
  taskType: 'review' | 'merge',
  root: TaskRow | null = null,
): string | null {
  if (!slug) return null;
  const role = taskType === 'review' ? 'reviewer' : 'merger';
  let spec;
  try {
    spec = readRoles(slug.toLowerCase())[taskType];
  } catch {
    spec = undefined;
  }
  // A reviewer or merger seeded here runs for the pilot that ordered the job:
  // on its backend, not on Claude by default (TIM-0082).
  const inherit = root ? inheritedLlm(root.creator_mission_id) : null;
  return resolveRoleAgent(slug, role, { cwd, spec, inherit });
}

/** True if a task of the given type already depends on `taskId`.
 *  O(n) over the kanban — acceptable as long as tasks stay in the hundreds. */
function hasChildTask(taskId: string, type: 'review' | 'merge'): boolean {
  for (const t of dbApi.listTasks()) {
    if (t.type !== type) continue;
    let deps: string[];
    try { deps = JSON.parse(t.deps) as string[]; } catch { continue; }
    if (deps.includes(taskId)) return true;
  }
  return false;
}

/**
 * The repair iteration answering a `changes_requested` review: a `code` task of
 * the SAME verification chain at iteration N+1.
 *
 * `hasChildTask(review, 'code')` used to stand here and counted ANY `code` task
 * whose `deps` held the review — including a series task an orchestrator
 * pre-wired behind it as a gate. Such a task is not a repair: it waits for the
 * chain to converge (merge-gate `codeChainGate`), so counting it left the chain
 * with no iteration and nothing to wake it (TODO #322, 2026-10-12).
 */
function findIterationChild(review: TaskRow, rootId: string): TaskRow | undefined {
  const next = review.iteration + 1;
  return dbApi
    .listTasksByVerificationRoot(rootId)
    .find((t) => t.type === 'code' && t.iteration === next);
}

/**
 * Fail closed: code that cannot be reviewed never stays DONE. It goes BLOCKED
 * with a reason saying what to do; the agent's comment is kept as written.
 */
function blockUnreviewed(task: TaskRow, reason: string, code: DaemonMessage): void {
  console.warn(`[verification] code ${task.id} → BLOCKED (fail-closed): ${reason}`);
  dbApi.updateTaskStatus(task.id, 'BLOCKED', {
    blockedReason: reason,
    blockedReasonCode: code,
    doneComment: task.done_comment,
  });
}

/**
 * One writer per verification chain in this process. The close event (`runVerificationChain`)
 * and the reconcile sweeps both extend a chain; each checked "does the child exist?" before an
 * await and created it after (cycle test 3c, 04/12/2026: two reviews of one code task 99 ms
 * apart, with opposite verdicts). Under this lock the second caller reads the task again and
 * finds the child. The unique index `ux_tasks_chain_child` (db.ts) is the second line.
 */
const chainLocks = new Map<string, Promise<void>>();

async function withChainLock<T>(rootId: string, fn: () => Promise<T>): Promise<T> {
  const before = chainLocks.get(rootId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((done) => { release = done; });
  const tail = before.then(() => mine);
  chainLocks.set(rootId, tail);
  await before;
  try {
    return await fn();
  } finally {
    release();
    if (chainLocks.get(rootId) === tail) chainLocks.delete(rootId);
  }
}

/** The database refused a second review or merge of the same parent (`ux_tasks_chain_child`). */
function isDuplicateChainChild(err: unknown): boolean {
  return /UNIQUE constraint failed: (index 'ux_tasks_chain_child'|tasks\.parent_task_id)/i.test((err as Error)?.message ?? '');
}

/** The task as it is now, if it is still DONE: the other path may have moved it meanwhile. */
function freshDone(id: string): TaskRow | null {
  const fresh = dbApi.getTask(id);
  return fresh && fresh.status === 'DONE' ? fresh : null;
}

async function handleCodeDone(task: TaskRow): Promise<void> {
  await withChainLock(task.verification_root_id ?? task.id, async () => {
    const fresh = freshDone(task.id);
    if (fresh) await handleCodeDoneUnlocked(fresh);
  });
}

/** The plan package `task` (or the root of its chain) belongs to, when that package was struck; null otherwise. */
export function struckPackageOf(task: TaskRow): number | null {
  const root = task.verification_root_id ? dbApi.getTask(task.verification_root_id) : undefined;
  const todoId = task.todo_id ?? root?.todo_id ?? null;
  if (todoId === null) return null;
  return dbApi.getProjectTodo(todoId)?.drop_reason ? todoId : null;
}

async function handleCodeDoneUnlocked(task: TaskRow): Promise<void> {
  // "Code only" pipelines (daytime mode): The user explicitly asked for neither a
  // review nor a verification loop. This is the ONLY automatic path to BLOCKED
  // (iteration cap): cutting it here also cuts automatic blocking, which is
  // exactly what the mode intends.
  if (isCodeOnlyPipeline(task.pipeline)) {
    console.log(`[verification] code ${task.id} pipeline=${task.pipeline} — skip review`);
    return;
  }
  // Marked merged by hand (TIM-0109): reviewing a branch already integrated
  // would only start a chain nobody needs.
  if (task.merged_commit_sha) {
    console.log(`[verification] code ${task.id} marked merged (${task.merged_commit_sha}) — skip review`);
    return;
  }
  // Closed because its plan package was struck (`closeStruckPackageChain`): there is no work to
  // review. The review catch-up took it for finished work and blocked it, with an alert, on a card
  // the person had just struck (live test 6, L6-1).
  const struck = struckPackageOf(task);
  if (struck !== null) {
    console.log(`[verification] code ${task.id} belongs to struck package #${struck} — skip review`);
    return;
  }
  // A project outside git keeps its board: there is no branch to review (`task-git.ts`).
  if (!task.branch_name && !task.worktree_path && outsideGit(taskRepo(task))) {
    console.log(`[verification] code ${task.id} outside git — skip review`);
    return;
  }
  // The mission ended without its agent closing the task (dispatcher `autoCloseTask`): no work return,
  // so no change is proven and nothing is reviewed as if the work were done.
  if (task.auto_closed) {
    blockUnreviewed(
      task,
      'The mission ended without the agent closing its code task: no work return, so no change is proven. '
      + 'Run the task again; or set it to DONE yourself to have its branch reviewed as it is.',
      daemonMessage('code_no_work_return'),
    );
    return;
  }
  // The reviews of this code task, one per lens (`review-roles.ts`). A review created by hand
  // links by deps only: it stands for this code task as before.
  const ownReviews = dbApi.listTasks().filter((t) => t.type === 'review' && t.parent_task_id === task.id);
  if (ownReviews.length === 0 && hasChildTask(task.id, 'review')) return;
  // One live review per verification chain. `hasChildTask` only deduplicates by
  // dep (hence by code task): two code tasks of the same chain — an iteration
  // respawn and a review created by hand through the timon-task skill — each
  // produced their own review without seeing the other. That is what had two
  // iter:4 reviews running in parallel on the same commit on 2026-08-15
  // (nimbus project), with diverging verdicts and a merge based on only one of
  // the two.
  const chainRootId = task.verification_root_id ?? task.id;
  const pending = dbApi
    .listTasksByVerificationRoot(chainRootId)
    .find((t) => t.type === 'review' && t.status !== 'DONE' && t.parent_task_id !== task.id);
  if (pending) {
    console.warn(
      `[verification] code ${task.id} DONE but review ${pending.id} (${pending.status}) ` +
      `is already live on chain ${chainRootId} — skip (no second concurrent review)`,
    );
    return;
  }

  const diff = await diffSummary(task);
  // An empty `base...HEAD` may only mean the coder merged the branch already:
  // its commits are then reviewed from where the branch started.
  const integrated = diff && !diff.hasChanges ? await integratedWork(task) : null;
  if (!diff || (!diff.hasChanges && !integrated)) {
    // Nothing to review is not a verified result.
    blockUnreviewed(
      task,
      `No review can run: ${diff ? 'the branch has no change against its base' : 'the branch diff could not be read'}. `
      + 'Run the task again so that it commits a change; or, if none is needed, mark it as merged with a commit of the base.',
      daemonMessage('code_no_reviewable_diff', { cause: diff ? 'empty' : 'unreadable' }),
    );
    return;
  }

  const project = projectOfTask(task);
  const reviewer = roleAgentForProject(project, cwdOfTask(task), 'review', task);
  if (!reviewer) {
    blockUnreviewed(
      task,
      project
        ? `No review can run: project "${project}" has no resolvable reviewer for agent ${task.agent_name}. `
          + 'Assign the review role, then set the task to DONE again: its review starts, the code is not run again.'
        : 'No review can run: the task has no project, so no reviewer role can be resolved. '
          + 'Assign it to a project, then set the task to DONE again: its review starts, the code is not run again.',
      daemonMessage('code_no_reviewer', { project: project ?? 'none', agent: task.agent_name }),
    );
    return;
  }

  // A correction must change the branch past the tip recorded after the base refresh at
  // spawn (amend of that merge, a later merge, a normal commit). A pure refresh does not
  // count. Without a recorded tip, the first-parent non-merge line since the refused
  // commit decides, never a row's `updated_at`.
  if (task.iteration > 1) {
    const refused = dbApi.listTasksByVerificationRoot(chainRootId)
      .filter((t) => t.type === 'review' && t.iteration === task.iteration - 1 && t.reviewed_commit_sha);
    const repo = taskRepo(task);
    if (refused.some((r) => correctionUnchanged(repo, task.branch_name, r.reviewed_commit_sha as string, task.spawn_head_sha))) {
      blockUnreviewed(
        task,
        `Correction without a new commit: the branch has no commit of its own since the one the review of iteration ${task.iteration - 1} `
        + 'refused, so the same code would be reviewed again. Run the task again so that it commits the correction.',
        daemonMessage('verification_correction_unchanged', { iteration: task.iteration - 1 }),
      );
      return;
    }
  }
  const iteration = task.iteration;
  const rootId = chainRootId;
  const root = dbApi.getTask(rootId) ?? task;

  // The lenses this round needs (`code` always, the ones the pilot asked for on the root) minus
  // those already created: one review task per missing lens. A correction round repeats only the
  // extra lenses that did not pass the round before (`correctionRoundRoles`).
  const asked = requiredReviewRoles(parseReviewRoles(root.review_roles), filesOfDiffStat(diff.stat));
  const roles = iteration > 1
    ? correctionRoundRoles(asked, dbApi.listTasksByVerificationRoot(chainRootId)
      .filter((t) => t.type === 'review' && t.iteration === iteration - 1)
      .map((t) => ({
        role: (isReviewRole(t.review_role) ? t.review_role : 'code') as ReviewRole,
        verdict: effectiveReviewVerdict(t).verdict,
      })))
    : asked;
  const have = new Set(ownReviews.map((t) => t.review_role ?? 'code'));
  const missing = roles.filter((r) => !have.has(r));
  if (missing.length === 0) return;
  // Narrowed above; the function below cannot see the narrowing.
  const shownDiff = diff;
  const reviewerName = reviewer;
  for (const role of missing) await createLensReview(role);

  async function createLensReview(role: ReviewRole): Promise<void> {
  const reviewId = randomUUID();
  const description = [
    `Automatic review of code task [${task.id}] (iteration ${iteration}/${MAX_ITERATIONS}).`,
    ``,
    `Branch: \`${task.branch_name ?? '?'}\` (base \`${task.base_branch ?? '?'}\`)`,
    // A fenced review cannot read the coder's worktree: its brief says where its copy is instead.
    ...(windowsFenceOn() ? [] : [`Worktree: \`${task.worktree_path ?? '?'}\``]),
    ``,
    ...(integrated
      ? [
          `## Branch already merged into \`${task.base_branch ?? '?'}\``,
          `The coder merged this branch into its base already, so \`git diff ${task.base_branch ?? '<base>'}...HEAD\` is empty.`,
          `Review the coder's ${integrated.count} own commit(s) instead, from where the branch started:`,
          '```bash',
          `git log -p --first-parent --no-merges ${integrated.start}..${integrated.head}`,
          '```',
          ``,
          `## Coder's commits (stat)`,
          '```',
          integrated.stat,
          '```',
        ]
      : [
          `## Diff (stat)`,
          '```',
          shownDiff.stat,
          '```',
        ]),
    ``,
    `## Original mission (root ${rootId})`,
    root.description ?? root.title,
    ``,
    ...generalInstructionsSection(task, root),
    ...reviewCriteriaSection(root),
    `## How to judge (read this before you look at the code)`,
    `Judge ONLY against the mission above and the General's instructions: they are the acceptance criteria.`,
    `When the project has a \`docs/DECISIONS.md\`, read it: the decisions the General recorded there (scope limits,`,
    `chosen trade-offs) are part of the mission, and code that follows them is right.`,
    `The code is built for real users today. A finding blocks (\`changes_requested\`) only when a real user can hit it in`,
    `realistic use: realistic dates and amounts, inputs a user can actually type, the environments the project runs in.`,
    `So \`changes_requested\` only for: a requirement of the mission that is not met, a reproducible bug a user can reach in`,
    `the changed code, a regression, or a security defect. Theoretical edge cases (dates far in the past or future, inputs`,
    `no user can produce), style, nice-to-haves and deviations from a template or example that do not change behaviour are`,
    `notes: list them with severity \`low\`, and they never block. If every acceptance criterion is met and the checks ran`,
    `green, the verdict is \`pass\` and the remaining wishes go into the notes. No findings is a valid result.`,
    `For every finding give the exact fix (the code or the steps), and the source when you looked something up`,
    `(documentation, a GitHub issue or repository, a forum thread). Do not invent a fix you have not checked.`,
    ``,
    `## Expected format for your closing comment (\`kanban_mark_as_done\`, field \`comment\`)`,
    `**FIRST LINE MANDATORY, in plain text** (it alone carries the verdict — it survives any truncation):`,
    '```',
    `verdict: pass`,
    '```',
    `or \`verdict: changes_requested\` (only for findings in the code), or \`verdict: cannot_review\` when you could not`,
    `reach the commit, the repository or a tool you need (one line saying what was missing; this starts no repair round).`,
    `Name every check you ran on its own line, with its result: \`checks: <command or what you read> -> pass | fail | not-run\`.`,
    `A \`pass\` needs at least one check that passed and none that failed.`,
    `The JSON details below are optional (the verdict does NOT depend on them); a finding may carry a severity:`,
    '```json',
    `{`,
    `  "findings": [{"severity": "critical|high|medium|low", "file": "path", "evidence": "what you saw", "fix": "what to change"}],`,
    `  "suggested_fixes": "actionable instructions for the coder if changes_requested, otherwise empty"`,
    `}`,
    '```',
    // Fable analysis 09/12/2026: the `--comment-file` hint here sent fenced reviewers (no
    // `timon` CLI) to write the verdict with a heredoc, a permission request each time.
    `Put the whole comment directly into that field; write no file for it first.`,
    `Your review is advice: the General weighs every finding against the mission and decides (accept, send back, or ask the person) — be precise and actionable.`,
  ].join('\n');

  const lensDescription = roles.length > 1 ? `${description}\n\n## Your lens\n${LENS_BRIEF[role]}` : description;
  const title = role === 'code' ? `review iter:${iteration} — ${root.title}` : `review:${role} iter:${iteration} — ${root.title}`;
  try {
    dbApi.createTask(reviewId, title, reviewerName, {
      description: lensDescription,
      reviewRole: role,
      priority: Math.max(root.priority, 4),
      deps: [task.id],
      type: 'review',
      // The explicit slug propagates down the chain: without inheritance the
      // child would fall back on the agent and lose role resolution.
      project: root.project,
      // The base is part of the job too: the review carries it for the brief and
      // the merge that follows inherits it from the root.
      baseBranch: task.base_branch ?? root.base_branch,
      // How the chain lands is frozen on its first task and travels with it: a
      // project setting changed mid-way must not split one chain in two modes.
      integrationMode: task.integration_mode ?? root.integration_mode ?? null,
      baseRef: task.base_ref ?? root.base_ref ?? null,
      // Same for the job: a review belonging to no series would escape the
      // fallback plan and its returns would have no pilot.
      seriesId: root.series_id,
      // The group of volets too: it is what picks the review's LLM (TODO #433).
      planGroup: root.plan_group,
      // And the batch: outside it, the batch looked finished between the last
      // code's closure and its review, so the end-of-batch recap left before any
      // review or merge had run (TODO #521).
      groupId: root.group_id,
      creatorMissionId: root.creator_mission_id,
      parentTaskId: task.id,
    });
  } catch (err) {
    if (!isDuplicateChainChild(err)) throw err;
    console.warn(`[verification] code ${task.id}: a ${role} review of it exists already — skip (database guard)`);
    return;
  }
  dbApi.setTaskVerificationMeta(reviewId, iteration, rootId);
  // Until it starts (the dispatcher records again then), the review stands for the commit it was created on.
  const binding = reviewBinding(reviewId);
  dbApi.setTaskReviewedCommit(reviewId, binding.sha, binding.heads);
  console.log(
    `[verification] code ${task.id} DONE → review ${reviewId} (iter ${iteration}, lens=${role}, reviewer=${reviewer})`,
  );
  // A chain created outside a mission (a `curl`, the board) has no pilot: its
  // returns go nowhere and the series roles do not apply (TODO #1013).
  if (!root.series_id) {
    console.warn(
      `[verification] review ${reviewId} chained from ${rootId}, which belongs to no series: ` +
      `no pilot gets its returns (attach it: timon task attach ${rootId} --series <pilot mission>)`,
    );
  }
  const created = dbApi.getTask(reviewId);
  if (created) warnSandboxCascadeAhead(created);
  }
}

/** Review approved → creates the `merge` task that integrates the branch into
 *  main. Closes the code → review → merge → doc chain (the doc task is then
 *  created by doc-task.ts when the merge is DONE). Idempotent: skipped if a
 *  merge already depends on this review. */
async function spawnMergeTask(review: TaskRow, reviewIds: readonly string[] = [review.id]): Promise<void> {
  if (reviewIds.some((id) => hasChildTask(id, 'merge'))) {
    console.log(`[verification] review ${review.id} pass → merge already exists, skip`);
    return;
  }
  const rootId = review.verification_root_id ?? review.id;
  const root = dbApi.getTask(rootId) ?? review;
  const project = projectOfTask(review);
  // Sane default: the project's merge role (roles.json) or the {slug}.merger
  // convention seeded on the fly; falls back on the root's agent only if the
  // slug cannot be found (the root's cwd is the project root for the seed).
  // With the worker fence on, only the General integrates (04/12/2026): the merge is
  // its own and waits for its `task_integrate`, no worker mission is started for it.
  const general = generalIntegrates() ? mainAgentName() : null;
  const merger = general ?? roleAgentForProject(project, cwdOfTask(root), 'merge', root) ?? root.agent_name;

  const branch = root.branch_name ?? review.branch_name ?? '?';
  // Known base only: a null stays null so the dispatcher's fallback is the one
  // that decides, rather than a 'main' this task never had.
  const knownBase = root.base_branch ?? review.base_branch ?? null;
  const base = knownBase ?? 'main';
  const mergeId = randomUUID();
  const description = [
    `Automatic merge: review [${review.id}] approved (verdict pass) the branch produced by code task [${rootId}].`,
    ``,
    `**Branch to integrate**: \`${branch}\` → \`${base}\``,
    ``,
    `## What to do`,
    `1. From YOUR worktree (the dispatcher created a dedicated one for you — see`,
    `   the "Where you integrate" section at the end of the brief), integrate`,
    `   \`${branch}\` and resolve conflicts sensibly. NEVER work in the main repo:`,
    `   \`git merge --no-ff -m "${integrateMergeMessage(base)}" ${branch}\``,
    `2. Check that the typecheck passes (orchestrator/ and app/ if touched) before finishing: a package's`,
    `   own \`npm run typecheck\` when it has one (its pre-step generates files git ignores, missing from`,
    `   a fresh worktree), otherwise \`npx tsc --noEmit\`. A type error is never "pre-existing" without proof on the base.`,
    `3. Move \`${base}\` with the command given at the end of the brief (by reference, never a`,
    `   fast-forward of the main repo's HEAD), read it back, then take the FULL sha (40 hex)`,
    `   for \`timon task done --merged-sha\`.`,
    `4. Non-trivial conflict or broken build → do NOT force it: leave the task BLOCKED with the reason (the orchestrator will escalate).`,
    `5. Never delete a file your branch does not ask to delete: an automatic`,
    `   check detects it and will hand the task back to you for repair.`,
    `6. The daemon checks the merge before accepting DONE: \`${branch}\` must be in \`${base}\``,
    `   and the sha must contain it. If the branch was already in \`${base}\` before you`,
    `   started (\`git merge-base --is-ancestor ${branch} ${base}\` succeeds), there is nothing`,
    `   to merge: close with the full sha of \`git rev-parse ${branch}\`.`,
    ``,
    `Merge commits carry an explicit English message (\`-m\`) with no task or mission id, and no mention of Claude/Anthropic/Co-Authored-By: git's default message names the task branch, which a public repository's commit-msg hook refuses.`,
  ].filter(Boolean).join('\n') + reviewNotesSection(reviewIds);

  try {
    dbApi.createTask(mergeId, `merge — ${root.title}`, merger, {
      description,
      priority: Math.max(root.priority, 3),
      deps: [...reviewIds],
      type: 'merge',
      project: root.project,
      // Without it the merger advanced the repo's ACTIVE branch (18/10/2026: four
      // merges about to land on a feature branch instead of `main`).
      baseBranch: knownBase,
      integrationMode: root.integration_mode ?? review.integration_mode ?? null,
      baseRef: root.base_ref ?? review.base_ref ?? null,
      seriesId: root.series_id,
      planGroup: root.plan_group,
      groupId: root.group_id,
      creatorMissionId: root.creator_mission_id,
      parentTaskId: review.id,
      ...(general ? { landing: GENERAL_LANDING } : {}),
    });
  } catch (err) {
    if (!isDuplicateChainChild(err)) throw err;
    console.warn(`[verification] review ${review.id}: a merge of it exists already — skip (database guard)`);
    return;
  }
  console.log(`[verification] review ${review.id} pass → merge ${mergeId} (merger=${merger}${general ? ', integrated by the General' : ''})`);
  const created = dbApi.getTask(mergeId);
  if (general) {
    notifyUser(
      `Ready to integrate: ${root.title}`,
      `Review passed: branch ${branch} is ready to go into ${base}. Integrate it with task_integrate ${mergeId}.`,
      { taskId: mergeId, type: 'action_required' },
    );
    return;
  }
  if (created) warnSandboxCascadeAhead(created);
}

/**
 * What a merge carries from reviews that passed over their reviewer's word: the General's
 * decision with its reason, and the findings that became notes. Empty for a plain pass.
 */
function reviewNotesSection(reviewIds: readonly string[]): string {
  const out: string[] = [];
  for (const id of reviewIds) {
    const review = dbApi.getTask(id);
    if (!review) continue;
    const parsed: ParsedReview = effectiveReviewVerdict(review);
    if (!parsed.settledBy) continue;
    const decision = parseReviewDecision(review.review_decision);
    out.push('', `## Review ${review.id} (${review.review_role ?? 'code'}): passed over its findings`);
    out.push(decision
      ? `The General accepted it (${decision.by}): ${decision.reason}`
      : 'Every acceptance criterion is met, its checks passed and no finding blocks: the findings are notes.');
    if (parsed.notes) out.push('Notes (not blocking):', parsed.notes);
  }
  return out.length ? `\n${out.join('\n')}` : '';
}

/**
 * The round of lenses a review belongs to: its siblings (reviews of the same code task at the
 * same iteration) and the lenses they stand for. Null for a round of one `code` review, which
 * keeps the chain exactly as it was before lenses existed.
 */
function lensRoundOf(task: TaskRow): { required: ReviewRole[]; siblings: TaskRow[] } | null {
  if (!task.parent_task_id) return null;
  const siblings = dbApi.listTasks()
    .filter((t) => t.type === 'review' && t.parent_task_id === task.parent_task_id && t.iteration === task.iteration);
  const roles = new Set<ReviewRole>(siblings.map((t) => (isReviewRole(t.review_role) ? t.review_role : 'code')));
  if (siblings.length <= 1 && !roles.has('security') && !roles.has('ux') && !roles.has('ui')) return null;
  return { required: REVIEW_ROLES.filter((r) => roles.has(r)), siblings };
}

async function handleReviewDone(task: TaskRow): Promise<void> {
  await withChainLock(task.verification_root_id ?? task.id, async () => {
    const fresh = freshDone(task.id);
    if (fresh) await handleReviewDoneUnlocked(fresh);
  });
}

async function handleReviewDoneUnlocked(task: TaskRow): Promise<void> {
  if (!task.verification_root_id) {
    // A review created by hand carries no chain: nothing to iterate or merge.
    console.log(`[verification] review ${task.id} DONE outside a verification chain (no verification_root_id) — skipped`);
    return;
  }
  const parsed = effectiveReviewVerdict(task);
  const decision = parseReviewDecision(task.review_decision);
  if (decision?.decision === 'send_back') {
    await sendBackByGeneral(task, decision);
    return;
  }
  if (parsed.settledBy === 'criteria_met') {
    console.log(`[verification] review ${task.id} asked for changes, but every acceptance criterion is met, a check passed and no finding blocks → pass; its findings travel as notes`);
  }
  if (parsed.verdict === 'cannot_review') {
    // The reviewer could not reach the commit or run the checks: that says nothing about the
    // code (cycle test 3c, 04/12/2026: a review asked for changes because the commit was not in
    // its slot, which started an empty repair round and an urgent alert). No repair iteration:
    // the review goes BLOCKED, and the pilot is woken through task_blocked and decides.
    const excerpt = (task.done_comment ?? '').slice(0, 300);
    console.warn(`[verification] review ${task.id} could not run → BLOCKED (its environment, no iteration)`);
    dbApi.updateTaskStatus(task.id, 'BLOCKED', {
      blockedReason: `The review could not run (its environment, not the code): ${excerpt}. Fix what it was missing, then set the review back to PENDING.`,
      blockedReasonCode: daemonMessage('review_could_not_run', { excerpt: excerpt || 'none' }),
      doneComment: task.done_comment,
    });
    return;
  }
  // With the General integrating, a pass must name a check that ran: a reviewer that could
  // not run anything and still wrote `pass` would let unproven code reach the merge card.
  // The General's acceptance carries its own reason on record: it is the proof here.
  if (parsed.verdict === 'pass' && parsed.settledBy !== 'general' && generalIntegrates() && !reviewRanChecks(task.done_comment)) {
    console.warn(`[verification] review ${task.id} passed without a check that ran → BLOCKED`);
    dbApi.updateTaskStatus(task.id, 'BLOCKED', {
      blockedReason: 'The review passed without naming a check it ran and its result (a line "checks: <check> -> pass"). Run the review again.',
      blockedReasonCode: daemonMessage('review_pass_without_checks', {}),
      doneComment: task.done_comment,
    });
    return;
  }
  // Fan-in: with several lenses on one code task, only the last one to answer moves the chain,
  // and it moves it once, with every finding of the round (cycle test 3c: two reviews of one
  // commit produced a merge AND a repair iteration).
  let feedback = parsed.feedback;
  let iterationDeps: string[] = [task.id];
  const round = lensRoundOf(task);
  // Set when the round as a whole asks for changes: the last lens to close may itself have
  // passed, and its own `pass` must not then spawn a merge.
  let roundWantsChanges = false;
  if (round && (parsed.verdict === 'pass' || parsed.verdict === 'changes_requested')) {
    const state = fanIn(round.required, round.siblings.map((r) => ({
      role: (isReviewRole(r.review_role) ? r.review_role : 'code') as ReviewRole,
      status: r.status,
      verdict: effectiveReviewVerdict(r).verdict,
      sha: r.reviewed_commit_sha,
    })), task.reviewed_commit_sha);
    if (state === 'wait' || state === 'blocked') {
      console.log(`[verification] review ${task.id} (${task.review_role ?? 'code'}) closed; the round of ${round.required.length} lenses is ${state === 'wait' ? 'still open' : 'held'}, the chain waits`);
      return;
    }
    if (state === 'pass') {
      await spawnMergeTask(task, round.siblings.map((r) => r.id));
      return;
    }
    feedback = round.siblings
      .map((r) => ({ role: r.review_role ?? 'code', parsed: effectiveReviewVerdict(r) }))
      .filter((r) => r.parsed.verdict === 'changes_requested')
      .map((r) => `### ${r.role}\n${r.parsed.feedback ?? '(no suggested_fixes, read the review)'}`)
      .join('\n\n');
    iterationDeps = round.siblings.map((r) => r.id);
    roundWantsChanges = true;
  }
  if (parsed.verdict === 'pass' && !roundWantsChanges) {
    await spawnMergeTask(task);
    return;
  }
  if (parsed.verdict === 'unknown') {
    // Before: a silent `return` → the review stayed DONE and the chain died
    // quietly (no merge, no respawn, no escalation): the most common stall
    // (a reviewer writing prose instead of JSON). We now move the review to
    // BLOCKED → emits task_blocked → the wake loop wakes the orchestrator
    // (which can re-drive or escalate to the user). Never silent again.
    const excerpt = (task.done_comment ?? '(empty)').slice(0, 300);
    const reason =
      `Review verdict not parsable in done_comment (expected: JSON {"verdict":"pass"|"changes_requested",...}). ` +
      `done_comment received: ${excerpt}`;
    // `none`, not the English placeholder: the webview words an empty comment itself.
    const shown = task.done_comment ? excerpt : 'none';
    console.warn(`[verification] review ${task.id} verdict not parsable → BLOCKED (escalated through wake)`);
    dbApi.updateTaskStatus(task.id, 'BLOCKED', {
      blockedReason: reason,
      blockedReasonCode: daemonMessage('review_verdict_unparsable', { excerpt: shown }),
    });
    notifyUser(
      `Review with no usable verdict: ${task.title}`,
      `Review ${task.id} closed without a parsable JSON verdict, so the code→review→merge chain cannot continue.\n\n${reason}\n\nRe-trigger the review or decide manually (merge / new code iteration).`,
      {
        taskId: task.id,
        fromMission: task.mission_id,
        message: daemonMessage('review_verdict_unusable', { title: task.title, taskId: task.id, excerpt: shown }),
      },
    );
    return;
  }

  const rootId = task.verification_root_id;
  const root = dbApi.getTask(rootId);
  if (!root) {
    // Thrown, not returned: a silent exit let task-chain mark the chain DONE
    // with no iteration created. The throw keeps it replayable and, after
    // MAX_CHAIN_ATTEMPTS, escalates it (CHAIN_FAILED + notification).
    console.error(`[verification] review ${task.id} changes_requested → skipped: chain root ${rootId} no longer exists`);
    throw new Error(`review ${task.id} requested changes but its chain root ${rootId} no longer exists — no iteration can be created`);
  }
  const nextIter = task.iteration + 1;
  // What the reviewer found is a lesson whatever happens next (a new iteration, or the cap).
  noteReviewFindingSafely(task.id, feedback);

  if (nextIter > MAX_ITERATIONS) {
    const reason = [
      `Verification loop: cap of ${MAX_ITERATIONS} iterations reached without a 'pass' verdict.`,
      ``,
      `Last review: ${task.id}`,
      `Last feedback:`,
      feedback ?? '(none)',
      ``,
      ...generalChoices(task.id, 'cap'),
      `Unblocking this review by hand only re-reviews the same commit.`,
    ].join('\n');
    // The review is blocked, not the root: the root is DONE and landed, and unblocking it ran it
    // again as round 1 (Fable 05/12/2026, way 7 around the cap). Re-running this review is bounded:
    // another changes_requested lands here again.
    dbApi.updateTaskStatus(task.id, 'BLOCKED', {
      blockedReason: reason,
      blockedReasonCode: daemonMessage('verification_cap_reached', {
        max: MAX_ITERATIONS, reviewId: task.id, feedback: feedback || 'none',
      }),
    });
    observe('verification.cap', () => {
      hookOutcome({
        workKey: `task:${rootId}`,
        ownerUserId: root.owner_user_id,
        agent: root.agent_name,
        outcome: 'failed_terminal',
        brake: 'verification_cap',
        causeKey: rootId,
        ...runFieldsOf(root.mission_id),
      });
    });
    console.warn(
      `[verification] review ${task.id} → BLOCKED (cap ${MAX_ITERATIONS} reached on root ${rootId}): the General analyses`,
    );
    return;
  }

  const existing = findIterationChild(task, rootId);
  if (existing) {
    console.log(
      `[verification] review ${task.id} changes_requested → skipped: iteration ${nextIter} ` +
      `already exists (${existing.id}, ${existing.status})`,
    );
    return;
  }

  createRepairIteration(task, root, feedback, iterationDeps, null);
}

/**
 * The code task of round `review.iteration + 1`, on the root's branch and worktree. Without
 * `instructions` it waits BLOCKED for the General to weigh the findings; with the General's
 * instructions (`review_decide` send_back) it is ready to run at once.
 */
function createRepairIteration(
  task: TaskRow,
  root: TaskRow,
  feedback: string | null,
  iterationDeps: string[],
  instructions: string | null,
): string {
  const nextIter = task.iteration + 1;
  // The code iteration this review judged, not the root: a pilot that re-routed
  // iter:N by hand (kanban_update) means iter:N+1 to keep that choice.
  let reviewDeps: string[] = [];
  try { reviewDeps = JSON.parse(task.deps) as string[]; } catch { /* root below */ }
  const reviewed = reviewDeps
    .map((id) => dbApi.getTask(id))
    .find((t): t is TaskRow => t?.type === 'code');
  const llmSource = reviewed ?? root;

  const codeId = randomUUID();
  const description = [
    root.description ?? '',
    ``,
    `---`,
    `## Reviewer feedback (iter ${task.iteration} → ${nextIter})`,
    feedback ?? '(the reviewer provided no suggested_fixes — read their done_comment)',
    ``,
    `You are working on the same branch \`${root.branch_name ?? '?'}\` and the same worktree as the previous version. Amend or extend the existing commits to answer the points raised.`,
    ``,
    GENERAL_INSTRUCTIONS_HEADING,
    instructions ?? GENERAL_INSTRUCTIONS_PLACEHOLDER,
  ].join('\n');

  dbApi.createTask(codeId, `${root.title} [iter:${nextIter}]`, root.agent_name, {
    description,
    priority: root.priority,
    deps: iterationDeps,
    type: 'code',
    project: root.project,
    seriesId: root.series_id,
    creatorMissionId: root.creator_mission_id,
    parentTaskId: task.id,
    // The LLM chosen for the job is part of the job, like its worktree: without
    // this, iter:2 silently fell back to the role/agent model mid-job (task
    // 1a25fadc, 2026-09-17). Review and merge children deliberately do NOT
    // inherit these — they resolve on their own role/series pair, which is how
    // code and review run on different LLMs.
    backendOverride: llmSource.backend_override,
    modelOverride: llmSource.model_override,
    fallbackBackendOverride: llmSource.fallback_backend_override,
    fallbackModelOverride: llmSource.fallback_model_override,
    permissionModeOverride: llmSource.permission_mode_override,
    // Batch and pipeline are the job's lineage, like project and series: an
    // iteration outside the group lets the end-of-batch recap fire while it
    // still runs, and a null pipeline would silently mean 'full'.
    groupId: root.group_id,
    planGroup: root.plan_group,
    pipeline: root.pipeline,
    baseBranch: root.base_branch,
    integrationMode: root.integration_mode ?? null,
    baseRef: root.base_ref ?? null,
  });
  dbApi.setTaskVerificationMeta(codeId, nextIter, root.id);
  // Pre-fills the worktree → the dispatcher sees the columns are already set
  // and reuses them as is (see the idempotent branch of resolveWorktree),
  // instead of creating a new branch for this task.
  if (root.worktree_path && root.branch_name && root.base_branch) {
    dbApi.setTaskWorktree(codeId, root.worktree_path, root.branch_name, root.base_branch);
  }
  if (instructions !== null) {
    console.log(`[verification] review ${task.id} sent back by the General → code ${codeId} (iter ${nextIter}, ready with the General's instructions)`);
    return codeId;
  }
  // The correction does not start on its own (the maintainer 05/12/2026): the General first checks every
  // finding against the mission, writes exact instructions into the task and unblocks it. Same
  // synchronous turn as the creation, so the dispatcher never sees it PENDING. The blocked task
  // wakes the General through the usual "task blocked" return.
  dbApi.updateTaskStatus(codeId, 'BLOCKED', {
    blockedReason: [
      `Review ${task.id} asked for changes (iteration ${nextIter}/${MAX_ITERATIONS}). This correction waits for the General.`,
      ...generalChoices(task.id, 'changes', codeId),
    ].join('\n'),
    blockedReasonCode: daemonMessage('review_findings_for_general', {
      reviewId: task.id, iteration: nextIter, max: MAX_ITERATIONS,
    }),
  });
  console.log(
    `[verification] review ${task.id} changes_requested → code ${codeId} (iter ${nextIter}, BLOCKED until the General checked the findings)`,
  );
  return codeId;
}

/** The text under the General's heading until the General writes there. */
const GENERAL_INSTRUCTIONS_PLACEHOLDER = '(The General checks the findings above and writes the exact instructions here before this task runs.)';

/**
 * The three ways the General has once a review asked for changes, named alike and with none
 * preferred (live test 09/12/2026: told only "a new task or a question", the General could not
 * overrule a review that refused correct code three times for impossible dates).
 */
function generalChoices(reviewId: string, why: 'changes' | 'cap', correctionId?: string): string[] {
  return [
    `General: the review is advice, your judgement decides. Weigh each finding against the mission and real use`,
    `(can a real user hit it? is it in scope? is the fix sound? look it up if unsure), then choose one of three ways:`,
    `- accept: review_decide ${reviewId} with decision "accept" and your reason; the reviewed commit goes to merge as on a pass`
      + (why === 'changes' ? ' and this correction is dropped;' : ';'),
    why === 'changes' && correctionId
      ? `- send back: exact instructions for the coder, either review_decide ${reviewId} with decision "send_back", or kanban_update`
        + ` of ${correctionId} with \`instructions\` (written under "${GENERAL_INSTRUCTIONS_HEADING}"); a finding you judge out of scope: say so there;`
      : `- send back: review_decide ${reviewId} with decision "send_back" and exact instructions for the coder; a new round starts, the round cap limits only automatic rounds;`,
    `- ask the person: a question when the decision is theirs.`,
  ];
}

/**
 * The General sent a review back (`review_decide` send_back): the next round runs with the
 * General's instructions, past the round cap too. A correction already waiting for the General
 * gets the instructions and is released; otherwise the round is created ready to run.
 */
async function sendBackByGeneral(review: TaskRow, decision: ReviewDecision): Promise<void> {
  const rootId = review.verification_root_id as string;
  const root = dbApi.getTask(rootId);
  if (!root) throw new Error(`review ${review.id} was sent back but its chain root ${rootId} no longer exists`);
  const instructions = decision.instructions ?? decision.reason;
  const existing = findIterationChild(review, rootId);
  if (existing) {
    if (existing.status !== 'BLOCKED' && existing.status !== 'PENDING') return;
    const description = existing.description ?? '';
    const at = description.indexOf(GENERAL_INSTRUCTIONS_HEADING);
    const head = at < 0 ? `${description}\n\n` : description.slice(0, at);
    dbApi.updateTask(existing.id, { description: `${head}${GENERAL_INSTRUCTIONS_HEADING}\n${instructions}` });
    if (existing.status === 'BLOCKED') dbApi.updateTaskStatus(existing.id, 'PENDING');
    console.log(`[verification] review ${review.id} sent back by the General → code ${existing.id} released with the General's instructions`);
    return;
  }
  const round = lensRoundOf(review);
  const deps = round ? round.siblings.map((r) => r.id) : [review.id];
  const feedback = round
    ? round.siblings.map((r) => `### ${r.review_role ?? 'code'}\n${parseReviewVerdict(r.done_comment).feedback ?? '(no findings written)'}`).join('\n\n')
    : parseReviewVerdict(review.done_comment).feedback ?? parseReviewVerdict(review.done_comment).notes ?? null;
  createRepairIteration(review, root, feedback, deps, instructions);
}

/** What `settleReviewAsGeneral` did, or why it refused. */
export type ReviewSettlement =
  | { ok: true; decision: ReviewDecision['decision']; reviewIds: string[]; mergeId: string | null; codeId: string | null }
  | { ok: false; status: number; code: string; message: string };

/**
 * The General settles a review (`review_decide`): its decision and reason go on record on
 * every review of the round, then the chain moves exactly as for that verdict. `accept` sends
 * the reviewed commit to merge as a pass would (no re-review, no checks gate: the General's
 * reason is the proof) and drops a correction that never ran; `send_back` starts the next
 * round with the General's instructions, past the round cap too.
 */
export async function settleReviewAsGeneral(
  reviewId: string,
  input: { decision: ReviewDecision['decision']; reason: string; instructions?: string; by: string },
): Promise<ReviewSettlement> {
  const refuse = (status: number, code: string, message: string): ReviewSettlement => ({ ok: false, status, code, message });
  const review = dbApi.getTask(reviewId);
  if (!review || review.type !== 'review') return refuse(404, 'review_not_found', 'No review task with this id.');
  if (!review.verification_root_id) return refuse(409, 'review_outside_chain', 'This review belongs to no verification chain: there is no merge or round to start.');
  if (review.status !== 'DONE' && review.status !== 'BLOCKED') {
    return refuse(409, 'review_not_settled', `The review is ${review.status}: decide once it has closed.`);
  }
  if (input.decision === 'send_back' && !input.instructions?.trim()) {
    return refuse(400, 'review_instructions_missing', 'A send-back needs exact instructions for the coder.');
  }
  const rootId = review.verification_root_id;
  return withChainLock(rootId, async (): Promise<ReviewSettlement> => {
    const round = lensRoundOf(review)?.siblings ?? [review];
    const ids = round.map((r) => r.id);
    const merged = ids.some((id) => hasChildTask(id, 'merge'));
    const next = findIterationChild(review, rootId);
    if (input.decision === 'send_back' && merged) {
      return refuse(409, 'review_already_merging', 'A merge of this review exists already: send it back by blocking that merge first.');
    }
    if (next && next.status !== 'BLOCKED' && next.status !== 'PENDING') {
      return refuse(409, 'review_round_running', `The next round (${next.id}) is ${next.status} already: judge its review instead.`);
    }
    const record: ReviewDecision = {
      decision: input.decision,
      reason: input.reason.trim(),
      ...(input.instructions?.trim() ? { instructions: input.instructions.trim() } : {}),
      by: input.by,
      at: Date.now(),
    };
    // The overruled correction goes first: when it started meanwhile, nothing is recorded.
    if (input.decision === 'accept' && next && !dbApi.discardUnstartedRepair(next.id)) {
      return refuse(409, 'review_round_running', `The next round (${next.id}) started meanwhile: judge its review instead.`);
    }
    for (const id of ids) dbApi.setTaskReviewDecision(id, JSON.stringify(record));
    // A held review (round cap, a pass without checks) closes: the decision settles it.
    for (const id of ids) {
      const t = dbApi.getTask(id);
      if (t?.status === 'BLOCKED') dbApi.updateTaskStatus(id, 'DONE', { doneComment: t.done_comment });
    }
    console.log(`[verification] review ${review.id}: the General decided "${record.decision}" (${record.by}): ${record.reason.slice(0, 200)}`);
    const fresh = dbApi.getTask(review.id) as TaskRow;
    await handleReviewDoneUnlocked(fresh);
    const chain = dbApi.listTasksByVerificationRoot(rootId);
    const merge = dbApi.listTasks().find((t) => t.type === 'merge' && ids.some((id) => {
      try { return (JSON.parse(t.deps) as string[]).includes(id); } catch { return false; }
    }));
    const code = chain.find((t) => t.type === 'code' && t.iteration === review.iteration + 1);
    return {
      ok: true,
      decision: record.decision,
      reviewIds: ids,
      mergeId: input.decision === 'accept' ? merge?.id ?? null : null,
      codeId: input.decision === 'send_back' ? code?.id ?? null : null,
    };
  });
}

/**
 * The acceptance criteria of the plan package the chain works for (phase 3), and the duty to
 * judge each one: a `pass` that says one is not met counts as `changes_requested`
 * (`review-verdict.ts`). Nothing for a chain outside a plan.
 */
export function reviewCriteriaSection(root: TaskRow): string[] {
  const item = root.todo_id ? dbApi.getProjectTodo(root.todo_id) : undefined;
  const criteria = item?.plan_id ? planItemAcceptance(item) : [];
  if (!criteria.length) return [];
  return [
    `${ACCEPTANCE_HEADING} (judge every one)`,
    ...criteria.map((c, i) => `${i + 1}. ${c}`),
    ``,
    `For each criterion write one line in your closing comment: \`criterion <n>: met\` or \`criterion <n>: not met - why\`,`,
    `and, in the JSON, \`"criteria": [{"n": 1, "met": true}]\`. A \`pass\` with any criterion not met counts as \`changes_requested\`.`,
    ``,
  ];
}

/** Where the General writes the coder's exact instructions in a correction task. */
export const GENERAL_INSTRUCTIONS_HEADING = `## The General's instructions`;

/**
 * The General's instructions of a correction, for its review: without them the reviewer judged
 * only the original mission, and a finding the General had ruled out of scope came back.
 */
function generalInstructionsSection(task: TaskRow, root: TaskRow): string[] {
  if (task.id === root.id || !task.description) return [];
  const at = task.description.indexOf(GENERAL_INSTRUCTIONS_HEADING);
  if (at < 0) return [];
  const body = task.description.slice(at + GENERAL_INSTRUCTIONS_HEADING.length).trim();
  if (!body || body.startsWith('(The General checks the findings above')) return [];
  return [`## The General's instructions for this correction (iteration ${task.iteration})`, body, ``];
}

/**
 * Catch-up window. An indispensable bound: before this net existed, branches
 * were merged by hand with no `merge` task tied to their review. With no age
 * limit, reconcile would take them for broken chains and spawn merges on
 * already integrated branches. A genuinely broken chain shows up in minutes,
 * not in days.
 */
const RECONCILE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Safety net: catches broken review→merge chains.
 *
 * `handleReviewDone` only runs on the `task_done` event, and that event is
 * volatile — it is lost if the review turns DONE while no listener is
 * registered (orchestrator restarted mid-flight, write performed by another
 * process), or if the chain fails along the way. When it is lost, the work is
 * approved but NEVER integrated, and nothing flags it: every task shows DONE.
 * Lived through on 2026-08-04 on the vault API task (review iter:2 verdict
 * `pass`, a two-commit branch never merged, found by hand).
 *
 * Rather than guessing which cause applies, we periodically rebuild the
 * expected state: every DONE review with a `pass` verdict, attached to a
 * verification chain, must have a child merge task. `spawnMergeTask` is
 * idempotent (the `hasChildTask` guard), so running over it again creates no
 * duplicate.
 *
 * Scheduled by `reconcile.ts`, which carries all of the system's invariants.
 */
export async function reconcileMissingMerges(): Promise<void> {
  const cutoff = Date.now() - RECONCILE_MAX_AGE_MS;
  for (const task of dbApi.listTasks()) {
    if (task.type !== 'review' || task.status !== 'DONE') continue;
    if (task.updated_at < cutoff) continue;
    if (!task.verification_root_id) continue;
    if (isCodeOnlyPipeline(task.pipeline)) continue;
    if (effectiveReviewVerdict(task).verdict !== 'pass') continue;
    if (hasChildTask(task.id, 'merge')) continue;
    // We do not start a further iteration here: if the root has already moved
    // on (code iter N+1), the chain is living its life and this review is a
    // legitimate dead end.
    if (findIterationChild(task, task.verification_root_id)) continue;

    console.warn(`[verification] reconcile: review ${task.id} pass with no merge → catch-up creation`);
    try {
      // Through the nominal path: its lock, and the fan-in that waits for every lens of the round.
      await handleReviewDone(task);
    } catch (err) {
      console.error(`[verification] reconcile: failed on ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Safety net: catches broken code→review chains.
 *
 * Symmetric to `reconcileMissingMerges`, and added for the same reason one
 * notch higher in the chain: nothing was watching UPSTREAM. A closed `code`
 * task whose review had never started (chain killed in flight between the
 * closure and the review's creation) fell off the radar with no signal at all —
 * and the wake loop assumed that "full pipeline ⇒ the review follows" and did
 * not wake the pilot. Result: work finished, never reviewed, never integrated,
 * and a Kanban that simply looks empty.
 *
 * The invariant: every DONE `code` task on a `full` pipeline, with a non-empty
 * diff, has a child review task. `handleCodeDone` already carries every guard
 * (existing child review, live review elsewhere on the chain, empty diff,
 * project not found) and is therefore idempotent: replaying it on a healthy
 * system creates nothing.
 *
 * Scheduled by `reconcile.ts`, which carries all of the system's invariants.
 */
export async function reconcileMissingReviews(): Promise<void> {
  const cutoff = Date.now() - RECONCILE_MAX_AGE_MS;
  for (const task of dbApi.listTasks('DONE')) {
    if (task.type !== 'code') continue;
    if (task.updated_at < cutoff) continue;
    if (isCodeOnlyPipeline(task.pipeline)) continue;
    if (hasChildTask(task.id, 'review')) continue;
    // Already integrated by its coder (merge by reference into a series
    // branch): `handleCodeDone` skips it by design, so selecting it only
    // replayed the same no-op catch-up every 120 s for the whole 6 h window
    // (TODO #1215: task 1e9dbabe, 60 passes in 2 h). The sha is terminal for
    // this invariant: a merged branch is never reviewed afterwards.
    if (task.merged_commit_sha) continue;
    console.warn(`[verification] reconcile: code ${task.id} DONE with no review → catch-up`);
    try {
      // Go back through the nominal path: same guards, same logs, no duplicated
      // logic that could drift from the live version.
      await handleCodeDone(task);
    } catch (err) {
      console.error(`[verification] reconcile: failed on ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Safety net: catches `changes_requested` reviews that produced no iteration.
 *
 * Symmetric to `reconcileMissingMerges` / `reconcileMissingReviews` for the
 * third exit of the chain. A review closed `changes_requested` whose chain was
 * marked CHAIN_DONE without creating iteration N+1 (2026-10-12, review
 * da2cae59: a series task depending on the review was taken for the repair)
 * left the series frozen — the dispatcher only logged "waiting for the repair
 * iteration" — and `reconcileUnchainedTasks` could not see it, the chain being
 * DONE. Invariant: every DONE review with a `changes_requested` verdict on a
 * verification chain has an iteration N+1 on that chain.
 *
 * Bounds:
 *   - iteration cap respected: a review that would ask for iteration
 *     MAX+1 is left to the nominal path (explicit BLOCKED of that review). Replaying
 *     it here every 120 s would fight the General or a human who decided on it;
 *   - a missing or BLOCKED root is skipped (chain abandoned by hand, or already
 *     escalated), otherwise the same failure would repeat on every pass;
 *   - 6 h window, like the other two.
 *
 * Goes back through `handleReviewDone`: same guards, same logs, no duplicated
 * logic. Idempotent: `findIterationChild` finds the iteration it created.
 *
 * Registered by the `kanban-code` plugin next to its siblings.
 */
export async function reconcileMissingChangesRequested(): Promise<void> {
  const cutoff = Date.now() - RECONCILE_MAX_AGE_MS;
  for (const task of dbApi.listTasks('DONE')) {
    if (task.type !== 'review') continue;
    if (task.updated_at < cutoff) continue;
    if (!task.verification_root_id) continue;
    if (isCodeOnlyPipeline(task.pipeline)) continue;
    if (effectiveReviewVerdict(task).verdict !== 'changes_requested') continue;
    if (task.iteration + 1 > MAX_ITERATIONS) continue;
    const root = dbApi.getTask(task.verification_root_id);
    if (!root || root.status === 'BLOCKED') continue;
    if (findIterationChild(task, task.verification_root_id)) continue;

    console.warn(`[verification] reconcile: review ${task.id} changes_requested with no iteration → catch-up`);
    try {
      await handleReviewDone(task);
    } catch (err) {
      console.error(`[verification] reconcile: failed on ${task.id}: ${(err as Error).message}`);
    }
  }
}

/**
 * Verification chain for a freshly closed task: `code` → review, `review` →
 * merge or next iteration. Called by `task-chain.ts` on closure (the
 * `task_done` event), once per task execution (the `chain_ran` guard). Other
 * types are ignored.
 *
 * Awaitable: the caller must be able to wait for the follow-up task to be
 * created before evaluating terminality (doc) or group completion — otherwise
 * it would observe a state where the follow-up does not exist yet (see
 * task-chain.ts).
 */
export async function runVerificationChain(task: TaskRow): Promise<void> {
  if (task.status !== 'DONE') return;
  if (task.type === 'code') return handleCodeDone(task);
  if (task.type === 'review') return handleReviewDone(task);
}

export const VERIFICATION_MAX_ITERATIONS = MAX_ITERATIONS;
