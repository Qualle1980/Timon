/**
 * Shapes shared by the evaluator (plan: Timon-Build/reviews/PLAN-bewertungsinstanz-2026-12-14.md).
 *
 * The evaluator scores every finished or failed job (a code -> review -> merge
 * chain, keyed by its root task) from figures the daemon itself recorded, never
 * from what an agent wrote about its own work. These types are the contract
 * between the facts reader (`evaluation-facts.ts`), the pure rubric
 * (`evaluation-rubric.ts`), the store (`evaluation.ts`) and the routes.
 */

import type { PlanFacts } from './evaluation-plan-rubric.js';
import type { RunDimensionKey, RunFacts } from './evaluation-run-rubric.js';

/** Version of the scoring rules. A change of weights is a new version; old rows keep theirs. */
export const RUBRIC_VERSION = 4;

/** How a chain ended. `waiting` and `cancelled` are not the agent's failure. */
export type ChainOutcome = 'merged' | 'done' | 'failed' | 'waiting' | 'cancelled';

/** The first review's verdict, as `parseReviewVerdict` reads it; `none` when there was no review. */
export type FirstReview = 'pass' | 'changes_requested' | 'cannot_review' | 'unknown' | 'none';

/** One CI reading of a pull request head. */
export type CiResult = 'success' | 'failure' | 'pending';

/**
 * Everything measured about one chain. Numbers, ids and fixed words only: no
 * free text from a model or a person (the title is the task's own title).
 */
export interface ChainFacts {
  rootTaskId: string;
  title: string | null;
  /** The builder: agent of the chain's code task. */
  agent: string | null;
  backend: string | null;
  model: string | null;
  project: string | null;
  taskType: string | null;
  /** The agent of the first review task, when there was one. */
  reviewerAgent: string | null;
  outcome: ChainOutcome;
  /** Highest `tasks.iteration` in the chain; 1 = no repair round. */
  reviewRounds: number;
  firstReview: FirstReview;
  criteriaMet: number | null;
  criteriaTotal: number | null;
  /** `general` when the General overrode the reviewer (`settleReviewAsGeneral`). */
  settledBy: 'reviewer' | 'general' | null;
  /** The last review that answered: what its reviewer said of the work as it was delivered. */
  finalReview: FirstReview;
  finalCriteriaMet: number | null;
  finalCriteriaTotal: number | null;
  /**
   * Rows of `task_experience` for the chain's tasks, and how many of them failed. A run a person
   * stopped, or one that waited for a decision, is no failed run.
   */
  runs: number;
  failedRuns: number;
  requeues: number;
  /** Quota deaths are shown but never counted as the agent's error. */
  quotaDeaths: number;
  toolCalls: number | null;
  toolErrors: number | null;
  /** First started task to the chain's end: always the whole run. */
  durationMs: number | null;
  costUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  /** Null when the chain has no pull request with checks. */
  ci: { first: CiResult | null; last: CiResult | null; redRounds: number } | null;
  /** Person corrections: `correction` lessons on the chain's tasks + votes that disagree (`evaluation-feedback.ts`). */
  personCorrections: number;
  rulesShown: number;
  rulesMissed: number;
  /** Medians of the last 30 experience rows of the same task type. */
  baseline: { medianDurationMs: number | null; medianCostUsd: number | null; samples: number };
  /** When the chain ended (ms), the evaluator's clock for "last 7 days". */
  endedAt: number | null;
}

/** A model's opinion on a job (`evaluation-judge.ts`). The criteria are null when the job listed none. */
export interface Judgement {
  outcome: 'success' | 'failure';
  criteriaMet: number | null;
  criteriaTotal: number | null;
}

/** Builder and reviewer of a job; the General of a work plan. */
export type EvaluationRole = 'builder' | 'reviewer' | 'general';

/** What is evaluated: a job (its chain's root task), a work plan, or a General helper run. */
export type SubjectKind = 'chain' | 'plan' | 'run';

/** The General's plan dimensions (`evaluation-plan-rubric.ts`). */
export type PlanDimensionKey = 'steps' | 'orders' | 'planCorrections' | 'planSpeed' | 'context';

