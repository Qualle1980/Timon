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
import { dormantRules, ensureLessonPatternSchema, patternsAwaitingWording, type DormantReason } from './lesson-patterns.js';
import { ensureLessonSchema } from './lessons.js';
import { adviceText, adviceUsable, PLAYBOOK_MAX } from './playbook.js';
import { settingBool, settingInt } from './settings.js';

export type LessonRuleLine = {
  id: string;
  /** Already masked when the pattern was stored. */
  advice: string;
  count: number;
  lastSeen: number;
  helpful: number;
  harmful: number;
  /** Tasks that were shown the rule, and errors it did not prevent in one of them. */
  shown: number;
  misses: number;
  pinned: boolean;
  /** When the evaluator took this wording over by itself, and what tasks were shown before; null when it did not. */
  adopted: { at: number; before: string | null } | null;
};

/** Pinned rules come first, so that none of them (`PINNED_MAX`) falls out of the list. */
const RULES_LISTED = 15;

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

/** A quiet rule, shown to no task until the person keeps it, and why it went quiet. */
export type LessonDormantLine = {
  id: string;
  advice: string;
  misses: number;
  since: number;
  reason: DormantReason;
};

export type LessonSummary = {
  enabled: boolean;
  lessons: number;
  observed: number;
  verified: number;
  rules: number;
  /** Places taken in the rule book by rules that are shown, and how many it has. */
  bookUsed: number;
  bookMax: number;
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
    `SELECT COUNT(*) AS n, COALESCE(SUM(dormant_at IS NULL), 0) AS used FROM lesson_patterns WHERE state = 'rule'`,
  ).get() as { n: unknown; used: unknown };
  const recent = db.prepare(
    `SELECT id, advice, occurrences, last_at, helpful, harmful, unhelped, pinned_at, adopted_at, advice_before,
            (SELECT COUNT(*) FROM lesson_rule_shown s WHERE s.pattern_id = lesson_patterns.id) AS shown
       FROM lesson_patterns
      WHERE state = 'rule' AND dormant_at IS NULL
      ORDER BY (pinned_at IS NULL) ASC, MAX(last_at, COALESCE(adopted_at, 0)) DESC, id ASC
      LIMIT ?`,
  ).all(RULES_LISTED) as Record<string, unknown>[];
  return {
    enabled: settingBool('TIMON_LESSONS_ENABLED'),
    lessons: num(counts.lessons),
    observed: num(counts.observed),
    verified: num(counts.verified),
    rules: num(rules.n),
    bookUsed: num(rules.used),
    bookMax: PLAYBOOK_MAX,
    modelCallsToday: num(counts.model_calls),
    modelCallCap: settingInt('TIMON_LESSONS_DAILY_MODEL_CALLS'),
    failed: num(counts.failed),
    queued: num(counts.queued),
    recentRules: recent.flatMap((row) => {
      const advice = typeof row.advice === 'string' ? adviceText(row.advice) : '';
      if (!adviceUsable(advice)) return [];
      return [{
        id: String(row.id),
        advice,
        count: num(row.occurrences),
        lastSeen: num(row.last_at),
        helpful: num(row.helpful),
        harmful: num(row.harmful),
        shown: num(row.shown),
        misses: num(row.unhelped),
        pinned: row.pinned_at !== null,
        adopted: row.adopted_at === null ? null
          : { at: num(row.adopted_at), before: typeof row.advice_before === 'string' ? adviceText(row.advice_before) : null },
      }];
    }),
    awaitingWording: patternsAwaitingWording(5).flatMap((row) => {
      const proposed = adviceText(row.model_advice ?? '');
      const current = adviceText(row.advice);
      // A waiting wording that is no advice is dropped; a usable current line can still wait.
      if (!adviceUsable(proposed) && !adviceUsable(current)) return [];
      if (!adviceUsable(proposed)) return [];
      return [{
        id: row.id,
        current,
        proposed,
        count: num(row.occurrences),
        rule: row.state === 'rule',
      }];
    }),
    dormantRules: dormantRules(5).flatMap((row) => {
      const advice = adviceText(row.advice);
      if (!adviceUsable(advice)) return [];
      return [{
        id: row.id,
        advice,
        misses: num(row.unhelped),
        since: num(row.dormant_at),
        reason: row.dormant_reason ?? 'unhelped',
      }];
    }),
  };
}
