/**
 * The stage of a plan package, computed from its task chain on every read.
 *
 * Phase 3 ("clockwork", 06/12/2026). The four task statuses stay as they are
 * (`PENDING | IN_PROGRESS | DONE | BLOCKED`); above them each package gets ONE
 * honest stage, read from the chain the daemon already keeps: root task,
 * reviews, corrections, merge. Nothing is stored, so nothing can stay wrong
 * after a crash or a restart: the next read says the truth again.
 *
 * The rule that matters most: a code package whose worker reported done is in
 * `review`, not done; a failed review sends it back to work (`rework`, round
 * n/max) and the second failure is `stuck`. Only the closure of its TO DO idea
 * (`todo-closure.ts`, which waits for a proven merge) makes it `done`.
 *
 * Pure: no clock, no database, no git. The caller hands in the chain
 * (`dbApi.listVerificationChain`) and what it knows of the landing.
 */
import type { ProjectTodoRow, TaskRow } from './db.js';
import { effectiveReviewVerdict } from './review-verdict.js';

/** Review rounds of a code chain before it waits for the General (`verification-loop.ts`). */
export const MAX_REVIEW_ROUNDS = 2;

/** The heading of a package's numbered criteria in the worker's and the reviewer's brief. */
export const ACCEPTANCE_HEADING = '## Acceptance criteria';

export const PLAN_STAGES = ['todo', 'in_progress', 'review', 'rework', 'integrate', 'done', 'stuck', 'dropped'] as const;
export type PlanStage = (typeof PLAN_STAGES)[number];

/** Who the package waits on, when it waits: the screen words it. */
export type StageWaitingOn = 'general' | 'worker' | 'review' | 'landing' | 'daemon' | null;

export type StageResult = {
  stage: PlanStage;
  /** Review round of a code chain (1-based); null for other kinds. */
  round: number | null;
  maxRounds: number | null;
  waitingOn: StageWaitingOn;
  /** Why it is stuck or dropped, or what a rework waits for; English, short. */
  reason: string | null;
};

/** What the caller knows of the fenced landing of a task (`task-landings.ts`). */
export type StageLanding = { state: 'result_submitted' | 'imported' | 'landed' | 'landing_failed'; reason: string | null; holds: boolean };

export type StageContext = {
  /** The landing row of a task, null when it has none. */
  landing?: (taskId: string) => StageLanding | null;
};

type ChainTask = Pick<TaskRow,
  'id' | 'type' | 'status' | 'iteration' | 'created_at' | 'verification_root_id' | 'blocked_reason'
  | 'blocked_reason_code' | 'done_comment' | 'merged_commit_sha' | 'pipeline' | 'review_decision'>;

type PlanItemFields = Pick<ProjectTodoRow, 'status' | 'promoted_task_id'> & Partial<Pick<ProjectTodoRow, 'kind' | 'drop_reason'>>;

/** The blocked code a correction waiting for the General's instructions carries. */
const FOR_GENERAL = 'review_findings_for_general';
const CODE_ONLY = new Set(['code-self', 'code-group']);
const REASON_MAX = 300;

function short(text: string | null | undefined): string | null {
  if (!text) return null;
  const line = text.trim();
  return line.length > REASON_MAX ? `${line.slice(0, REASON_MAX - 1).trimEnd()}…` : line;
}

function result(stage: PlanStage, round: number | null, waitingOn: StageWaitingOn = null, reason: string | null = null): StageResult {
  return { stage, round, maxRounds: round === null ? null : MAX_REVIEW_ROUNDS, waitingOn, reason };
}

/** The code task whose round is current: the highest iteration, the newest on a tie. */
function latestCode(codes: readonly ChainTask[]): ChainTask | undefined {
  return [...codes].sort((a, b) => b.iteration - a.iteration || b.created_at - a.created_at)[0];
}

/**
 * The stage a chain stands at, its root being `root`. `done` here means the
 * chain's own proof of a merge (a merge DONE with its sha, a code-only task
 * DONE with its sha); whether the package's idea is closed is the caller's.
 */
