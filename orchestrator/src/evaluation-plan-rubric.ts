/**
 * Pure scoring rules for one finished plan of the General (plan §4.5, rubric v1).
 *
 * No database, no clock, no I/O: `scorePlan` only reads the figures in
 * `PlanFacts`. The weight scale and "not scorable" drop-out match `scoreChain`.
 */
import type { PlanState } from './general/types.js';

/** Ratio at or below this scores 100; at or above 3.0 scores 0; between is linear. */
const RATIO_FULL = 1.0;
const RATIO_ZERO = 3.0;
/** Fewer baseline samples than this → planSpeed not scorable. */
const MIN_BASELINE_SAMPLES = 5;
/** Peak context at or below this scores 100; at or above CONTEXT_ZERO scores 0. */
const CONTEXT_FULL = 100_000;
const CONTEXT_ZERO = 200_000;

/** Nominal General (plan) weights (sum 100). */
const PLAN_WEIGHTS = {
  steps: 30,
  orders: 20,
  planCorrections: 20,
  planSpeed: 15,
  context: 15,
} as const satisfies Record<string, number>;

export type PlanDimensionKey =
  | 'steps'
  | 'orders'
  | 'planCorrections'
  | 'planSpeed'
  | 'context';

/**
 * Everything measured about one plan. Numbers, ids and fixed words only: no
 * free text from a model (the title is the plan's own goal, clipped).
 */
export interface PlanFacts {
  planId: string;
  /** The plan's goal, first line, at most 120 characters. */
  title: string;
  ownerUserId: string | null;
  agent: string | null;
  state: PlanState;
  stepsTotal: number;
  stepsDone: number;
  stepsBlocked: number;
  planRevisions: number;
  sentBack: number;
  personTurns: number;
  handoffs: number;
  msToFirstWorker: number | null;
  msTotal: number | null;
  generalPeakContext: number | null;
  generalCostUsd: number | null;
  endedAt: number | null;
  chainScores: number[];
  baseline: {
    medianMsToFirstWorker: number | null;
    medianMsTotal: number | null;
    samples: number;
  };
}

/** Same fields as `Dimension` in evaluation-types, with plan keys. */
export interface PlanDimension {
  key: PlanDimensionKey;
  weight: number;
  score: number | null;
  /** Points lost against 100, weighted; 0 when nothing was lost or not scorable. */
  lost: number;
  detail: Record<string, number | string>;
}

export interface PlanScore {
  role: 'general';
  /** 0–100, null when no dimension was scorable. */
  score: number | null;
  dimensions: PlanDimension[];
  /** The dimension that lost the most points, null when none lost any. */
  biggestDeduction: PlanDimensionKey | null;
}

/** One dimension before weights are scaled and `lost` is filled. */
type RawPlanDimension = {
  key: PlanDimensionKey;
  weight: number;
  score: number | null;
  detail: Record<string, number | string>;
};

function ratioScore(value: number | null, median: number | null, samples: number): {
  score: number | null;
  ratio: number | null;
} {
  if (samples < MIN_BASELINE_SAMPLES) return { score: null, ratio: null };
  if (value == null || median == null || !(median > 0) || !Number.isFinite(value) || !Number.isFinite(median)) {
    return { score: null, ratio: null };
  }
  const ratio = value / median;
  if (ratio <= RATIO_FULL) return { score: 100, ratio };
  if (ratio >= RATIO_ZERO) return { score: 0, ratio };
  const score = 100 * (RATIO_ZERO - ratio) / (RATIO_ZERO - RATIO_FULL);
  return { score, ratio };
}

function planSpeedScore(facts: PlanFacts): {
  score: number | null;
  detail: Record<string, number | string>;
} {
  const samples = facts.baseline.samples;
  const first = ratioScore(facts.msToFirstWorker, facts.baseline.medianMsToFirstWorker, samples);
  const total = ratioScore(facts.msTotal, facts.baseline.medianMsTotal, samples);

  const detail: Record<string, number | string> = { samples };
  if (facts.msToFirstWorker != null) detail.msToFirstWorker = facts.msToFirstWorker;
  if (facts.baseline.medianMsToFirstWorker != null) {
    detail.medianMsToFirstWorker = facts.baseline.medianMsToFirstWorker;
  }
  if (first.ratio != null) detail.ratioToFirstWorker = first.ratio;
  if (facts.msTotal != null) detail.msTotal = facts.msTotal;
  if (facts.baseline.medianMsTotal != null) detail.medianMsTotal = facts.baseline.medianMsTotal;
  if (total.ratio != null) detail.ratioTotal = total.ratio;

  if (samples < MIN_BASELINE_SAMPLES) return { score: null, detail };
  if (first.score == null && total.score == null) return { score: null, detail };
  if (first.score == null) return { score: total.score, detail };
  if (total.score == null) return { score: first.score, detail };
  return { score: (first.score + total.score) / 2, detail };
}

