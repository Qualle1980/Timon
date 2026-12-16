/**
 * Pure helpers of the Evaluation tile: the shapes the daemon answers on
 * `GET /api/evaluations/...`, their parsers, and the sentences the tile shows
 * (score word, biggest deduction, the figures of each dimension). No DOM, so
 * tests cover them without rendering.
 *
 * The types mirror `orchestrator/src/evaluation-types.ts`; the app cannot
 * import daemon files, so a change there is repeated here.
 */
import { t } from '@/lib/i18n';

export type ChainOutcome = 'merged' | 'done' | 'failed' | 'waiting' | 'cancelled';
export type FirstReview = 'pass' | 'changes_requested' | 'cannot_review' | 'unknown' | 'none';
export type CiResult = 'success' | 'failure' | 'pending';
export type EvaluationRole = 'builder' | 'reviewer' | 'general';
/** A job, a work plan of the General, or a General helper run. */
export type SubjectKind = 'chain' | 'plan' | 'run';
export type ScoreWord = 'good' | 'medium' | 'weak';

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
  | 'steps'
  | 'orders'
  | 'planCorrections'
  | 'planSpeed'
  | 'context'
  | 'helpers'
  | 'concurrency'
  | 'runSpeed'
  | 'toolErrors';

export const DIMENSION_KEYS: readonly DimensionKey[] = [
  'outcome', 'review', 'rework', 'ci', 'corrections', 'speed', 'cost', 'judgement', 'verdictReadable', 'verdictHeld',
  'steps', 'orders', 'planCorrections', 'planSpeed', 'context',
  'helpers', 'concurrency', 'runSpeed', 'toolErrors',
];

export type DimensionDetail = Record<string, number | string>;

export interface Dimension {
  key: DimensionKey;
  weight: number;
  /** Null: not scorable, left out of the total. */
  score: number | null;
  lost: number;
  detail: DimensionDetail;
}

export interface ChainFacts {
  rootTaskId: string;
  title: string | null;
  agent: string | null;
  backend: string | null;
  model: string | null;
  project: string | null;
  taskType: string | null;
  reviewerAgent: string | null;
  outcome: ChainOutcome;
  reviewRounds: number;
  firstReview: FirstReview;
  criteriaMet: number | null;
  criteriaTotal: number | null;
  settledBy: 'reviewer' | 'general' | null;
  runs: number;
  failedRuns: number;
  requeues: number;
  quotaDeaths: number;
  toolCalls: number | null;
  toolErrors: number | null;
  durationMs: number | null;
  costUsd: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  ci: { first: CiResult | null; last: CiResult | null; redRounds: number } | null;
  personCorrections: number;
  rulesShown: number;
  rulesMissed: number;
  baseline: { medianDurationMs: number | null; medianCostUsd: number | null; samples: number };
  endedAt: number | null;
}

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
  deductionDetail: DimensionDetail | null;
  createdAt: number;
}

export interface PlanEvaluations {
  averageScore: number | null;
  evaluated: number;
  recent: EvaluationListItem[];
}

export interface EvaluationSummary {
  enabled: boolean;
  trial: boolean;
  windowDays: number;
  averageScore: number | null;
  evaluated: number;
  withoutRework: { count: number; of: number };
  ciFirstGreen: { count: number; of: number };
  personCorrections: number;
  /** Share of "agree" votes, 0 to 1; null until there is a vote. */
  agreementRate: number | null;
  recent: EvaluationListItem[];
  /** The General's work plans; absent from a daemon that does not score them. */
  plans?: PlanEvaluations;
  /** The General's helper runs; absent from a daemon that does not score them. */
  runs?: PlanEvaluations;
  /** Jobs a model was asked about today; absent from a daemon that asks none. */
  judgements?: {
    today: number; cap: number; allowed: boolean;
    /** A pass is asking the model now; absent from an older daemon. */
    running?: boolean;
    /** Jobs still to ask; absent from an older daemon. */
    open?: number;
    /** The configured model's display name; absent or null when it has none. */
    model?: string | null;
  };
  chainIntact: boolean;
}

