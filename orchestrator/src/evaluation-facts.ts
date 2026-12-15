/**
 * Reads the measurable facts of one code → review → merge chain (plan §4.4).
 *
 * Every figure comes from columns the daemon itself filled. Agent prose in
 * `done_summary` / `done_comment` is never evidence of success — the comment is
 * only parsed for a review verdict shape. CI is injected by the caller
 * (`opts.ciOf`); the CI table lives elsewhere. Ideas adapted from Reef
 * (Apache-2.0), ACE (arXiv 2510.04618) and ReasoningBank (arXiv 2509.25140).
 */
import { db, dbApi, type TaskRow } from './db.js';
import { voteCorrections } from './evaluation-feedback.js';
import type { ChainFacts, ChainOutcome, FirstReview } from './evaluation-types.js';
import { effectiveReviewVerdict, parseReviewVerdict } from './review-verdict.js';
import { ensureLessonSchema, VOTE_CORRECTION_LIKE } from './lessons.js';
import { ensureLessonPatternSchema } from './lesson-patterns.js';

// The rule and correction counts read these tables: make sure they exist even
// when the evaluator loads before the lesson modules (a fresh home, a test).
ensureLessonSchema();
ensureLessonPatternSchema();

/** Human stops on `interrupted_reason` — same set as experience.ts. */
const HUMAN_STOP = new Set(['user_stop', 'stopped']);

/** Last N experience rows of the same task type form the baseline. */
const BASELINE_LIMIT = 30;

export type ReadChainFactsOpts = {
  /** CI reading for this root; default null (the CI table is built elsewhere). */
  ciOf?: (rootTaskId: string) => ChainFacts['ci'];
  /** Clock for an open chain's duration; default Date.now(). */
  now?: number;
};

type ExperienceAgg = {
  runs: number;
  failedRuns: number;
};

type SpanAgg = {
  tools: number;
  errors: number;
  tokensIn: number;
  tokensOut: number;
  rows: number;
};

type MissionTokenAgg = {
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
};

function chainTasks(rootTaskId: string): TaskRow[] {
  // Prefer the full chain (root + tagged children + merge via deps); fall back
  // to root + verification_root_id peers when the helper is enough.
  const full = dbApi.listVerificationChain(rootTaskId);
  if (full.length > 0) return full;
  const root = dbApi.getTask(rootTaskId);
  if (!root) return [];
  const tagged = dbApi.listTasksByVerificationRoot(rootTaskId);
  return [root, ...tagged.filter((t) => t.id !== root.id)];
}

function outcomeOfChain(tasks: TaskRow[]): ChainOutcome {
  if (tasks.some((t) => t.merged_commit_sha != null && t.merged_commit_sha !== '')) {
    return 'merged';
  }
  if (tasks.some((t) => t.status === 'PENDING' || t.status === 'IN_PROGRESS')) {
    return 'waiting';
  }
  // Never merged and no longer wanted: what is left half done is nobody's result.
  if (packageStruck(tasks)) return 'cancelled';
  const blocked = tasks.filter((t) => t.status === 'BLOCKED');
  const failed = blocked.some(
    (t) => t.interrupted_reason != null && !HUMAN_STOP.has(t.interrupted_reason),
  );
  if (failed) return 'failed';
  const cancelled = blocked.some(
    (t) => t.interrupted_reason != null && HUMAN_STOP.has(t.interrupted_reason),
  );
  if (cancelled) return 'cancelled';
  // BLOCKED with no interruption: waiting on a person decision.
  if (blocked.some((t) => t.interrupted_reason == null)) return 'waiting';
  if (tasks.length > 0 && tasks.every((t) => t.status === 'DONE')) return 'done';
  return 'waiting';
}

/** The chain's reviews, the first round first. */
function reviewTasks(tasks: TaskRow[]): TaskRow[] {
  return tasks
    .filter((t) => t.type === 'review')
    .sort((a, b) => (a.iteration ?? 1) - (b.iteration ?? 1) || a.created_at - b.created_at || a.id.localeCompare(b.id));
}

type ReviewFigures = { verdict: FirstReview; met: number | null; total: number | null };

/** The reviewer's own words, never the General's override: `settledBy` carries that separately. */
function reviewFigures(review: TaskRow | null | undefined): ReviewFigures {
  if (!review) return { verdict: 'none', met: null, total: null };
  const { verdict, criteria } = parseReviewVerdict(review.done_comment);
  if (!criteria || criteria.length === 0) return { verdict, met: null, total: null };
  return { verdict, met: criteria.filter((c) => c.met).length, total: criteria.length };
}