export function chainStage(root: ChainTask, chain: readonly ChainTask[], ctx: StageContext = {}): StageResult {
  // Documentation follows a merge and never holds the work back.
  if (root.type !== 'code') return nonCodeStage(root, ctx);
  // The root is part of its chain even when the caller handed only what follows it.
  const withRoot = chain.some((t) => t.id === root.id) ? chain : [root, ...chain];
  const tasks = withRoot.filter((t) => t.type !== 'doc');

  const codes = tasks.filter((t) => t.type === 'code');
  const latest = latestCode(codes) ?? root;
  const round = Math.max(1, latest.iteration || 1);
  const merges = tasks.filter((t) => t.type === 'merge');

  // A correction waiting for the General is the one block that is not "stuck":
  // the round failed and the package is back at work, waiting for instructions.
  const blocked = tasks.filter((t) => t.status === 'BLOCKED');
  const waitsForGeneral = latest.status === 'BLOCKED' && (latest.blocked_reason_code ?? '').includes(FOR_GENERAL);
  const otherBlock = blocked.find((t) => !(t.id === latest.id && waitsForGeneral)
    // A block left on an older round was superseded by the round after it.
    && !(t.type === 'code' && t.iteration < latest.iteration)
    && !(t.type === 'review' && t.iteration < latest.iteration));
  if (otherBlock) return result('stuck', round, 'general', short(otherBlock.blocked_reason) ?? `task ${otherBlock.id.slice(0, 8)} is blocked`);

  const landing = ctx.landing?.(latest.id) ?? null;
  if (landing?.state === 'landing_failed') {
    return result('stuck', round, 'general', short(landing.reason) ?? 'the result could not be landed on the task branch');
  }

  const merged = merges.find((m) => m.status === 'DONE' && !!m.merged_commit_sha);
  if (merged) return result('done', round);
  if (latest.status === 'DONE' && latest.merged_commit_sha && (CODE_ONLY.has(latest.pipeline ?? '') || merges.length === 0)) {
    return result('done', round);
  }
  if (merges.length > 0) return result('integrate', round, 'general', 'review passed, waiting for the merge');

  if (waitsForGeneral) return result('rework', round, 'general', 'review failed, waiting for the General\'s instructions');
  if (latest.status === 'PENDING' || latest.status === 'IN_PROGRESS') {
    if (landing?.holds) return result('in_progress', round, 'landing', 'result handed in, landing on the task branch');
    return round > 1 ? result('rework', round, 'worker', 'review failed, correction running') : result('in_progress', round, 'worker');
  }

  // The worker reported done: the review of this round decides.
  const reviews = tasks.filter((t) => t.type === 'review' && t.iteration === latest.iteration
    && (t.verification_root_id === root.id || t.verification_root_id === null));
  if (reviews.length === 0 || reviews.some((r) => r.status !== 'DONE')) return result('review', round, 'review');
  const verdicts = reviews.map((r) => effectiveReviewVerdict(r).verdict);
  if (verdicts.every((v) => v === 'pass')) return result('integrate', round, 'daemon', 'review passed, the merge is being prepared');
  if (verdicts.includes('changes_requested')) {
    if (round >= MAX_REVIEW_ROUNDS) return result('stuck', round, 'general', `review failed ${MAX_REVIEW_ROUNDS} times`);
    return result('rework', round + 1, 'daemon', 'review failed, the correction is being prepared');
  }
  return result('review', round, 'review');
}

/** Research, documentation and chores: no review, so only todo → in_progress → done. */
function nonCodeStage(root: ChainTask, ctx: StageContext): StageResult {
  if (root.status === 'BLOCKED') return result('stuck', null, 'general', short(root.blocked_reason) ?? 'the task is blocked');
  const landing = ctx.landing?.(root.id) ?? null;
  if (landing?.state === 'landing_failed') return result('stuck', null, 'general', short(landing.reason));
  if (root.status === 'DONE') return result('done', null);
  return result('in_progress', null, 'worker');
}

/**
 * The stage of one plan package: its idea, its chain's root, and the chain.
 * `root` is null while the package was never started.
 */
export function planItemStage(
  item: PlanItemFields,
  root: ChainTask | null,
  chain: readonly ChainTask[],
  ctx: StageContext = {},
): StageResult {
  const code = (item.kind ?? 'code') === 'code';
  const idle = code ? MAX_REVIEW_ROUNDS : null;
  if (item.drop_reason) return { stage: 'dropped', round: null, maxRounds: null, waitingOn: null, reason: short(item.drop_reason) };
  if (!item.promoted_task_id || !root) {
    // Closed without ever starting can only be a person's own gesture on the notebook.
    if (item.status === 'done') return { stage: 'done', round: null, maxRounds: idle, waitingOn: null, reason: null };
    return { stage: 'todo', round: null, maxRounds: idle, waitingOn: null, reason: null };
  }
  const derived = chainStage(root, chain, ctx);
  // Only the closure of the idea says done: it waits for the merge to land.
  if (item.status === 'done') return { ...derived, stage: 'done', waitingOn: null, reason: null };
  if (derived.stage === 'done') {
    return code
      ? { ...derived, stage: 'integrate', waitingOn: 'landing', reason: 'merged, waiting for it to land' }
      : { ...derived, stage: 'in_progress', waitingOn: 'landing', reason: 'finished, waiting for it to land' };
  }
  return derived;
}

export type PlanSummary = {
  total: number;
  done: number;
  dropped: number;
  stuck: number;
  /** Every package is done or dropped. */
  finished: boolean;
  /** Nothing moves on its own any more: every package is done, dropped or stuck. */
  settled: boolean;
};

export function planSummary(stages: readonly Pick<StageResult, 'stage'>[]): PlanSummary {
  const count = (s: PlanStage) => stages.filter((x) => x.stage === s).length;
  const done = count('done');
  const dropped = count('dropped');
  const stuck = count('stuck');
  const total = stages.length;
  return {
    total, done, dropped, stuck,
    finished: total > 0 && done + dropped === total,
    settled: total > 0 && done + dropped + stuck === total,
  };
}
