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
import { dbApi, type PlanRow } from './db.js';
import { integrationBranchName, integrationBranchRefusal } from './git-integration.js';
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

/** `first`, or `first-2` … when an earlier job already used the name. */
function freeName(first: string): string | null {
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const name = n === 1 ? first : `${first}-${n}`;
    if (dbApi.listIntegrationsByBranch(name).length === 0 && !dbApi.planBranchTaken(name)) return name;
  }
  return null;
}
