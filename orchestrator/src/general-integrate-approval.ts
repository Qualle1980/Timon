/**
 * The person's yes before the General integrates into a base (the maintainer, 04/12/2026 evening).
 *
 * The General runs in `auto` mode: Claude Code's own classifier lets `task_integrate` through
 * without asking Timon, so in cycle test 3b the General merged into main on its own. The daemon
 * now asks instead: the General's call opens an approval card only a person can answer and
 * returns at once (`waiting_for_person`); the person's Allow runs the integration in the daemon,
 * and either answer reaches the General as a wake-up message. A second call while the card is
 * open opens no second card. A person or the operator's CLI calling the route is the yes itself.
 */
import { randomUUID } from 'node:crypto';
import { dbApi, type TaskRow } from './db.js';
import { listPending, requestPermission, type PermissionDecision } from './permissions.js';
import { integrateTaskBranch, type IntegrateResult } from './general-integrate.js';
import { planOfPlanBranch } from './plan-pr.js';
import { hasSevereFinding, parseReviewDecision, reviewRanChecks } from './review-verdict.js';
import { messageDateTime } from './message-dates.js';
import { WAKE_SENDER } from './user-origin.js';

/** The tool name the card carries: person-only whatever its input (`PERSON_ONLY_TOOLS`). */
export const INTEGRATE_TOOL = 'mcp__timon__task_integrate';
/** The word the General's wake-up about a merge answer opens with. */
export const INTEGRATE_WAKE_WORD = 'MERGE-ANSWER';

export type IntegrateApproval = { status: 'waiting_for_person'; request_id: string; reused: boolean };

/** The open card of this task, if the person has not answered it yet. */
function openCard(missionId: string, taskId: string): string | null {
  for (const p of listPending(missionId)) {
    if (p.tool_name !== INTEGRATE_TOOL) continue;
    const input = p.input as { task_id?: unknown } | null;
    if (input && input.task_id === taskId) return p.id;
  }
  return null;
}

function tellGeneral(general: { agent: string; missionId: string }, task: TaskRow, title: string, body: string): void {
  dbApi.enqueueMessage({
    id: randomUUID(),
    fromMission: general.missionId,
    fromAgent: WAKE_SENDER,
    toAgent: general.agent,
    toMission: general.missionId,
    kind: 'notification',
    payload: JSON.stringify({ kind: 'wake_recap', title: `${INTEGRATE_WAKE_WORD}: ${title}`, body, task_id: task.id }),
  });
}

/** What an integration ended with, as the General's message needs it. */
type Outcome = { ok: true; sha: string; base: string; branch: string; published?: boolean; note?: string } | { ok: false; reason: string };

/** What the General reads once the person answered. */
export function answerMessage(
  task: Pick<TaskRow, 'id' | 'title'>,
  decision: PermissionDecision,
  result: Outcome | null,
  /** When the person answered; host local time with UTC offset in the body. */
  answeredAt: number = Date.now(),
): { title: string; body: string } {
  const name = `"${task.title}" (${task.id})`;
  const when = messageDateTime(answeredAt);
  if (decision.behavior === 'deny') {
    return {
      title: `the person declined the merge of ${task.title}`,
      body: `${INTEGRATE_WAKE_WORD} The person declined integrating ${name} at ${when}. Do not integrate it. `
        + `Their reason: ${decision.message || 'none given'}. Ask them what should change if it is unclear.`,
    };
  }
  if (result?.ok) {
    return {
      title: `${task.title} is integrated`,
      body: `${INTEGRATE_WAKE_WORD} The person allowed it at ${when} and Timon integrated ${name}: ${result.branch} is in ${result.base} at ${result.sha}. `
        // A package of a work plan: what its pull request now shows.
        + (result.note ? `Plan pull request: ${result.note}. ` : '')
        // Never "published" on a push the forge did not confirm (live test 2026-12-06: an empty pull request).
        + (result.published === false
          ? 'It is NOT on the pull request yet: do not report it as published and do not push the plan\'s branch '
            + 'yourself; Timon publishes it again on its own. Tell the person it is integrated locally and waits for GitHub. '
          : '')
        + 'Report it to the person in one line and go on with the job.',
    };
  }
  return {
    title: `the merge of ${task.title} failed`,
    body: `${INTEGRATE_WAKE_WORD} The person allowed it at ${when}, but integrating ${name} failed: ${result?.reason ?? 'unknown reason'}. `
      + 'Fix the cause (a conflict goes to a worker as a new code task), then call task_integrate again.',
  };
}

/**
 * The commit the reviews of this merge task judged, when they all agree on one; otherwise null.
 * The card shows it, and the person's yes holds for it alone: if a review runs again on another
 * commit while the card is open, the yes no longer covers what would be merged.
 */
export function approvedSha(task: Pick<TaskRow, 'deps'>): string | null {
  let deps: string[] = [];
  try { deps = JSON.parse(task.deps) as string[]; } catch { /* none */ }
  const shas = new Set(deps
    .map((id) => dbApi.getTask(id))
    .filter((t): t is TaskRow => t?.type === 'review')
    .map((t) => t.reviewed_commit_sha ?? ''));
  return shas.size === 1 && !shas.has('') ? [...shas][0]! : null;
}

