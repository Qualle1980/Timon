/**
 * One pull request per work plan (phase 3, step D10; Ahmad, 06/12/2026).
 *
 * In a project that lands through pull requests (`project-integration.ts`,
 * mode `pr`), every code package of a plan goes to ONE integration branch,
 * the plan's (`plans.branch`), and the plan lands in the target through ONE
 * pull request:
 *
 *   1. The first package started gives the plan its branch (`planBranchFor`),
 *      `<prefix><slug of the plan title>`; every later package reuses it.
 *   2. Before that package's worker starts, the daemon opens the plan's pull
 *      request as a draft (`ensurePlanDraftPullRequest`, called by the
 *      dispatcher): an empty start commit on the branch, the usual checks,
 *      a push that is never forced, a draft pull request. A failure blocks
 *      the task (`draft_pr_failed`) and no worker starts: the General is woken.
 *   3. A package whose review passed is integrated by the General into the
 *      plan's branch, with the person's yes (`general-integrate.ts`), and the
 *      branch is pushed to the open pull request.
 *   4. Once every package is integrated or struck, the draft is marked ready
 *      (`markPlanPullRequestReadyIfIntegrated`). Merging it into the target
 *      stays the person's own act on the forge; the landing poller sees the
 *      merge and closes the packages.
 *
 * Nobody but the daemon writes to the forge here, and only with the project's
 * account, remote and push URL. A project that merges locally keeps the plan
 * without a branch: its packages land one by one, as before.
 */
import { loadConfig } from './agent-config.js';
import { daemonMessage } from './daemon-message.js';
import { dbApi, planItemAcceptance, type PlanRow, type ProjectTodoRow, type TaskRow } from './db.js';
import { integrationBranchName, integrationBranchRefusal } from './git-integration.js';
import { planItemOfTask } from './plan-service.js';
import { openDraftPullRequest, type DraftPrText, type PrOpenDeps } from './pr-open.js';
import { readProjectIntegration } from './project-integration.js';

/** How the code packages of a plan land. */
export type PlanBranch =
  | { kind: 'local' }
  | { kind: 'pr'; branch: string }
  | { kind: 'refused'; reason: string };

/** When the title gives no usable name. */
const FALLBACK_SLUG = 'work-plan';
/** Suffixes tried when the name is already the branch of another job. */
const MAX_SUFFIX = 9;

/**
 * The integration branch of the plan's code packages, chosen once. A project
 * Timon does not know or that merges locally gets `local`; a setting that no
 * longer validates refuses, never guesses.
 */
export function planBranchFor(plan: PlanRow): PlanBranch {
  let read: ReturnType<typeof readProjectIntegration>;
  try { read = readProjectIntegration(plan.project); } catch { return { kind: 'local' }; }
  if (read.invalid) {
    return { kind: 'refused', reason: `the integration setting of project ${plan.project} is invalid (${read.invalid})` };
  }
  if (read.integration.mode !== 'pr') return { kind: 'local' };
  if (plan.branch) return { kind: 'pr', branch: plan.branch };
  const prefix = read.integration.branch_prefix;
  const first = integrationBranchName(plan.title, { prefix }) ?? `${prefix}${FALLBACK_SLUG}`;
  const name = freeName(first);
  if (!name) return { kind: 'refused', reason: `no free branch name could be drawn from the plan title (${first} is taken)` };
  const refusal = integrationBranchRefusal(name);
  if (refusal) return { kind: 'refused', reason: refusal };
  const claimed = dbApi.claimPlanBranch(plan.id, name);
  return claimed ? { kind: 'pr', branch: claimed } : { kind: 'refused', reason: 'the plan is gone' };
}