function contextScore(peak: number | null): {
  score: number | null;
  detail: Record<string, number | string>;
} {
  if (peak == null || !Number.isFinite(peak)) return { score: null, detail: {} };
  const detail: Record<string, number | string> = { peak };
  if (peak <= CONTEXT_FULL) return { score: 100, detail };
  if (peak >= CONTEXT_ZERO) return { score: 0, detail };
  const score = 100 * (CONTEXT_ZERO - peak) / (CONTEXT_ZERO - CONTEXT_FULL);
  return { score, detail };
}

function planRaw(facts: PlanFacts): RawPlanDimension[] {
  const stepsScore =
    facts.stepsTotal <= 0 ? null
      : 100 * (facts.stepsDone / facts.stepsTotal);

  const ordersScore =
    facts.chainScores.length === 0 ? null
      : facts.chainScores.reduce((sum, s) => sum + s, 0) / facts.chainScores.length;

  const corrections = facts.planRevisions + facts.sentBack;
  const correctionsScore =
    corrections <= 0 ? 100
      : corrections === 1 ? 40
        : 0;

  const speed = planSpeedScore(facts);
  const context = contextScore(facts.generalPeakContext);

  return [
    {
      key: 'steps',
      weight: PLAN_WEIGHTS.steps,
      score: stepsScore,
      detail: {
        stepsTotal: facts.stepsTotal,
        stepsDone: facts.stepsDone,
        stepsBlocked: facts.stepsBlocked,
      },
    },
    {
      key: 'orders',
      weight: PLAN_WEIGHTS.orders,
      score: ordersScore,
      detail: {
        chains: facts.chainScores.length,
        ...(ordersScore != null ? { mean: ordersScore } : {}),
      },
    },
    {
      key: 'planCorrections',
      weight: PLAN_WEIGHTS.planCorrections,
      score: correctionsScore,
      detail: {
        planRevisions: facts.planRevisions,
        sentBack: facts.sentBack,
        personTurns: facts.personTurns,
        corrections,
      },
    },
    {
      key: 'planSpeed',
      weight: PLAN_WEIGHTS.planSpeed,
      score: speed.score,
      detail: speed.detail,
    },
    {
      key: 'context',
      weight: PLAN_WEIGHTS.context,
      score: context.score,
      detail: context.detail,
    },
  ];
}

/**
 * Scales nominal weights of scorable dimensions up to 100, fills `lost`, and
 * returns the plan total (null when nothing was scorable).
 */
export function scorePlanDimensions(raw: RawPlanDimension[]): PlanScore {
  const scorableWeight = raw.reduce((sum, d) => (d.score != null ? sum + d.weight : sum), 0);
  const dimensions: PlanDimension[] = raw.map((d) => {
    if (d.score == null || scorableWeight === 0) {
      return { key: d.key, weight: d.weight, score: null, lost: 0, detail: d.detail };
    }
    const effective = d.weight * (100 / scorableWeight);
    const lost = (100 - d.score) * effective / 100;
    return { key: d.key, weight: d.weight, score: d.score, lost, detail: d.detail };
  });

  if (scorableWeight === 0) {
    return { role: 'general', score: null, dimensions, biggestDeduction: null };
  }

  let total = 0;
  let biggest: PlanDimensionKey | null = null;
  let biggestLost = 0;
  for (const d of dimensions) {
    if (d.score == null) continue;
    const effective = d.weight * (100 / scorableWeight);
    total += d.score * effective / 100;
    if (d.lost > biggestLost) {
      biggestLost = d.lost;
      biggest = d.key;
    }
  }

  return {
    role: 'general',
    score: Math.round(total),
    dimensions,
    biggestDeduction: biggestLost > 0 ? biggest : null,
  };
}

/** Scores one plan of the General. */
export function scorePlan(facts: PlanFacts): PlanScore {
  return scorePlanDimensions(planRaw(facts));
}