/** Why the person's yes no longer covers the merge, or null when it still does. */
export function staleApproval(approved: string | null, now: string | null): string | null {
  if (approved === null) return 'no reviewed commit could be named when the person was asked, so their yes covers no commit. Ask again with task_integrate once the reviews have closed.';
  if (now !== approved) return `the reviewed commit changed after the person was asked (they approved ${approved.slice(0, 12)}, the reviews now stand for ${now ? now.slice(0, 12) : 'no single commit'}): what they approved is no longer what would be merged. Ask again with task_integrate.`;
  return null;
}

/**
 * Why integrating this merge task needs the person's card, or null when it is routine
 * (the maintainer, 07/12/2026: routine approvals yes, safety limits no). Routine is a package of a
 * work plan going into the plan's own branch, never the target: its review passed on the
 * one commit that would be merged, named a check that ran and none that failed, and found
 * nothing critical or high. Merging the plan's pull request into the target stays the
 * person's on the forge. A new commit voids the review (`approvalRefusal`, held again in
 * `integrateTaskBranch`), and a conflict still blocks the task with its files.
 */
export function routineRefusal(task: TaskRow): string | null {
  // A project that integrates locally ('branch' mode) never reaches a forge by this merge: pushing
  // stays a separate step behind the person's yes. The maintainer, 09/12/2026: the General integrates such
  // reviewed packages himself; a card per package only made the person click through (Livetest 9).
  // Local projects carry no mode at all (salon-termine: integration_mode null) or 'branch'.
  const local = task.integration_mode !== 'pr' && task.landing !== 'pr';
  const plan = task.integration_mode === 'pr' && task.landing !== 'pr' && task.base_branch
    ? planOfPlanBranch(task, task.base_branch) : null;
  if (!plan && !local) return 'it is not a package of a work plan going into the plan\'s branch, nor a locally integrated project';
  if (approvedSha(task) === null) return 'its reviews do not stand for one commit';
  let deps: string[] = [];
  try { deps = JSON.parse(task.deps) as string[]; } catch { /* none */ }
  const reviews = deps.map((id) => dbApi.getTask(id)).filter((t): t is TaskRow => t?.type === 'review');
  for (const review of reviews) {
    if (review.status !== 'DONE') return `review ${review.id.slice(0, 8)} is ${review.status}`;
    // The General accepted it (`review_decide`): its reason on record stands for the checks and
    // the findings, as it does at the review gate (`verification-loop.ts`).
    if (parseReviewDecision(review.review_decision)?.decision === 'accept') continue;
    if (!reviewRanChecks(review.done_comment)) return `review ${review.id.slice(0, 8)} names no check that passed, or one that failed`;
    if (hasSevereFinding(review.done_comment)) return `review ${review.id.slice(0, 8)} found something critical or high`;
  }
  return null;
}

/**
 * Puts the General's merge in front of the person. `integrate` is injected for the tests; the route
 * passes `integrateTaskBranch`.
 */
export function requestIntegrateApproval(
  general: { agent: string; missionId: string },
  task: TaskRow,
  integrate: (taskId: string) => Promise<IntegrateResult> = integrateTaskBranch,
  /** The General's words for the person: what lands, the checks it ran, its recommendation. */
  summary = '',
): IntegrateApproval {
  const open = openCard(general.missionId, task.id);
  if (open) return { status: 'waiting_for_person', request_id: open, reused: true };
  const sha = approvedSha(task);
  const decision = requestPermission({
    mission_id: general.missionId,
    agent: general.agent,
    tool_name: INTEGRATE_TOOL,
    input: { task_id: task.id, title: task.title, branch: task.branch_name ?? null, base: task.base_branch ?? null, sha, summary: summary.trim().slice(0, 1200) },
    tool_use_id: `integrate-${task.id}-${randomUUID()}`,
  });
  void decision.then(async (answer) => {
    let result: Outcome | null = null;
    const stale = answer.behavior === 'allow' ? staleApproval(sha, approvedSha(dbApi.getTask(task.id) ?? task)) : null;
    if (stale) {
      console.warn(`[general-integrate] ${task.id}: the person's yes is not merged, ${stale}`);
      result = { ok: false, reason: stale };
    } else if (answer.behavior === 'allow') {
      try {
        result = await integrate(task.id);
      } catch (err) {
        // Not passed on: an unexpected failure may quote a path of this machine.
        console.error(`[general-integrate] integrating ${task.id} after the person's yes failed: ${(err as Error).message}`);
        result = { ok: false, reason: 'the integration stopped with an unexpected error (see the daemon log)' };
      }
    }
    const { title, body } = answerMessage(task, answer, result);
    tellGeneral(general, task, title, body);
  });
  const id = openCard(general.missionId, task.id);
  return { status: 'waiting_for_person', request_id: id ?? 'pending', reused: false };
}