/** What the draft pull request of a plan says: its goal and its packages with their criteria. */
export function planPullRequestText(plan: PlanRow, items: readonly ProjectTodoRow[]): DraftPrText {
  const lines: string[] = [];
  if (plan.goal?.trim()) lines.push(plan.goal.trim(), '');
  lines.push('Packages of this plan:', '');
  items.forEach((item, i) => {
    const struck = item.drop_reason ? ' (struck)' : '';
    lines.push(`${i + 1}. ${item.text.trim()}${struck}`);
    for (const criterion of planItemAcceptance(item)) lines.push(`   - ${criterion}`);
  });
  lines.push('', 'Opened as a draft when the first package started. It is marked ready once every package '
    + 'has passed its review and been integrated here; merging it stays a person\'s decision.');
  return {
    title: plan.title.trim(),
    body: lines.join('\n'),
    startMessage: `chore: start ${plan.title.trim()}`,
  };
}

/** The ids no public text of the plan may carry: its tasks' and its own. */
function planChainIds(plan: PlanRow, items: readonly ProjectTodoRow[]): string[] {
  const ids = new Set<string>([plan.id]);
  for (const item of items) {
    if (!item.promoted_task_id) continue;
    ids.add(item.promoted_task_id);
    for (const t of dbApi.listVerificationChain(item.promoted_task_id)) ids.add(t.id);
  }
  return [...ids];
}

function agentRepo(agentName: string): string | null {
  try { return loadConfig(agentName).cwd ?? null; } catch { return null; }
}

export type DraftPrStep =
  | { ok: true; skipped: true }
  | { ok: true; skipped: false; prUrl: string; opened: boolean }
  | { ok: false; branch: string; reason: string };

/**
 * The plan's draft pull request, before the worker of one of its code packages
 * starts. Applies only to a code task of a plan package on an integration branch
 * landed by pull request; everything else is skipped. Called once the branch
 * exists (`blockIfBaseUnavailable` recorded its row).
 */
export async function ensurePlanDraftPullRequest(task: TaskRow, deps: PrOpenDeps = {}): Promise<DraftPrStep> {
  if (task.type !== 'code' || task.integration_mode !== 'pr' || !task.base_branch) return { ok: true, skipped: true };
  const found = planItemOfTask(task);
  if (!found) return { ok: true, skipped: true };
  const branch = task.base_branch;
  const repo = (deps.agentCwd ?? agentRepo)(task.agent_name);
  const row = repo ? dbApi.getIntegration(repo, branch) : undefined;
  if (!row) return { ok: false, branch, reason: `${branch} has no integration record in the project's repository` };
  const items = dbApi.listPlanItems(found.plan.id);
  const out = await openDraftPullRequest(row, planPullRequestText(found.plan, items), planChainIds(found.plan, items), deps);
  if (!out.ok) return { ok: false, branch, reason: out.reason };
  if (out.opened) console.log(`[plan-pr] draft pull request of plan ${found.plan.id} on ${branch}: ${out.pr.url}`);
  return { ok: true, skipped: false, prUrl: out.pr.url, opened: out.opened };
}

/**
 * The dispatcher's step: true when the task was BLOCKED because the plan's
 * draft pull request could not be opened. No worker starts then, and the
 * blocked task wakes the General with the reason.
 */
export async function blockIfDraftPullRequestFails(task: TaskRow, deps: PrOpenDeps = {}): Promise<boolean> {
  let step: DraftPrStep;
  try {
    step = await ensurePlanDraftPullRequest(task, deps);
  } catch (err) {
    step = { ok: false, branch: task.base_branch ?? 'none', reason: `unexpected error: ${(err as Error).message.slice(0, 200)}` };
  }
  if (step.ok) return false;
  const reason = `The draft pull request of the plan on ${step.branch} could not be opened: ${step.reason}. `
    + 'The worker was not started. Fix the cause (account, remote, network), then unblock the task.';
  console.warn(`[plan-pr] task ${task.id} → BLOCKED: ${step.reason}`);
  dbApi.updateTaskStatus(task.id, 'BLOCKED', {
    blockedReason: reason,
    blockedReasonCode: daemonMessage('draft_pr_failed', { branch: step.branch, detail: step.reason }),
  });
  return true;
}

/** `first`, or `first-2` … when an earlier job already used the name. */
function freeName(first: string): string | null {
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const name = n === 1 ? first : `${first}-${n}`;
    if (dbApi.listIntegrationsByBranch(name).length === 0 && !dbApi.planBranchTaken(name)) return name;
  }
  return null;
}
