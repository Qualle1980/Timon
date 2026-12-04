/**
 * Read-only counts for the cockpit's Learning tile.
 *
 * No model call, and no write of a candidate or a pattern. The tables are
 * created when they are missing, so a home that never turned learning on
 * answers with zeros instead of an error.
 *
 * A `rule` event is the note of a pattern that already became a rule. It is
 * left out of the lesson totals, so that note is not counted a second time.
 * It still counts in the queue states and in the day's model calls: that sum
 * is the same one the queue uses for its daily cap (`lessons.ts`).
 */
import { backgroundCallDay } from './background-model-calls.js';
import { db } from './db.js';
import { dormantRules, ensureLessonPatternSchema, patternsAwaitingWording } from './lesson-patterns.js';
import { ensureLessonSchema } from './lessons.js';
import { settingBool, settingInt } from './settings.js';

export type LessonRuleLine = {
  /** Already masked when the pattern was stored. */
  advice: string;
  count: number;
  lastSeen: number;
};

/** A model's wording for a pattern, waiting for the person to take it over (`lesson-patterns.ts`). */
export type LessonWordingLine = {
  id: string;
  /** What tasks are shown today. */
  current: string;
  /** The model's wording, shown to no task yet. */
  proposed: string;
  count: number;
  rule: boolean;
};

/** A rule that did not prevent its error twice and is shown to no task until the person keeps it. */
export type LessonDormantLine = {
  id: string;
  advice: string;
  misses: number;
  since: number;
};

export type LessonSummary = {
  enabled: boolean;
  lessons: number;
  observed: number;
  verified: number;
  rules: number;
  modelCallsToday: number;
  modelCallCap: number;
  failed: number;
  queued: number;
  recentRules: LessonRuleLine[];
  awaitingWording: LessonWordingLine[];
  dormantRules: LessonDormantLine[];
};

function num(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** The counts a signed-in person reads. `now` picks the UTC day of the model-call cap. */
export function lessonSummary(now: number = Date.now()): LessonSummary {
  ensureLessonSchema();
  ensureLessonPatternSchema();
  const day = backgroundCallDay(now);
  const counts = db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN event != 'rule' THEN 1 ELSE 0 END), 0) AS lessons,
       COALESCE(SUM(CASE WHEN event != 'rule' AND tier = 'observed' THEN 1 ELSE 0 END), 0) AS observed,
       COALESCE(SUM(CASE WHEN event != 'rule' AND tier = 'verified' THEN 1 ELSE 0 END), 0) AS verified,
       COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
       COALESCE(SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END), 0) AS queued,
       COALESCE(SUM(CASE WHEN model_day = ? THEN model_calls ELSE 0 END), 0) AS model_calls
     FROM lesson_candidates`,
  ).get(day) as Record<string, unknown>;
  const rules = db.prepare(
    `SELECT COUNT(*) AS n FROM lesson_patterns WHERE state = 'rule'`,
  ).get() as { n: unknown };
  const recent = db.prepare(
    `SELECT advice, occurrences, last_at FROM lesson_patterns
      WHERE state = 'rule'
      ORDER BY last_at DESC, id ASC
      LIMIT 5`,
  ).all() as { advice: unknown; occurrences: unknown; last_at: unknown }[];
  return {
    enabled: settingBool('TIMON_LESSONS_ENABLED'),
    lessons: num(counts.lessons),
    observed: num(counts.observed),
    verified: num(counts.verified),
    rules: num(rules.n),
    modelCallsToday: num(counts.model_calls),
    modelCallCap: settingInt('TIMON_LESSONS_DAILY_MODEL_CALLS'),
    failed: num(counts.failed),
    queued: num(counts.queued),
    recentRules: recent.map((row) => ({
      advice: typeof row.advice === 'string' ? row.advice : '',
      count: num(row.occurrences),
      lastSeen: num(row.last_at),
    })),
    awaitingWording: patternsAwaitingWording(5).map((row) => ({
      id: row.id,
      current: row.advice,
      proposed: row.model_advice ?? '',
      count: num(row.occurrences),
      rule: row.state === 'rule',
    })),
    dormantRules: dormantRules(5).map((row) => ({
      id: row.id,
      advice: row.advice,
      misses: num(row.unhelped),
      since: num(row.dormant_at),
    })),
  };
}