export interface EvaluationDetail {
  item: EvaluationListItem;
  dimensions: Dimension[];
  /** Kept loose: the tile reads only a few figures from it, each checked. */
  facts: Partial<ChainFacts>;
  judged: boolean;
  /** The model's own reason; absent from a daemon that asks none. */
  judgeReason?: string | null;
  /** The person's own vote; absent from a daemon older than votes, which takes none. */
  feedback?: EvaluationFeedback | null;
}

export const FEEDBACK_REASONS = [
  'wrong_result', 'too_slow', 'too_expensive', 'asked_too_much', 'ignored_instruction', 'score_too_low', 'other',
] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];
export const FEEDBACK_NOTE_MAX = 280;

export interface EvaluationFeedback {
  vote: 'agree' | 'disagree';
  reasonCode: FeedbackReason | null;
  note: string | null;
  remembered: boolean;
  at: number;
}

/** What the vote route takes. */
export type VoteBody =
  | { vote: 'agree' }
  | { vote: 'disagree'; reasonCode: FeedbackReason; note?: string; remember?: true };

/** The body of a disagreement; an empty note is left out, and without one there is nothing to remember. */
export function disagreeBody(reasonCode: FeedbackReason, note: string, remember: boolean): VoteBody {
  const words = note.trim();
  return {
    vote: 'disagree',
    reasonCode,
    ...(words ? { note: words } : {}),
    ...(words && remember ? { remember: true as const } : {}),
  };
}

/** How many evaluations the tile lists. */
export const RECENT_SHOWN = 5;

/* ---- parsers ---- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || typeof value === 'number';
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isDimensionKey(value: unknown): value is DimensionKey {
  return typeof value === 'string' && (DIMENSION_KEYS as readonly string[]).includes(value);
}

function isScoreWord(value: unknown): value is ScoreWord {
  return value === 'good' || value === 'medium' || value === 'weak';
}

function isDetail(value: unknown): value is DimensionDetail {
  return isRecord(value)
    && Object.values(value).every((entry) => typeof entry === 'number' || typeof entry === 'string');
}

function isCount(value: unknown): value is { count: number; of: number } {
  return isRecord(value) && typeof value.count === 'number' && typeof value.of === 'number';
}

export function isEvaluationListItem(value: unknown): value is EvaluationListItem {
  if (!isRecord(value)) return false;
  return (value.subjectKind === 'chain' || value.subjectKind === 'plan' || value.subjectKind === 'run')
    && typeof value.subjectId === 'string'
    && typeof value.revision === 'number'
    && (value.role === 'builder' || value.role === 'reviewer' || value.role === 'general')
    && isStringOrNull(value.title)
    && isStringOrNull(value.agentName)
    && isStringOrNull(value.project)
    && isNumberOrNull(value.score)
    && (value.word === null || isScoreWord(value.word))
    && (value.biggestDeduction === null || isDimensionKey(value.biggestDeduction))
    && (value.deductionDetail === null || isDetail(value.deductionDetail))
    && typeof value.createdAt === 'number';
}

function isFeedback(value: unknown): value is EvaluationFeedback {
  return isRecord(value)
    && (value.vote === 'agree' || value.vote === 'disagree')
    && (value.reasonCode === null || (FEEDBACK_REASONS as readonly unknown[]).includes(value.reasonCode))
    && isStringOrNull(value.note)
    && typeof value.remembered === 'boolean'
    && typeof value.at === 'number';
}

function isDimension(value: unknown): value is Dimension {
  return isRecord(value)
    && isDimensionKey(value.key)
    && typeof value.weight === 'number'
    && isNumberOrNull(value.score)
    && typeof value.lost === 'number'
    && isDetail(value.detail);
}

function isJudgements(value: unknown): value is NonNullable<EvaluationSummary['judgements']> {
  return isRecord(value)
    && typeof value.today === 'number'
    && typeof value.cap === 'number'
    && typeof value.allowed === 'boolean'
    && (value.running === undefined || typeof value.running === 'boolean')
    && (value.open === undefined || (typeof value.open === 'number' && Number.isFinite(value.open) && value.open >= 0))
    && (value.model === undefined || value.model === null || typeof value.model === 'string');
}

function isPlanEvaluations(value: unknown): value is PlanEvaluations {
  return isRecord(value)
    && isNumberOrNull(value.averageScore)
    && typeof value.evaluated === 'number'
    && Array.isArray(value.recent)
    && value.recent.every(isEvaluationListItem);
}

/** The summary, or null when the body is not one (an older or a broken daemon). */
export function parseEvaluationSummary(value: unknown): EvaluationSummary | null {
  if (!isRecord(value)) return null;
  const ok = typeof value.enabled === 'boolean'
    && typeof value.trial === 'boolean'
    && typeof value.windowDays === 'number'
    && isNumberOrNull(value.averageScore)
    && typeof value.evaluated === 'number'
    && isCount(value.withoutRework)
    && isCount(value.ciFirstGreen)
    && typeof value.personCorrections === 'number'
    && isNumberOrNull(value.agreementRate)
    && Array.isArray(value.recent)
    && value.recent.every(isEvaluationListItem)
    && (value.plans === undefined || isPlanEvaluations(value.plans))
    && (value.runs === undefined || isPlanEvaluations(value.runs))
    && (value.judgements === undefined || isJudgements(value.judgements))
    && typeof value.chainIntact === 'boolean';
  return ok ? (value as unknown as EvaluationSummary) : null;
}