/** A person, or the General, struck the plan package this chain was for. */
function packageStruck(tasks: readonly TaskRow[]): boolean {
  return tasks.some((t) => t.todo_id != null && Boolean(dbApi.getProjectTodo(t.todo_id)?.drop_reason));
}

function settledByOf(review: TaskRow | null): ChainFacts['settledBy'] {
  if (!review) return null;
  const parsed = effectiveReviewVerdict(review);
  if (parsed.settledBy === 'general') return 'general';
  return 'reviewer';
}

function experienceOf(taskIds: readonly string[]): ExperienceAgg {
  if (taskIds.length === 0) return { runs: 0, failedRuns: 0 };
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT outcome FROM task_experience WHERE task_id IN (${placeholders})`,
  ).all(...taskIds) as { outcome: string }[];
  let failedRuns = 0;
  for (const row of rows) {
    if (row.outcome === 'failed') failedRuns += 1;
  }
  return { runs: rows.length, failedRuns };
}

function experienceCost(taskIds: readonly string[]): number | null {
  if (taskIds.length === 0) return null;
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT cost_usd FROM task_experience WHERE task_id IN (${placeholders})`,
  ).all(...taskIds) as { cost_usd: number | null }[];
  if (rows.length === 0) return null;
  let sum = 0;
  for (const row of rows) {
    if (typeof row.cost_usd !== 'number' || !Number.isFinite(row.cost_usd)) return null;
    sum += row.cost_usd;
  }
  return sum;
}

function missionTokens(taskIds: readonly string[]): MissionTokenAgg {
  if (taskIds.length === 0) {
    return { tokensIn: null, tokensOut: null, costUsd: null };
  }
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT tokens_in, tokens_out, total_cost_usd FROM missions WHERE task_id IN (${placeholders})`,
  ).all(...taskIds) as {
    tokens_in: number | null;
    tokens_out: number | null;
    total_cost_usd: number | null;
  }[];
  if (rows.length === 0) return { tokensIn: null, tokensOut: null, costUsd: null };
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;
  let inKnown = false;
  let outKnown = false;
  let costKnown = false;
  let costUnknown = false;
  for (const row of rows) {
    if (typeof row.tokens_in === 'number' && Number.isFinite(row.tokens_in)) {
      tokensIn += row.tokens_in;
      inKnown = true;
    }
    if (typeof row.tokens_out === 'number' && Number.isFinite(row.tokens_out)) {
      tokensOut += row.tokens_out;
      outKnown = true;
    }
    if (typeof row.total_cost_usd === 'number' && Number.isFinite(row.total_cost_usd)) {
      cost += row.total_cost_usd;
      costKnown = true;
    } else {
      costUnknown = true;
    }
  }
  return {
    tokensIn: inKnown ? tokensIn : null,
    tokensOut: outKnown ? tokensOut : null,
    costUsd: costKnown && !costUnknown ? cost : null,
  };
}

function spanTotals(taskIds: readonly string[]): SpanAgg {
  if (taskIds.length === 0) return { tools: 0, errors: 0, tokensIn: 0, tokensOut: 0, rows: 0 };
  const placeholders = taskIds.map(() => '?').join(',');
  const row = db.prepare(
    `SELECT COUNT(*) AS rows,
            COALESCE(SUM(tools), 0) AS tools,
            COALESCE(SUM(errors), 0) AS errors,
            COALESCE(SUM(tokens_in), 0) AS tokens_in,
            COALESCE(SUM(tokens_out), 0) AS tokens_out
       FROM mission_span_totals
      WHERE mission_id IN (SELECT id FROM missions WHERE task_id IN (${placeholders}))`,
  ).get(...taskIds) as {
    rows: number;
    tools: number;
    errors: number;
    tokens_in: number;
    tokens_out: number;
  };
  return {
    tools: row.tools,
    errors: row.errors,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    rows: row.rows,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (left === undefined || right === undefined) return null;
  return (left + right) / 2;
}

function baselineOf(taskType: string | null, excludeTaskIds: readonly string[]): ChainFacts['baseline'] {
  if (taskType == null) {
    return { medianDurationMs: null, medianCostUsd: null, samples: 0 };
  }
  // Last 30 of the same type, excluding this chain's tasks.
  const exclude = new Set(excludeTaskIds);
  const candidates = db.prepare(
    `SELECT task_id, duration_ms, cost_usd FROM task_experience
      WHERE task_type = ?
      ORDER BY ended_at DESC, id DESC
      LIMIT ?`,
  ).all(taskType, BASELINE_LIMIT + excludeTaskIds.length) as {
    task_id: string;
    duration_ms: number | null;
    cost_usd: number | null;
  }[];

  const kept: typeof candidates = [];
  for (const row of candidates) {
    if (exclude.has(row.task_id)) continue;
    kept.push(row);
    if (kept.length >= BASELINE_LIMIT) break;
  }

  const durations = kept
    .map((r) => r.duration_ms)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const costs = kept
    .map((r) => r.cost_usd)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  return {
    medianDurationMs: median(durations),
    medianCostUsd: median(costs),
    samples: kept.length,
  };
}

/** Blocks with a reason, plus votes that disagree. A vote kept as a rule is one correction, not two. */
function personCorrectionsOf(rootTaskId: string, taskIds: readonly string[]): number {
  if (taskIds.length === 0) return 0;
  const placeholders = taskIds.map(() => '?').join(',');
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM lesson_candidates
      WHERE event = 'correction' AND key NOT LIKE ? AND task_id IN (${placeholders})`,
  ).get(VOTE_CORRECTION_LIKE, ...taskIds) as { n: number };
  return row.n + voteCorrections(rootTaskId);
}