/** Builder dimensions, the reviewer's two, then the General's plan and run ones. */
export type DimensionKey =
  | 'outcome'
  | 'review'
  | 'rework'
  | 'ci'
  | 'corrections'
  | 'speed'
  | 'cost'
  | 'judgement'
  | 'verdictReadable'
  | 'verdictHeld'
  | PlanDimensionKey
  | RunDimensionKey;

/**
 * One scored dimension. `score` null = not scorable (left out, the other
 * weights scale up). `detail` holds the figures the screen shows next to the
 * rule, e.g. `{ rounds: 3 }` or `{ ratio: 2.1, durationMs, medianMs }`.
 */
export interface Dimension {
  key: DimensionKey;
  weight: number;
  score: number | null;
  /** Points lost against 100, weighted; 0 when nothing was lost or not scorable. */
  lost: number;
  detail: Record<string, number | string>;
}

export interface RoleScore {
  role: EvaluationRole;
  /** 0-100, null when no dimension was scorable. */
  score: number | null;
  dimensions: Dimension[];
  /** The dimension that lost the most points, null when none lost any. */
  biggestDeduction: DimensionKey | null;
}

/** Display word: from 80 good, 60-79 medium, below weak. */
export type ScoreWord = 'good' | 'medium' | 'weak';

export function scoreWord(score: number | null): ScoreWord | null {
  if (score === null) return null;
  if (score >= 80) return 'good';
  if (score >= 60) return 'medium';
  return 'weak';
}

/* ---- HTTP shapes (GET /api/evaluations/...) ---- */

export interface EvaluationListItem {
  subjectKind: SubjectKind;
  subjectId: string;
  revision: number;
  role: EvaluationRole;
  title: string | null;
  agentName: string | null;
  project: string | null;
  score: number | null;
  word: ScoreWord | null;
  biggestDeduction: DimensionKey | null;
  /** `detail` of the biggest deduction, for its sentence. */
  deductionDetail: Record<string, number | string> | null;
  createdAt: number;
}

export interface EvaluationSummary {
  /** TIMON_EVALUATION_ENABLED. */
  enabled: boolean;
  /** First 14 days after the first evaluation: every figure is marked "trial". */
  trial: boolean;
  windowDays: number;
  /** Builder scores in the window. */
  averageScore: number | null;
  evaluated: number;
  withoutRework: { count: number; of: number };
  ciFirstGreen: { count: number; of: number };
  personCorrections: number;
  /** Share of the person's "agree" votes; null until there is a vote. */
  agreementRate: number | null;
  recent: EvaluationListItem[];
  /** The General's work plans that ended in the window. */
  plans: { averageScore: number | null; evaluated: number; recent: EvaluationListItem[] };
  /** The General's helper runs that ended in the window. */
  runs: { averageScore: number | null; evaluated: number; recent: EvaluationListItem[] };
  /** Jobs and runs a model was asked about today (UTC). `allowed`: the setting lets it be asked at all. */
  judgements: {
    today: number; cap: number; allowed: boolean;
    /** A pass is asking the model now. */
    running: boolean;
    /** Jobs and runs still to ask, as the next pass would pick them; 0 while the setting allows none. */
    open: number;
    /** The configured model as the catalogue names it; null when it names none. */
    model: string | null;
  };
  /** The digest chain verifies. */
  chainIntact: boolean;
}

export interface EvaluationDetail {
  item: EvaluationListItem;
  dimensions: Dimension[];
  facts: ChainFacts | PlanFacts | RunFacts;
  /** A model's opinion is part of this score. */
  judged: boolean;
  /** The model's reason, masked; null without an opinion. */
  judgeReason: string | null;
  /** The reader's own vote on this job; null until they gave one. Absent on a plan or a run. */
  feedback?: EvaluationFeedback | null;
}

export type FeedbackVote = 'agree' | 'disagree';

/** Why a person disagrees with a score. `score_too_low` is the evaluator's mistake, the others the job's. */
export const FEEDBACK_REASONS = [
  'wrong_result', 'too_slow', 'too_expensive', 'asked_too_much', 'ignored_instruction', 'score_too_low', 'other',
] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

export const FEEDBACK_NOTE_MAX = 280;

export interface EvaluationFeedback {
  vote: FeedbackVote;
  reasonCode: FeedbackReason | null;
  /** One line in the person's words, masked; null without one. */
  note: string | null;
  /** The note became a rule ("Remember as a rule"). */
  remembered: boolean;
  at: number;
}
