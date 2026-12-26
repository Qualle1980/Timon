/**
 * One pull request per work plan (phase 3, step D10; the maintainer, 06/12/2026).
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
import { dbApi, planItemAcceptance, planItemAssignment, type IntegrationRow, type PlanRow, type ProjectTodoRow, type TaskRow } from './db.js';
import { integrationBranchName, integrationBranchRefusal } from './git-integration.js';
import { githubForge, gitTransport, type ForgeReadyMarker } from './host/forge.js';
import { planItemOfTask, planItemView } from './plan-service.js';
import {
  isAncestor, openDraftPullRequest, pullRequestSetting, pushIntegrationUpdate, type DraftPrText, type PrOpenDeps,
} from './pr-open.js';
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

/** What the draft pull request of a plan says: its goal, its packages with their criteria and planned builder. */
export function planPullRequestText(plan: PlanRow, items: readonly ProjectTodoRow[]): DraftPrText {
  const lines: string[] = [];
  if (plan.goal?.trim()) lines.push(plan.goal.trim(), '');
  lines.push('Packages of this plan:', '');
  items.forEach((item, i) => {
    const struck = item.drop_reason ? ' (struck)' : '';
    lines.push(`${i + 1}. ${item.text.trim()}${struck}`);
    for (const criterion of planItemAcceptance(item)) lines.push(`   - ${criterion}`);
    // The plan's wish, as approved; who really ran it is the closing report's. Never guessed when not said.
    const who = planItemAssignment(item);
    if (who) {
      const llm = who.backend && who.model ? `${who.backend} / ${who.model}`
        : who.model ? who.model
          : who.backend ? who.backend
            : null;
      lines.push(`   Planned builder: ${who.worker}${llm ? ` (${llm})` : ''}. Why: ${who.why}`);
    }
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

export type PlanPublishDeps = PrOpenDeps & {
  /** Stand-in for the forge that turns the draft ready: tests never reach GitHub. */
  readyMarker?: (configDir: string | null) => ForgeReadyMarker;
};

/** The chain of a merge task works for a package of a plan whose branch is `base`. */
export function planOfPlanBranch(task: TaskRow, base: string): PlanRow | null {
  const found = planItemOfTask(task);
  return found && found.plan.branch === base ? found.plan : null;
}

export type PlanPublishOutcome = { pushed: boolean; ready: boolean; detail: string };

/**
 * After the General integrated a package into the plan's branch: the branch is
 * pushed to the plan's open pull request (never forced, the same checks as the
 * opening), and once every package is integrated or struck, the draft is marked
 * ready. Merging it stays the person's act on the forge. `pushed` only once
 * the forge shows the branch's head, read back after the push; then the commit
 * waiting in the outbox (`publish_pending_sha`) is cleared. Never throws: the
 * package is integrated locally whatever the forge answers, and the outbox
 * tries again (`plan-publish-outbox.ts`).
 */
export async function publishPlanBranch(plan: PlanRow, repo: string, deps: PlanPublishDeps = {}): Promise<PlanPublishOutcome> {
  const branch = plan.branch;
  const row = branch ? planIntegration(plan, branch, repo) : undefined;
  if (!branch || !row) return { pushed: false, ready: false, detail: 'the plan\'s branch has no integration record' };
  if (row.state !== 'open') return { pushed: false, ready: false, detail: `the plan's pull request is ${row.state === 'branch' ? 'not open yet' : row.state}` };
  const items = dbApi.listPlanItems(plan.id);
  let pushed: Awaited<ReturnType<typeof pushIntegrationUpdate>>;
  try {
    pushed = await pushIntegrationUpdate(row, planChainIds(plan, items), deps);
  } catch (err) {
    return { pushed: false, ready: false, detail: `the push stopped: ${(err as Error).message.slice(0, 200)}${RETRY_NOTE}` };
  }
  if (!pushed.ok) return { pushed: false, ready: false, detail: `${branch} was not pushed to its pull request: ${pushed.reason}${RETRY_NOTE}` };
  const setting = pullRequestSetting(row, row.project);
  // Published means the forge shows it: a push git called a success is read back.
  const head = pushed.head_sha;
  const shown = 'refusal' in setting || !head ? null : await remoteHeadOf(row, setting.remoteUrl, deps);
  if (!head || shown !== head) {
    const short = head ? head.slice(0, 12) : 'its head';
    return { pushed: false, ready: false, detail: `${branch} was sent, but the forge does not show ${short} yet${RETRY_NOTE}` };
  }
  await clearOutboxUpTo(row, head);
  await stampPublishedPackages(items, row.repo, head);
  if (!allIntegrated(items)) return { pushed: true, ready: false, detail: `${branch} pushed to ${row.pr_url ?? 'its pull request'}` };
  if ('refusal' in setting || !row.pr_number) {
    return { pushed: true, ready: false, detail: `${branch} pushed; the draft stays a draft: ${'refusal' in setting ? setting.refusal : 'no pull request number'}` };
  }
  const marker = (deps.readyMarker ?? ((dir) => githubForge(dir, deps.runners)))(setting.setting.gh_config_dir);
  const ready = await marker.markReady(setting.repository, row.pr_number);
  if (!ready.ok) return { pushed: true, ready: false, detail: `${branch} pushed; the draft could not be marked ready: ${ready.reason}` };
  console.log(`[plan-pr] plan ${plan.id}: every package integrated, ${row.pr_url ?? branch} marked ready`);
  // The person's merge is the next step: the poller looks again within the minute.
  // Late: the poller's module graph imports this one, and a static import left
  // `executors` uninitialized for a test that loads the cleanup first.
  void import('./integration-poller.js').then((m) => m.requestIntegrationPoll()).catch(() => undefined);
  return { pushed: true, ready: true, detail: `every package is integrated: ${row.pr_url ?? branch} is ready for the person's merge` };
}

/** Said whenever a publication did not go through: the outbox keeps it. */
const RETRY_NOTE = '. The package stays integrated; Timon publishes it again every minute and after a restart';

/** The head of the plan's branch on the forge, or null when it cannot be read. */
async function remoteHeadOf(row: IntegrationRow, remoteUrl: string, deps: PlanPublishDeps): Promise<string | null> {
  const transport = (deps.transport ?? ((r) => gitTransport(r, deps.runners)))(row.repo);
  const read = await transport.remoteBranchSha(remoteUrl, row.branch);
  return read.ok ? read.sha : null;
}

/**
 * Empties the outbox of the plan's branch once the forge shows `head`: the
 * commit waiting there is published when `head` contains it. A newer commit
 * integrated meanwhile stays waiting (`clearIntegrationPublishPending` only
 * clears the commit it was given).
 */
async function clearOutboxUpTo(row: IntegrationRow, head: string): Promise<void> {
  const waiting = dbApi.getIntegrationById(row.id)?.publish_pending_sha;
  if (!waiting) return;
  if (waiting === head || await isAncestor(row.repo, waiting, head)) dbApi.clearIntegrationPublishPending(row.id, waiting);
}

/**
 * The packages the forge now shows: each whose General's merge `head` contains
 * gets its `published_at` (the "in the pull request" step of its delivery).
 * Only after the forge was read back, so the board never says "in the pull
 * request" for a push that did not arrive.
 */
async function stampPublishedPackages(items: readonly ProjectTodoRow[], repo: string, head: string): Promise<void> {
  for (const item of items) {
    if (item.published_at || !item.promoted_task_id) continue;
    const merged = dbApi.listVerificationChain(item.promoted_task_id)
      .find((t) => t.type === 'merge' && t.status === 'DONE' && t.merged_commit_sha)?.merged_commit_sha;
    if (merged && (merged === head || await isAncestor(repo, merged, head))) dbApi.markPlanItemPublished(item.id);
  }
}

/**
 * The integration row of the plan's branch. It is recorded under the project's
 * checkout, while the General may integrate from a linked worktree of it (the
 * code task's checkout, live until the worktree collector disposes it): the
 * plan's branch name is unique among integrations (`freeName`), so the row of
 * the same project with that branch is the plan's whatever folder asks.
 */
export function planIntegration(plan: PlanRow, branch: string, repo: string): IntegrationRow | undefined {
  const exact = dbApi.getIntegration(repo, branch);
  if (exact) return exact;
  const same = dbApi.listIntegrationsByBranch(branch).filter((r) => r.project === plan.project);
  return same.length === 1 ? same[0] : undefined;
}

/** Every package is integrated into the plan's branch (or landed) or struck, and one at least was built. */
function allIntegrated(items: readonly ProjectTodoRow[]): boolean {
  const views = items.map(planItemView);
  const built = views.filter((v) => v.stage !== 'dropped');
  return built.length > 0 && built.every((v) => v.stage === 'done' || (v.stage === 'integrate' && v.waiting_on === 'landing'));
}

/** `first`, or `first-2` … when an earlier job already used the name. */
function freeName(first: string): string | null {
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const name = n === 1 ? first : `${first}-${n}`;
    if (dbApi.listIntegrationsByBranch(name).length === 0 && !dbApi.planBranchTaken(name)) return name;
  }
  return null;
}