/** One chain's evaluation, or null when the body is not one. */
export function parseEvaluationDetail(value: unknown): EvaluationDetail | null {
  if (!isRecord(value)) return null;
  const ok = isEvaluationListItem(value.item)
    && Array.isArray(value.dimensions)
    && value.dimensions.every(isDimension)
    && isRecord(value.facts)
    && typeof value.judged === 'boolean'
    && (value.judgeReason === undefined || isStringOrNull(value.judgeReason))
    && (value.feedback === undefined || value.feedback === null || isFeedback(value.feedback));
  return ok ? (value as unknown as EvaluationDetail) : null;
}

/* ---- sentences ---- */

const K = 'cockpit.evaluation';

/** The word of a score, as the daemon's `scoreWord` reads it: from 80 good, 60-79 medium, below weak. */
export function scoreWordOf(score: number | null): ScoreWord | null {
  if (score === null) return null;
  if (score >= 80) return 'good';
  if (score >= 60) return 'medium';
  return 'weak';
}

/** The person's vote as one sentence. */
export function feedbackSentence(feedback: EvaluationFeedback): string {
  if (feedback.vote === 'agree') return t(`${K}.feedback.votedAgree`);
  const reason = feedback.reasonCode ? t(`${K}.feedback.reason.${feedback.reasonCode}`) : '';
  return t(feedback.remembered ? `${K}.feedback.votedDisagreeRule` : `${K}.feedback.votedDisagree`, { reason });
}

/** The word in the current language; the item's own word first, else the score's. */
export function scoreWordText(word: ScoreWord | null, score: number | null): string | null {
  const resolved = word ?? scoreWordOf(score);
  return resolved ? t(`${K}.word.${resolved}`) : null;
}

export function dimensionLabel(key: DimensionKey): string {
  return t(`${K}.dimension.${key}`);
}

/** Whole minutes from 1 minute, seconds below, hours and minutes from 2 hours. */
export function durationText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return t(`${K}.seconds`, { n: seconds });
  const minutes = Math.round(seconds / 60);
  if (minutes < 120) return t(`${K}.minutes`, { n: minutes });
  return t(`${K}.hoursMinutes`, { h: Math.floor(minutes / 60), m: minutes % 60 });
}

export function costText(usd: number): string {
  return t(`${K}.cost`, { amount: usd.toFixed(2) });
}

