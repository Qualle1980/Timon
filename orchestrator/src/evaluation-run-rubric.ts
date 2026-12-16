/**
 * Pure scoring rules for one finished General run (a main-agent mission that
 * built through at least one `bauer` or `helfer` helper).
 *
 * No database, no clock, no I/O: `scoreRun` only reads the figures in
 * `RunFacts`. The weight scale and "not scorable" drop-out match `scorePlan`.
 */
import type { Judgement } from './evaluation-types.js';

/** Ratio at or below this scores 100; at or above 3.0 scores 0; between is linear. */
const RATIO_FULL = 1.0;
const RATIO_ZERO = 3.0;
/** Fewer baseline samples than this → runSpeed not scorable. */
const MIN_BASELINE_SAMPLES = 5;
/** Peak context at or below this scores 100; at or above CONTEXT_ZERO scores 0. */
const CONTEXT_FULL = 100_000;
const CONTEXT_ZERO = 200_000;
/** A model's opinion, on top of the run's 100: the other weights shrink in proportion. */
const JUDGEMENT_WEIGHT = 15;
/** Most points of a run the model calls a failure: below "medium". */
const JUDGED_FAILURE_MAX = 59;

/** Nominal General (run) weights (sum 100). */
const RUN_WEIGHTS = {
  helpers: 30,
  concurrency: 20,
  runSpeed: 20,
  context: 15,
  toolErrors: 15,
} as const satisfies Record<string, number>;

/** The General's run dimensions. */
export type RunDimensionKey =
  | 'helpers'
  | 'concurrency'
  | 'runSpeed'
  | 'context'
  | 'toolErrors'
  | 'judgement';

/**
 * Everything measured about one General run. Numbers, ids and fixed words only:
 * no free text from a model (the title is the mission's or the person's first
 * request, clipped). A figure the stream does not hold is null, never 0.
 */
export interface RunFacts {
  missionId: string;
  /** Mission title, or the person's first request; first line, at most 120 characters. */
  title: string;
  project: string | null;
  ownerUserId: string | null;
  agent: string;
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
  /** Helper starts counted by role (`helfer`, `leser`, …). */
  helpersByRole: Record<string, number>;
  helperCalls: number;
  failedHelpers: number;
  /** Whole minutes of the run with that many helpers active at once. Null without an end. */
  minutesIdle: number | null;
  minutesOne: number | null;
  minutesTwo: number | null;
  minutesMany: number | null;
  /** Time from mission start to the first building (`bauer` or `helfer`) helper. */
  msToFirstBuilder: number | null;
  personMessages: number;
  toolErrors: number | null;
  costUsd: number | null;
  peakContext: number | null;
  /** Medians of the owner's earlier scored runs, each with the number of values behind it. */
  baseline: {
    medianMsToFirstBuilder: number | null;
    samplesToFirstBuilder: number;
    medianMsTotal: number | null;
    samplesTotal: number;
  };
}

export interface RunDimension {
  key: RunDimensionKey;
  weight: number;
  score: number | null;
  /** Points lost against 100, weighted; 0 when nothing was lost or not scorable. */
  lost: number;
  detail: Record<string, number | string>;
}

export interface RunScore {
  role: 'general';
  /** 0–100, null when no dimension was scorable. */
  score: number | null;
  dimensions: RunDimension[];
  /** The dimension that lost the most points, null when none lost any. */
  biggestDeduction: RunDimensionKey | null;
}

