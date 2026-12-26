/**
 * The outbox of the plans' branches (transactional outbox; the maintainer, 07/12/2026).
 *
 * The General's integration records the commit a plan's pull request must get
 * (`integrations.publish_pending_sha`) before the plan's branch moves
 * (`general-integrate.ts`), and `publishPlanBranch` clears it only once the
 * forge shows a head that contains it. What a failed push, a network outage or
 * a restart left there is published again here, on every pass of the landing
 * poller (`integration-poller.ts`: the first one a minute after the daemon
 * starts, then every minute while a pull request is open).
 *
 * Publishing only: the package was integrated once and is never integrated
 * again, and nothing here merges. The same checks as any push of the plan's
 * branch hold (`pushIntegrationUpdate`); marking the draft ready once every
 * package is in stays `publishPlanBranch`'s, and merging it the person's.
 */
import { dbApi, type IntegrationRow } from './db.js';
import { publishPlanBranch, type PlanPublishDeps } from './plan-pr.js';
import { isAncestor, refSha } from './pr-open.js';

export type OutboxOutcome = {
  integrationId: string;
  branch: string;
  /**
   * - `published`: the forge shows it now, the outbox is empty;
   * - `waiting`: not yet, tried again on the next pass;
   * - `dropped`: nothing left to publish (the branch never got the commit, or
   *   its pull request is concluded); the outbox is emptied, with the reason
   *   in the log;
   * - `held`: kept as is, it cannot be tried now (no open pull request yet, no
   *   plan, no branch).
   */
  result: 'published' | 'waiting' | 'dropped' | 'held';
  detail: string;
};

async function republishOne(row: IntegrationRow, waiting: string, deps: PlanPublishDeps): Promise<OutboxOutcome> {
  const at = { integrationId: row.id, branch: row.branch };
  const short = waiting.slice(0, 12);
  if (row.state === 'merged' || row.state === 'closed') {
    dbApi.clearIntegrationPublishPending(row.id, waiting);
    return { ...at, result: 'dropped', detail: `the pull request is ${row.state}: ${short} can no longer reach it` };
  }
  if (row.state !== 'open') return { ...at, result: 'held', detail: 'the plan\'s pull request is not open yet' };
  const tip = await refSha(row.repo, `refs/heads/${row.branch}`);
  if (!tip) return { ...at, result: 'held', detail: `${row.branch} cannot be read in ${row.repo}` };
  // Recorded before the branch moved: a daemon stopped before the move left a commit the branch never got.
  if (tip !== waiting && !(await isAncestor(row.repo, waiting, tip))) {
    dbApi.clearIntegrationPublishPending(row.id, waiting);
    return { ...at, result: 'dropped', detail: `${row.branch} never got ${short}: nothing to publish` };
  }
  const plan = row.project ? dbApi.getPlanByBranch(row.project, row.branch) : undefined;
  if (!plan) return { ...at, result: 'held', detail: `no plan of project ${row.project ?? 'none'} lands on ${row.branch}` };
  const published = await publishPlanBranch(plan, row.repo, deps);
  return { ...at, result: published.pushed ? 'published' : 'waiting', detail: published.detail };
}

/** One pass over the outbox: every commit still waiting is published again. Never throws. */
export async function republishPendingPlans(deps: PlanPublishDeps = {}): Promise<OutboxOutcome[]> {
  const outcomes: OutboxOutcome[] = [];
  for (const row of dbApi.listIntegrationsWithPendingPublish()) {
    const waiting = row.publish_pending_sha;
    if (!waiting) continue;
    let outcome: OutboxOutcome;
    try {
      outcome = await republishOne(row, waiting, deps);
    } catch (err) {
      outcome = { integrationId: row.id, branch: row.branch, result: 'waiting', detail: (err as Error).message.slice(0, 200) };
    }
    if (outcome.result === 'published') console.log(`[plan-outbox] ${row.branch}: ${waiting.slice(0, 12)} published (${outcome.detail})`);
    else if (outcome.result === 'dropped') console.warn(`[plan-outbox] ${row.branch}: ${outcome.detail}`);
    else console.warn(`[plan-outbox] ${row.branch}: ${waiting.slice(0, 12)} still waits: ${outcome.detail}`);
    outcomes.push(outcome);
  }
  return outcomes;
}