/** Agreement share (0 to 1) as a whole percent, clamped. */
export function agreementPercent(rate: number): number {
  return Math.round(Math.min(1, Math.max(0, rate)) * 100);
}

function num(detail: DimensionDetail, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = detail[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function str(detail: DimensionDetail, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = detail[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

const OUTCOMES: readonly string[] = ['merged', 'done', 'failed', 'waiting', 'cancelled'];
const CI_RESULTS: readonly string[] = ['success', 'failure', 'pending'];
const REVIEWS: readonly string[] = ['pass', 'changes_requested', 'cannot_review', 'unknown', 'none'];

function outcomeText(value: string | null): string | null {
  return value && OUTCOMES.includes(value) ? t(`${K}.outcome.${value}`) : null;
}

function ciText(value: string | null): string | null {
  return value && CI_RESULTS.includes(value) ? t(`${K}.ci.${value}`) : null;
}

/**
 * The figures of one dimension, read from its `detail` and, in the detail
 * view, completed from the chain's facts when the detail lacks one. A figure
 * neither carries is left out: nothing is made up.
 */
function dimensionFigures(key: DimensionKey, detail: DimensionDetail, facts: Partial<ChainFacts>): DimensionDetail {
  const merged: DimensionDetail = {};
  const put = (name: string, value: number | string | null | undefined) => {
    if (value !== null && value !== undefined) merged[name] = value;
  };
  switch (key) {
    case 'outcome':
      put('outcome', str(detail, 'outcome') ?? facts.outcome);
      break;
    case 'rework':
      put('rounds', num(detail, 'rounds', 'reviewRounds') ?? facts.reviewRounds);
      put('failedRuns', num(detail, 'failedRuns') ?? facts.failedRuns);
      put('quotaDeaths', num(detail, 'quotaDeaths') ?? facts.quotaDeaths);
      break;
    case 'ci':
      put('first', str(detail, 'first') ?? facts.ci?.first);
      put('last', str(detail, 'last') ?? facts.ci?.last);
      put('redRounds', num(detail, 'redRounds') ?? facts.ci?.redRounds);
      break;
    case 'corrections':
      put('corrections', num(detail, 'corrections', 'personCorrections') ?? facts.personCorrections);
      break;
    case 'speed':
      put('durationMs', num(detail, 'durationMs') ?? facts.durationMs);
      put('medianMs', num(detail, 'medianMs', 'medianDurationMs') ?? facts.baseline?.medianDurationMs);
      put('samples', num(detail, 'samples') ?? facts.baseline?.samples);
      break;
    case 'cost':
      put('costUsd', num(detail, 'costUsd') ?? facts.costUsd);
      put('medianUsd', num(detail, 'medianUsd', 'medianCostUsd') ?? facts.baseline?.medianCostUsd);
      put('samples', num(detail, 'samples') ?? facts.baseline?.samples);
      break;
    case 'verdictReadable':
    case 'verdictHeld':
      put('verdict', str(detail, 'verdict', 'firstReview') ?? facts.firstReview);
      break;
    // These details carry all their figures.
    case 'review':
    case 'judgement':
    case 'steps':
    case 'orders':
    case 'planCorrections':
    case 'planSpeed':
    case 'context':
    case 'helpers':
    case 'concurrency':
    case 'runSpeed':
    case 'toolErrors':
      return detail;
  }
  return merged;
}

/** The measured lines of one dimension, e.g. "Review rounds: 3" or "Whole run: 41 min, usually 18 min". */
export function dimensionLines(dimension: Dimension, facts: Partial<ChainFacts> = {}): string[] {
  const f = dimensionFigures(dimension.key, dimension.detail, facts);
  const lines: string[] = [];
  switch (dimension.key) {
    case 'outcome': {
      const text = outcomeText(str(f, 'outcome'));
      if (text) lines.push(t(`${K}.line.outcome`, { outcome: text }));
      break;
    }
    case 'review': {
      const verdict = str(f, 'verdict');
      if (verdict && REVIEWS.includes(verdict)) lines.push(t(`${K}.line.lastVerdict`, { verdict: t(`${K}.review.${verdict}`) }));
      const met = num(f, 'criteriaMet');
      const total = num(f, 'criteriaTotal');
      if (met !== null && total !== null) lines.push(t(`${K}.line.criteria`, { met, total }));
      break;
    }
    case 'rework': {
      const rounds = num(f, 'rounds');
      if (rounds !== null) lines.push(t(`${K}.line.rounds`, { n: rounds }));
      const failedRuns = num(f, 'failedRuns');
      if (failedRuns !== null && failedRuns > 0) lines.push(t(`${K}.line.failedRuns`, { n: failedRuns }));
      const quota = num(f, 'quotaDeaths');
      if (quota !== null && quota > 0) lines.push(t(`${K}.line.quotaDeaths`, { n: quota }));
      break;
    }
    case 'ci': {
      const first = ciText(str(f, 'first'));
      const last = ciText(str(f, 'last'));
      if (first && last) lines.push(t(`${K}.line.ci`, { first, last }));
      else if (last) lines.push(t(`${K}.line.ciLast`, { last }));
      const red = num(f, 'redRounds');
      if (red !== null && red > 0) lines.push(t(`${K}.line.redRounds`, { n: red }));
      break;
    }
    case 'corrections': {
      const n = num(f, 'corrections');
      if (n !== null) lines.push(t(`${K}.line.corrections`, { n }));
      break;
    }
    case 'speed': {
      const duration = num(f, 'durationMs');
      const median = num(f, 'medianMs');
      if (duration !== null && median !== null) {
        lines.push(t(`${K}.line.durationUsual`, { duration: durationText(duration), usual: durationText(median) }));
      } else if (duration !== null) {
        lines.push(t(`${K}.line.duration`, { duration: durationText(duration) }));
      }
      const samples = num(f, 'samples');
      if (samples !== null) lines.push(t(`${K}.line.samples`, { n: samples }));
      break;
    }
    case 'cost': {
      const cost = num(f, 'costUsd');
      const median = num(f, 'medianUsd');
      if (cost !== null && median !== null) {
        lines.push(t(`${K}.line.costUsual`, { cost: costText(cost), usual: costText(median) }));
      } else if (cost !== null) {
        lines.push(t(`${K}.line.cost`, { cost: costText(cost) }));
      }
      break;
    }
    case 'judgement': {
      const judgement = str(f, 'judgement');
      if (judgement === 'success' || judgement === 'failure') lines.push(t(`${K}.judgement.${judgement}`));
      const met = num(f, 'criteriaMet');
      const total = num(f, 'criteriaTotal');
      if (met !== null && total !== null) lines.push(t(`${K}.line.criteria`, { met, total }));
      break;
    }
    case 'verdictReadable':
    case 'verdictHeld': {
      const verdict = str(f, 'verdict');
      if (verdict && REVIEWS.includes(verdict)) lines.push(t(`${K}.line.verdict`, { verdict: t(`${K}.review.${verdict}`) }));
      break;
    }
    case 'steps': {
      const total = num(f, 'stepsTotal');
      const done = num(f, 'stepsDone');
      if (total !== null && done !== null) lines.push(t(`${K}.line.steps`, { done, total }));
      const stuck = num(f, 'stepsStuck');
      if (stuck !== null && stuck > 0) lines.push(t(`${K}.line.stepsStuck`, { n: stuck }));
      const dropped = num(f, 'stepsDropped');
      if (dropped !== null && dropped > 0) lines.push(t(`${K}.line.stepsDropped`, { n: dropped }));
      break;
    }
    case 'orders': {
      const chains = num(f, 'chains');
      if (chains !== null) lines.push(t(`${K}.line.orders`, { n: chains }));
      break;
    }
    case 'planCorrections': {
      const changes = num(f, 'planChanges');
      if (changes !== null) lines.push(t(`${K}.line.planChanges`, { n: changes }));
      const sentBack = num(f, 'sentBack');
      if (sentBack !== null) lines.push(t(`${K}.line.sentBack`, { n: sentBack }));
      break;
    }
    case 'planSpeed': {
      const first = num(f, 'msToFirstWorker');
      const firstUsual = num(f, 'medianMsToFirstWorker');
      if (first !== null && firstUsual !== null) {
        lines.push(t(`${K}.line.firstWorkerUsual`, { duration: durationText(first), usual: durationText(firstUsual) }));
      } else if (first !== null) {
        lines.push(t(`${K}.line.firstWorker`, { duration: durationText(first) }));
      }
      const total = num(f, 'msTotal');
      const totalUsual = num(f, 'medianMsTotal');
      if (total !== null && totalUsual !== null) {
        lines.push(t(`${K}.line.durationUsual`, { duration: durationText(total), usual: durationText(totalUsual) }));
      } else if (total !== null) {
        lines.push(t(`${K}.line.duration`, { duration: durationText(total) }));
      }
      const samples = num(f, 'samplesTotal');
      if (samples !== null) lines.push(t(`${K}.line.planSamples`, { n: samples }));
      break;
    }
    case 'context': {
      const peak = num(f, 'peak');
      if (peak !== null) lines.push(t(`${K}.line.contextPeak`, { n: Math.round(peak / 1000) }));
      break;
    }
    case 'helpers': {
      const calls = num(f, 'helperCalls');
      const failed = num(f, 'failedHelpers');
      if (calls !== null) lines.push(t(`${K}.line.helperCalls`, { n: calls }));
      if (failed !== null && failed > 0) lines.push(t(`${K}.line.failedHelpers`, { n: failed }));
      break;
    }
    case 'concurrency': {
      const idle = num(f, 'minutesIdle');
      const one = num(f, 'minutesOne');
      const two = num(f, 'minutesTwo');
      const many = num(f, 'minutesMany');
      if (idle !== null && one !== null && two !== null && many !== null) {
        lines.push(t(`${K}.line.concurrency`, { idle, one, two, many }));
      }
      break;
    }
    case 'runSpeed': {
      const first = num(f, 'msToFirstBuilder');
      const firstUsual = num(f, 'medianMsToFirstBuilder');
      if (first !== null && firstUsual !== null) {
        lines.push(t(`${K}.line.firstBuilderUsual`, { duration: durationText(first), usual: durationText(firstUsual) }));
      } else if (first !== null) {
        lines.push(t(`${K}.line.firstBuilder`, { duration: durationText(first) }));
      }
      const total = num(f, 'msTotal');
      const totalUsual = num(f, 'medianMsTotal');
      if (total !== null && totalUsual !== null) {
        lines.push(t(`${K}.line.durationUsual`, { duration: durationText(total), usual: durationText(totalUsual) }));
      } else if (total !== null) {
        lines.push(t(`${K}.line.duration`, { duration: durationText(total) }));
      }
      break;
    }
    case 'toolErrors': {
      const n = num(f, 'toolErrors');
      if (n !== null) lines.push(t(`${K}.line.toolErrors`, { n }));
      break;
    }
  }
  return lines;
}

/** "Points 40 of 100, weight 25", or "not scorable" when the rule had nothing to judge. */
export function dimensionScoreText(dimension: Dimension): string {
  if (dimension.score === null) return t(`${K}.notScorable`, { weight: dimension.weight });
  return t(`${K}.dimensionScore`, { score: Math.round(dimension.score), weight: dimension.weight });
}

/**
 * The biggest deduction in one sentence, e.g. "Biggest deduction: 2 review
 * rounds". Null when nothing was lost. Without a figure the dimension's name
 * stands in.
 */
export function deductionSentence(key: DimensionKey | null, detail: DimensionDetail | null): string | null {
  if (key === null) return null;
  const f = dimensionFigures(key, detail ?? {}, {});
  let what: string | null = null;
  switch (key) {
    case 'outcome': {
      const outcome = str(f, 'outcome');
      what = outcome === 'failed' ? t(`${K}.deduction.failed`) : null;
      break;
    }
    case 'review': {
      const met = num(f, 'criteriaMet');
      const total = num(f, 'criteriaTotal');
      if (met !== null && total !== null && met < total) what = t(`${K}.deduction.criteria`, { met, total });
      else if (str(f, 'verdict') === 'changes_requested') what = t(`${K}.deduction.refused`);
      break;
    }
    case 'rework': {
      const rounds = num(f, 'rounds');
      const failedRuns = num(f, 'failedRuns');
      if (rounds !== null && rounds > 1) what = t(`${K}.deduction.rounds`, { count: rounds });
      else if (failedRuns !== null && failedRuns > 0) what = t(`${K}.deduction.failedRuns`, { count: failedRuns });
      break;
    }
    case 'ci': {
      const last = str(f, 'last');
      if (last === 'failure') what = t(`${K}.deduction.ciRed`);
      else if (str(f, 'first') === 'failure') what = t(`${K}.deduction.ciRedFirst`);
      break;
    }
    case 'corrections': {
      const n = num(f, 'corrections');
      if (n !== null && n > 0) what = t(`${K}.deduction.corrections`, { count: n });
      break;
    }
    case 'speed': {
      const duration = num(f, 'durationMs');
      const median = num(f, 'medianMs');
      if (duration !== null && median !== null) {
        what = t(`${K}.deduction.slow`, { duration: durationText(duration), usual: durationText(median) });
      }
      break;
    }
    case 'cost': {
      const cost = num(f, 'costUsd');
      const median = num(f, 'medianUsd');
      if (cost !== null && median !== null) what = t(`${K}.deduction.costly`, { cost: costText(cost), usual: costText(median) });
      break;
    }
    case 'judgement': {
      const met = num(f, 'criteriaMet');
      const total = num(f, 'criteriaTotal');
      if (str(f, 'judgement') === 'failure') what = t(`${K}.deduction.judgedFailure`);
      else if (met !== null && total !== null) what = t(`${K}.deduction.criteria`, { met, total });
      break;
    }
    case 'verdictReadable':
      what = t(`${K}.deduction.verdictUnreadable`);
      break;
    case 'verdictHeld':
      what = t(`${K}.deduction.verdictBroke`);
      break;
    case 'steps': {
      const total = num(f, 'stepsTotal');
      const done = num(f, 'stepsDone');
      if (total !== null && done !== null) what = t(`${K}.deduction.steps`, { count: total - done });
      break;
    }
    case 'planCorrections': {
      const n = num(f, 'corrections');
      if (n !== null && n > 0) what = t(`${K}.deduction.planCorrections`, { count: n });
      break;
    }
    case 'context': {
      const peak = num(f, 'peak');
      if (peak !== null) what = t(`${K}.deduction.context`, { n: Math.round(peak / 1000) });
      break;
    }
    case 'helpers': {
      const n = num(f, 'failedHelpers');
      if (n !== null && n > 0) what = t(`${K}.deduction.failedHelpers`, { count: n });
      break;
    }
    case 'toolErrors': {
      const n = num(f, 'toolErrors');
      if (n !== null && n > 0) what = t(`${K}.deduction.toolErrors`, { count: n });
      break;
    }
    case 'runSpeed': {
      const duration = num(f, 'msTotal');
      const median = num(f, 'medianMsTotal');
      if (duration !== null && median !== null) {
        what = t(`${K}.deduction.slow`, { duration: durationText(duration), usual: durationText(median) });
      }
      break;
    }
    // Their own name says it: one figure alone would not explain the loss.
    case 'orders':
    case 'planSpeed':
    case 'concurrency':
      break;
  }
  return t(`${K}.deduction.sentence`, { what: what ?? dimensionLabel(key) });
}
