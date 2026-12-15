/**
 * Pure helpers of the Ranking tile: the shapes the daemon answers on
 * `GET /api/evaluations/ranking` and `/trend`, and their parsers. The types
 * mirror `orchestrator/src/evaluation-ranking.ts`; the app cannot import daemon
 * files, so a change there is repeated here.
 */
import type { EvaluationRole } from './evaluation-view';

export interface RankingGroup {
  agentName: string | null;
  model: string | null;
  evaluated: number;
  averageScore: number | null;
  /** Builders only. */
  withoutRework: { count: number; of: number } | null;
  averageDurationMs: number | null;
  averageCostUsd: number | null;
  tooLittleData: boolean;
}

export interface EvaluationRanking {
  enabled: boolean;
  trial: boolean;
  windowDays: number;
  minEvaluated: number;
  /** Best group first; the daemon decides the order. */
  roles: { role: EvaluationRole; groups: RankingGroup[] }[];
}

export interface TrendBucket {
  from: number;
  to: number;
  evaluated: number;
  averageScore: number | null;
}

export interface EvaluationTrend {
  bucketDays: number;
  /** Oldest bucket first. */
  roles: { role: EvaluationRole; buckets: TrendBucket[] }[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === 'number';
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isRole(value: unknown): value is EvaluationRole {
  return value === 'builder' || value === 'reviewer' || value === 'general';
}

function isGroup(value: unknown): value is RankingGroup {
  return isRecord(value)
    && isStringOrNull(value.agentName)
    && isStringOrNull(value.model)
    && typeof value.evaluated === 'number'
    && isNumberOrNull(value.averageScore)
    && (value.withoutRework === null || (isRecord(value.withoutRework)
      && typeof value.withoutRework.count === 'number' && typeof value.withoutRework.of === 'number'))
    && isNumberOrNull(value.averageDurationMs)
    && isNumberOrNull(value.averageCostUsd)
    && typeof value.tooLittleData === 'boolean';
}

function isBucket(value: unknown): value is TrendBucket {
  return isRecord(value)
    && typeof value.from === 'number'
    && typeof value.to === 'number'
    && typeof value.evaluated === 'number'
    && isNumberOrNull(value.averageScore);
}

/** The ranking, or null when the body is not one (an older or a broken daemon). */
export function parseEvaluationRanking(value: unknown): EvaluationRanking | null {
  if (!isRecord(value)) return null;
  const ok = typeof value.enabled === 'boolean'
    && typeof value.trial === 'boolean'
    && typeof value.windowDays === 'number'
    && typeof value.minEvaluated === 'number'
    && Array.isArray(value.roles)
    && value.roles.every((r) => isRecord(r) && isRole(r.role) && Array.isArray(r.groups) && r.groups.every(isGroup));
  return ok ? (value as unknown as EvaluationRanking) : null;
}

/** The trend, or null when the body is not one. */
export function parseEvaluationTrend(value: unknown): EvaluationTrend | null {
  if (!isRecord(value)) return null;
  const ok = typeof value.bucketDays === 'number'
    && Array.isArray(value.roles)
    && value.roles.every((r) => isRecord(r) && isRole(r.role) && Array.isArray(r.buckets) && r.buckets.every(isBucket));
  return ok ? (value as unknown as EvaluationTrend) : null;
}

/** The buckets from the first one that holds an evaluation: the weeks before it say nothing. */
export function shownBuckets(buckets: readonly TrendBucket[]): TrendBucket[] {
  const first = buckets.findIndex((bucket) => bucket.evaluated > 0);
  return first === -1 ? [] : buckets.slice(first);
}