/** One dimension before weights are scaled and `lost` is filled. */
type RawRunDimension = {
  key: RunDimensionKey;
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

function helpersScore(facts: RunFacts): {
  score: number | null;
  detail: Record<string, number | string>;
} {
  const detail: Record<string, number | string> = {
    helperCalls: facts.helperCalls,
    failedHelpers: facts.failedHelpers,
  };
  for (const [role, count] of Object.entries(facts.helpersByRole)) {
    if (count > 0) detail[`role_${role}`] = count;
  }
  if (facts.helperCalls <= 0) return { score: null, detail };
  const score = 100 * (1 - facts.failedHelpers / facts.helperCalls);
  return { score: Math.max(0, Math.min(100, score)), detail };
}

/**
 * Share of the run's minutes with at least one helper active. Idle minutes after
 * the first builder started cost points; unknown duration leaves it out.
 */
function concurrencyScore(facts: RunFacts): {
  score: number | null;
  detail: Record<string, number | string>;
} {
  const idle = facts.minutesIdle;
  const one = facts.minutesOne;
  const two = facts.minutesTwo;
  const many = facts.minutesMany;
  const detail: Record<string, number | string> = {};
  if (idle != null) detail.minutesIdle = idle;
  if (one != null) detail.minutesOne = one;
  if (two != null) detail.minutesTwo = two;
  if (many != null) detail.minutesMany = many;
  if (idle == null || one == null || two == null || many == null) {
    return { score: null, detail };
  }
  const total = idle + one + two + many;
  if (total <= 0) return { score: null, detail };
  const busy = one + two + many;
  detail.busyShare = busy / total;
  return { score: 100 * (busy / total), detail };
}

function runSpeedScore(facts: RunFacts): {
  score: number | null;
  detail: Record<string, number | string>;
} {
  const { samplesToFirstBuilder, samplesTotal } = facts.baseline;
  const first = ratioScore(facts.msToFirstBuilder, facts.baseline.medianMsToFirstBuilder, samplesToFirstBuilder);
  const total = ratioScore(facts.durationMs, facts.baseline.medianMsTotal, samplesTotal);

  const detail: Record<string, number | string> = { samplesToFirstBuilder, samplesTotal };
  if (facts.msToFirstBuilder != null) detail.msToFirstBuilder = facts.msToFirstBuilder;
  if (facts.baseline.medianMsToFirstBuilder != null) {
    detail.medianMsToFirstBuilder = facts.baseline.medianMsToFirstBuilder;
  }
  if (first.ratio != null) detail.ratioToFirstBuilder = first.ratio;
  if (facts.durationMs != null) detail.msTotal = facts.durationMs;
  if (facts.baseline.medianMsTotal != null) detail.medianMsTotal = facts.baseline.medianMsTotal;
  if (total.ratio != null) detail.ratioTotal = total.ratio;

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

function toolErrorsScore(facts: RunFacts): {
  score: number | null;
  detail: Record<string, number | string>;
} {
  if (facts.toolErrors == null || !Number.isFinite(facts.toolErrors)) {
    return { score: null, detail: {} };
  }
  const errors = Math.max(0, facts.toolErrors);
  const detail: Record<string, number | string> = { toolErrors: errors };
  if (errors <= 0) return { score: 100, detail };
  if (errors === 1) return { score: 60, detail };
  if (errors === 2) return { score: 30, detail };
  return { score: 0, detail };
}

function judgementRaw(judgement: Judgement): RawRunDimension {
  const { outcome, criteriaMet, criteriaTotal } = judgement;
  const detail: Record<string, number | string> = { judgement: outcome };
  if (criteriaMet != null) detail.criteriaMet = criteriaMet;
  if (criteriaTotal != null) detail.criteriaTotal = criteriaTotal;
  return {
    key: 'judgement',
    weight: JUDGEMENT_WEIGHT,
    score: outcome === 'success' ? 100 : 0,
    detail,
  };
}

function runRaw(facts: RunFacts): RawRunDimension[] {
  const helpers = helpersScore(facts);
  const concurrency = concurrencyScore(facts);
  const speed = runSpeedScore(facts);
  const context = contextScore(facts.peakContext);
  const tools = toolErrorsScore(facts);

  return [
    {
      key: 'helpers',
      weight: RUN_WEIGHTS.helpers,
      score: helpers.score,
      detail: helpers.detail,
    },
    {
      key: 'concurrency',
      weight: RUN_WEIGHTS.concurrency,
      score: concurrency.score,
      detail: concurrency.detail,
    },
    {
      key: 'runSpeed',
      weight: RUN_WEIGHTS.runSpeed,
      score: speed.score,
      detail: speed.detail,
    },
    {
      key: 'context',
      weight: RUN_WEIGHTS.context,
      score: context.score,
      detail: context.detail,
    },
    {
      key: 'toolErrors',
      weight: RUN_WEIGHTS.toolErrors,
      score: tools.score,
      detail: tools.detail,
    },
  ];
}

/**
 * Scales nominal weights of scorable dimensions up to 100, fills `lost`, and
 * returns the run total (null when nothing was scorable).
 */
export function scoreRunDimensions(raw: RawRunDimension[]): RunScore {
  const scorableWeight = raw.reduce((sum, d) => (d.score != null ? sum + d.weight : sum), 0);
  const dimensions: RunDimension[] = raw.map((d) => {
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
  let biggest: RunDimensionKey | null = null;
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

function scoreJudgedRun(facts: RunFacts, judgement: Judgement): RunScore {
  const scored = scoreRunDimensions([...runRaw(facts), judgementRaw(judgement)]);
  if (judgement.outcome !== 'failure' || scored.score === null || scored.score <= JUDGED_FAILURE_MAX) {
    return scored;
  }
  const over = scored.score - JUDGED_FAILURE_MAX;
  const dimensions = scored.dimensions.map((d) => (
    d.key === 'judgement' ? { ...d, lost: d.lost + over } : d
  ));
  return { ...scored, score: JUDGED_FAILURE_MAX, dimensions };
}

/** Scores one finished General run. */
export function scoreRun(facts: RunFacts, judgement: Judgement | null = null): RunScore {
  return judgement ? scoreJudgedRun(facts, judgement) : scoreRunDimensions(runRaw(facts));
}
