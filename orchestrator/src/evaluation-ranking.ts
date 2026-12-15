/**
 * Ranking and trend of the evaluations (plan: Timon-Build/reviews/PLAN-bewertungsinstanz-2026-12-14.md, §4.9).
 *
 * Who scores how well, per role, agent and model, and how the scores moved week
 * by week. Pure reading of the rows `evaluation.ts` holds: it writes nothing,
 * and a figure nobody measured is null.
 */
import {
  averageOf,
  currentRows,
  evaluationEnabled,
  evaluationTrial,
  hadRework,
  isBuilder,
  type Current,
} from './evaluation.js';
import type { PlanFacts } from './evaluation-plan-rubric.js';
import type { EvaluationRole } from './evaluation-types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const BUCKET_DAYS = 7;
/** Longer than the Evaluation tile's week: a model needs five jobs to be ranked. */
export const RANKING_WINDOW_DAYS = 30;
export const TREND_WEEKS = 8;
/** Below this many scored subjects a group is listed, not ranked. */
export const MIN_RANKED = 5;

const ROLES: readonly EvaluationRole[] = ['builder', 'reviewer', 'general'];

export interface RankingGroup {
  agentName: string | null;
  /** Null when the evaluation recorded none (reviewer, General). */
  model: string | null;
  evaluated: number;
  averageScore: number | null;
  /** Builders only: jobs without a repair round or a failed run. */
  withoutRework: { count: number; of: number } | null;
  /** Whole run. Null for a reviewer: the job's time is not the review's. */
  averageDurationMs: number | null;
  averageCostUsd: number | null;
  /** Fewer than `minEvaluated` scored subjects: listed after every ranked group. */
  tooLittleData: boolean;
}

export interface EvaluationRanking {
  enabled: boolean;
  trial: boolean;
  windowDays: number;
  minEvaluated: number;
  /** Always the three roles, best group first in each. */
  roles: { role: EvaluationRole; groups: RankingGroup[] }[];
}

export interface TrendBucket {
  /** Start (included) and end of the bucket, ms. */
  from: number;
  to: number;
  evaluated: number;
  averageScore: number | null;
}

export interface EvaluationTrend {
  bucketDays: number;
  /** Always the three roles, oldest bucket first; the last one ends now. */
  roles: { role: EvaluationRole; buckets: TrendBucket[] }[];
}

function mean(values: readonly (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0) / known.length;
}

function isPlan(c: Current): c is Current<PlanFacts> {
  return c.row.subject_kind === 'plan';
}

function durationOf(c: Current): number | null {
  if (isPlan(c)) return c.facts.msTotal;
  return isBuilder(c) ? c.facts.durationMs : null;
}

function costOf(c: Current): number | null {
  if (isPlan(c)) return c.facts.generalCostUsd;
  return isBuilder(c) ? c.facts.costUsd : null;
}

function groupOf(rows: readonly Current[]): RankingGroup {
  const { agent_name: agentName, model } = rows[0]!.row;
  const builders = rows.filter(isBuilder);
  const duration = mean(rows.map(durationOf));
  return {
    agentName,
    model,
    evaluated: rows.length,
    averageScore: averageOf(rows),
    withoutRework: builders.length === 0
      ? null
      : { count: builders.filter((c) => !hadRework(c.facts)).length, of: builders.length },
    averageDurationMs: duration === null ? null : Math.round(duration),
    averageCostUsd: mean(rows.map(costOf)),
    tooLittleData: rows.filter((c) => c.row.score !== null).length < MIN_RANKED,
  };
}

/** Enough data first, then the better average, then the larger sample. */
function byRank(a: RankingGroup, b: RankingGroup): number {
  if (a.tooLittleData !== b.tooLittleData) return a.tooLittleData ? 1 : -1;
  return (b.averageScore ?? -1) - (a.averageScore ?? -1) || b.evaluated - a.evaluated;
}

/** Agents and models compared over the last days, for one person. */
export function evaluationRanking(viewerId: string, days = RANKING_WINDOW_DAYS, now: number = Date.now()): EvaluationRanking {
  const since = now - days * DAY_MS;
  const ended = currentRows(viewerId).filter((c) => c.endedAt >= since);
  return {
    enabled: evaluationEnabled(),
    trial: evaluationTrial(now),
    windowDays: days,
    minEvaluated: MIN_RANKED,
    roles: ROLES.map((role) => {
      const groups = new Map<string, Current[]>();
      for (const c of ended) {
        if (c.row.role !== role) continue;
        const key = JSON.stringify([c.row.agent_name, c.row.model]);
        const group = groups.get(key);
        if (group) group.push(c);
        else groups.set(key, [c]);
      }
      return { role, groups: [...groups.values()].map(groupOf).sort(byRank) };
    }),
  };
}

/** Average and count per seven days counted back from now, for one person. */
export function evaluationTrend(viewerId: string, weeks = TREND_WEEKS, now: number = Date.now()): EvaluationTrend {
  const size = BUCKET_DAYS * DAY_MS;
  const rows = currentRows(viewerId);
  return {
    bucketDays: BUCKET_DAYS,
    roles: ROLES.map((role) => {
      const own = rows.filter((c) => c.row.role === role);
      return {
        role,
        buckets: Array.from({ length: weeks }, (_, index): TrendBucket => {
          const to = now - (weeks - 1 - index) * size;
          const from = to - size;
          // The last bucket also keeps a subject that ended this very millisecond.
          const inside = own.filter((c) => c.endedAt >= from && (c.endedAt < to || to === now));
          return { from, to, evaluated: inside.length, averageScore: averageOf(inside) };
        }),
      };
    }),
  };
}