function rulesOf(taskIds: readonly string[]): { shown: number; missed: number } {
  if (taskIds.length === 0) return { shown: 0, missed: 0 };
  const placeholders = taskIds.map(() => '?').join(',');
  const shown = (db.prepare(
    `SELECT COUNT(*) AS n FROM lesson_rule_shown WHERE task_id IN (${placeholders})`,
  ).get(...taskIds) as { n: number }).n;
  // A miss: the task was shown the rule and still produced a pattern event.
  const missed = (db.prepare(
    `SELECT COUNT(*) AS n FROM lesson_rule_shown s
       INNER JOIN lesson_pattern_events e
         ON e.task_id = s.task_id AND e.pattern_id = s.pattern_id
      WHERE s.task_id IN (${placeholders})`,
  ).get(...taskIds) as { n: number }).n;
  return { shown, missed };
}

function endedAtOf(tasks: TaskRow[], experienceEnded: number | null): number | null {
  if (experienceEnded != null) return experienceEnded;
  let max: number | null = null;
  for (const t of tasks) {
    if (t.status !== 'DONE' && t.status !== 'BLOCKED') continue;
    if (max == null || t.updated_at > max) max = t.updated_at;
  }
  return max;
}

function experienceEndedAt(taskIds: readonly string[]): number | null {
  if (taskIds.length === 0) return null;
  const placeholders = taskIds.map(() => '?').join(',');
  const row = db.prepare(
    `SELECT MAX(ended_at) AS ended FROM task_experience WHERE task_id IN (${placeholders})`,
  ).get(...taskIds) as { ended: number | null };
  return row.ended;
}

function durationMsOf(tasks: TaskRow[], endMs: number | null, now: number): number | null {
  let firstStart: number | null = null;
  for (const t of tasks) {
    if (typeof t.started_at === 'number' && Number.isFinite(t.started_at)) {
      if (firstStart == null || t.started_at < firstStart) firstStart = t.started_at;
    }
  }
  if (firstStart == null) return null;
  const end = endMs ?? now;
  return Math.max(0, end - firstStart);
}

function builderBackendModel(root: TaskRow): { backend: string | null; model: string | null } {
  const missions = dbApi.listMissionsByTask(root.id);
  const last = missions.length > 0 ? missions[missions.length - 1] : null;
  return {
    backend: last?.backend_override ?? root.backend_override ?? null,
    model: last?.model_override ?? root.model_override ?? null,
  };
}

/**
 * Facts for the chain whose root is `rootTaskId`, or null when that task does
 * not exist. Never invents a figure: missing columns become null or 0.
 */
export function readChainFacts(rootTaskId: string, opts: ReadChainFactsOpts = {}): ChainFacts | null {
  const root = dbApi.getTask(rootTaskId);
  if (!root) return null;

  const tasks = chainTasks(rootTaskId);
  const taskIds = tasks.map((t) => t.id);
  const now = opts.now ?? Date.now();

  const reviews = reviewTasks(tasks);
  const review = reviews[0] ?? null;
  const first = reviewFigures(review);
  const final = reviewFigures(reviews.filter((r) => r.done_comment?.trim()).at(-1));

  const reviewRounds = tasks.reduce((max, t) => Math.max(max, t.iteration ?? 1), 1);
  const requeues = tasks.reduce((sum, t) => sum + (t.requeue_count ?? 0), 0);
  const quotaDeaths = tasks.reduce((sum, t) => sum + (t.blind_quota_deaths ?? 0), 0);

  const exp = experienceOf(taskIds);
  const expCost = experienceCost(taskIds);
  const missions = missionTokens(taskIds);
  const spans = spanTotals(taskIds);
  const rules = rulesOf(taskIds);
  const expEnded = experienceEndedAt(taskIds);
  const endedAt = endedAtOf(tasks, expEnded);
  const { backend, model } = builderBackendModel(root);

  // Prefer experience cost (per run); fall back to mission totals when the
  // ledger has no cost yet.
  const costUsd = expCost ?? missions.costUsd;

  // Tokens: mission columns first; span totals fill gaps when missions are empty.
  const tokensIn = missions.tokensIn ?? (spans.rows > 0 ? spans.tokensIn : null);
  const tokensOut = missions.tokensOut ?? (spans.rows > 0 ? spans.tokensOut : null);

  const ci = opts.ciOf ? opts.ciOf(rootTaskId) : null;

  return {
    rootTaskId: root.id,
    title: root.title || null,
    agent: root.agent_name || null,
    backend,
    model,
    project: root.project,
    taskType: root.type,
    reviewerAgent: review?.agent_name ?? null,
    outcome: outcomeOfChain(tasks),
    reviewRounds,
    firstReview: first.verdict,
    criteriaMet: first.met,
    criteriaTotal: first.total,
    settledBy: settledByOf(review),
    finalReview: final.verdict,
    finalCriteriaMet: final.met,
    finalCriteriaTotal: final.total,
    runs: exp.runs,
    failedRuns: exp.failedRuns,
    requeues,
    quotaDeaths,
    toolCalls: spans.rows > 0 ? spans.tools : null,
    toolErrors: spans.rows > 0 ? spans.errors : null,
    durationMs: durationMsOf(tasks, endedAt, now),
    costUsd,
    tokensIn,
    tokensOut,
    ci,
    personCorrections: personCorrectionsOf(root.id, taskIds),
    rulesShown: rules.shown,
    rulesMissed: rules.missed,
    baseline: baselineOf(root.type, taskIds),
    endedAt,
  };
}

/**
 * Roots of chains whose last task ended (done / failed / cancelled / blocked)
 * at or after `sinceMs`. Used by the evaluator's sweep.
 */
export function listFinishedChainRoots(sinceMs: number): string[] {
  // Terminal experience rows since the cutoff, mapped to their verification root.
  const rows = db.prepare(
    `SELECT te.task_id AS task_id, te.ended_at AS ended_at,
            t.verification_root_id AS verification_root_id
       FROM task_experience te
       INNER JOIN tasks t ON t.id = te.task_id
      WHERE te.ended_at >= ?
        AND te.outcome IN ('done', 'failed', 'cancelled', 'blocked')
      ORDER BY te.ended_at DESC`,
  ).all(sinceMs) as {
    task_id: string;
    ended_at: number;
    verification_root_id: string | null;
  }[];

  // Also catch terminal tasks that have no experience row yet (blocked waiting,
  // or a close that skipped the ledger).
  const taskRows = db.prepare(
    `SELECT id, verification_root_id, updated_at, status, interrupted_reason
       FROM tasks
      WHERE updated_at >= ?
        AND status IN ('DONE', 'BLOCKED')`,
  ).all(sinceMs) as {
    id: string;
    verification_root_id: string | null;
    updated_at: number;
    status: string;
    interrupted_reason: string | null;
  }[];

  const candidates = new Map<string, number>();
  const note = (rootId: string, at: number) => {
    const prev = candidates.get(rootId);
    if (prev == null || at > prev) candidates.set(rootId, at);
  };

  for (const row of rows) {
    note(row.verification_root_id ?? row.task_id, row.ended_at);
  }
  for (const row of taskRows) {
    note(row.verification_root_id ?? row.id, row.updated_at);
  }

  // Keep a root only when the chain's latest terminal end is >= sinceMs.
  const out: string[] = [];
  for (const [rootId, at] of candidates) {
    if (at < sinceMs) continue;
    if (!dbApi.getTask(rootId)) continue;
    out.push(rootId);
  }
  out.sort((a, b) => (candidates.get(b)! - candidates.get(a)!) || a.localeCompare(b));
  return out;
}
