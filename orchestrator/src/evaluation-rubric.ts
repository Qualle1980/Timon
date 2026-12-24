/**
 * Pure scoring rules for a finished or failed job chain (plan §4.5, rubric v2).
 *
 * v2 (15/12/2026): the last review's verdict and its criteria count. Under v1 a
 * job whose reviewer still refused it, with one criterion of three met, got 100.
 *
 * No database, no clock, no I/O: `scoreChain` only reads the figures in
 * `ChainFacts`. Ideas adapted from Reef (Apache-2.0), ACE (arXiv 2510.04618)
 * and ReasoningBank (arXiv 2509.25140); the rules themselves are TIMON's.
 */
import {
  RUBRIC_VERSION,
  type ChainFacts,
  type CiResult,
  type Dimension,
  type DimensionKey,
  type Judgement,
  type RoleScore,
} from './evaluation-types.js';

export { RUBRIC_VERSION };

/** Nominal builder weights (sum 100). */
const BUILDER_WEIGHTS = {
  outcome: 30,
  rework: 25,
  ci: 15,
  corrections: 15,
  speed: 10,
  cost: 5,
} as const satisfies Record<string, number>;

/** The last review, on top of the builder's 100 like the opinion below. */
const REVIEW_WEIGHT = 25;
/** Share of the points left when the reviewer still refused what was delivered. */
const REFUSED_SHARE = 0.5;

/** A model's opinion, on top of the builder's 100: the other weights shrink in proportion. */
const JUDGEMENT_WEIGHT = 15;
/** Most points of a job the model calls a failure: below "medium". */
const JUDGED_FAILURE_MAX = 59;

/** Nominal reviewer weights (sum 100). */
const REVIEWER_WEIGHTS = {
  verdictReadable: 40,
  verdictHeld: 60,
} as const satisfies Record<string, number>;

/** Ratio at or below this scores 100; at or above 3.0 scores 0; between is linear. */
const RATIO_FULL = 1.0;
const RATIO_ZERO = 3.0;
/** Fewer baseline samples than this → speed/cost not scorable. */
const MIN_BASELINE_SAMPLES = 5;

/** One dimension before weights are scaled and `lost` is filled. */
export type RawDimension = {
  key: DimensionKey;
  weight: number;
  /** 0–100, or null when this dimension drops out of the total. */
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

function ciScore(ci: ChainFacts['ci']): { score: number | null; detail: Record<string, number | string> } {
  if (ci == null) return { score: null, detail: {} };
  const first = ci.first;
  const last = ci.last;
  const detail: Record<string, number | string> = {
    redRounds: ci.redRounds,
  };
  if (first != null) detail.first = first;
  if (last != null) detail.last = last;
  // No usable last reading: cannot judge the chain's CI end state.
  if (last == null || last === 'pending') return { score: null, detail };
  if (last === 'failure') return { score: 0, detail };
  // last === 'success'
  if (first === 'success') return { score: 100, detail };
  return { score: 50, detail };
}

/**
 * What the last reviewer said of the work as delivered: the share of its criteria met, half of it
 * when the verdict is a refusal (the General may have overruled it). Repair rounds are `rework`'s.
 */
function reviewScore(facts: ChainFacts): number | null {
  if (facts.finalReview !== 'pass' && facts.finalReview !== 'changes_requested') return null;
  const { finalCriteriaMet: met, finalCriteriaTotal: total } = facts;
  const share = met !== null && total !== null && total > 0 ? met / total : 1;
  return 100 * share * (facts.finalReview === 'pass' ? 1 : REFUSED_SHARE);
}

function builderRaw(facts: ChainFacts): RawDimension[] {
  const outcomeScore =
    facts.outcome === 'merged' || facts.outcome === 'done' ? 100
      : facts.outcome === 'failed' ? 0
        : null;

  const roundsAfterFirst = Math.max(0, facts.reviewRounds - 1);
  // Quota deaths are shown on the facts but never counted as the agent's error.
  const failedForRework = Math.max(0, facts.failedRuns - facts.quotaDeaths);
  const reworkRaw = 100 - 35 * roundsAfterFirst - 15 * failedForRework;
  const reworkScore = Math.max(0, reworkRaw);

  const ci = ciScore(facts.ci);

  const correctionsScore =
    facts.personCorrections <= 0 ? 100
      : facts.personCorrections === 1 ? 40
        : 0;

  const speed = ratioScore(facts.durationMs, facts.baseline.medianDurationMs, facts.baseline.samples);
  const cost = ratioScore(facts.costUsd, facts.baseline.medianCostUsd, facts.baseline.samples);

  return [
    {
      key: 'outcome',
      weight: BUILDER_WEIGHTS.outcome,
      score: outcomeScore,
      detail: { outcome: facts.outcome },
    },
    // A job nobody reviewed has no such line.
    ...(facts.finalReview === 'none' ? [] : [{
      key: 'review' as const,
      weight: REVIEW_WEIGHT,
      score: reviewScore(facts),
      detail: {
        verdict: facts.finalReview,
        ...(facts.finalCriteriaMet !== null && facts.finalCriteriaTotal !== null
          ? { criteriaMet: facts.finalCriteriaMet, criteriaTotal: facts.finalCriteriaTotal } : {}),
      },
    }]),
    {
      key: 'rework',
      weight: BUILDER_WEIGHTS.rework,
      score: reworkScore,
      detail: { rounds: facts.reviewRounds, failedRuns: facts.failedRuns },
    },
    {
      key: 'ci',
      weight: BUILDER_WEIGHTS.ci,
      score: ci.score,
      detail: ci.detail,
    },
    {
      key: 'corrections',
      weight: BUILDER_WEIGHTS.corrections,
      score: correctionsScore,
      detail: { personCorrections: facts.personCorrections },
    },
    {
      key: 'speed',
      weight: BUILDER_WEIGHTS.speed,
      score: speed.score,
      detail: {
        ...(speed.ratio != null ? { ratio: speed.ratio } : {}),
        ...(facts.durationMs != null ? { durationMs: facts.durationMs } : {}),
        ...(facts.baseline.medianDurationMs != null ? { medianMs: facts.baseline.medianDurationMs } : {}),
        samples: facts.baseline.samples,
      },
    },
    {
      key: 'cost',
      weight: BUILDER_WEIGHTS.cost,
      score: cost.score,
      detail: {
        ...(cost.ratio != null ? { ratio: cost.ratio } : {}),
        ...(facts.costUsd != null ? { costUsd: facts.costUsd } : {}),
        ...(facts.baseline.medianCostUsd != null ? { medianCostUsd: facts.baseline.medianCostUsd } : {}),
        samples: facts.baseline.samples,
      },
    },
  ];
}

function ciWasRed(ci: ChainFacts['ci']): boolean {
  if (ci == null) return false;
  if (ci.last === 'failure') return true;
  if (ci.redRounds > 0) return true;
  const first: CiResult | null = ci.first;
  return first === 'failure';
}

/**
 * Did the first verdict hold? A pass holds while neither the checks nor the person found a fault
 * after it. A refusal holds when the work went back for another round, whoever sent it: `settledBy`
 * names the General for a send-back as well as for an acceptance. It falls when the General took the
 * work as it was. With neither, or when the reviewer had no way to look, nothing tells, and the
 * dimension is left out.
 */
function verdictHeld(facts: ChainFacts): number | null {
  if (facts.firstReview === 'pass') {
    return !ciWasRed(facts.ci) && facts.personCorrections === 0 ? 100 : 0;
  }
  if (facts.firstReview === 'changes_requested') {
    if (facts.reviewRounds > 1) return 100;
    return facts.settledBy === 'general' ? 0 : null;
  }
  if (facts.firstReview === 'cannot_review') return null;
  return 0;
}

function reviewerRaw(facts: ChainFacts): RawDimension[] {
  const readable = facts.firstReview === 'unknown' ? 0 : 100;
  const held = verdictHeld(facts);

  return [
    {
      key: 'verdictReadable',
      weight: REVIEWER_WEIGHTS.verdictReadable,
      score: readable,
      detail: { firstReview: facts.firstReview },
    },
    {
      key: 'verdictHeld',
      weight: REVIEWER_WEIGHTS.verdictHeld,
      score: held,
      detail: {
        firstReview: facts.firstReview,
        personCorrections: facts.personCorrections,
        ...(facts.ci != null
          ? {
              ...(facts.ci.first != null ? { ciFirst: facts.ci.first } : {}),
              ...(facts.ci.last != null ? { ciLast: facts.ci.last } : {}),
              redRounds: facts.ci.redRounds,
            }
          : {}),
      },
    },
  ];
}

/**
 * Scales nominal weights of scorable dimensions up to 100, fills `lost`, and
 * returns the role total (null when nothing was scorable). Exported so the
 * empty-set edge case (every dimension null → score null) is testable under
 * the rules, where the builder always has rework + corrections.
 */
export function scoreRoleDimensions(role: RoleScore['role'], raw: RawDimension[]): RoleScore {
  const scorableWeight = raw.reduce((sum, d) => (d.score != null ? sum + d.weight : sum), 0);
  const dimensions: Dimension[] = raw.map((d) => {
    if (d.score == null || scorableWeight === 0) {
      return { key: d.key, weight: d.weight, score: null, lost: 0, detail: d.detail };
    }
    const effective = d.weight * (100 / scorableWeight);
    const lost = (100 - d.score) * effective / 100;
    return { key: d.key, weight: d.weight, score: d.score, lost, detail: d.detail };
  });

  if (scorableWeight === 0) {
    return { role, score: null, dimensions, biggestDeduction: null };
  }

  let total = 0;
  let biggest: DimensionKey | null = null;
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
    role,
    score: Math.round(total),
    dimensions,
    biggestDeduction: biggestLost > 0 ? biggest : null,
  };
}

function judgementRaw(facts: ChainFacts, judgement: Judgement): RawDimension {
  const { outcome, criteriaMet, criteriaTotal } = judgement;
  const share = criteriaMet !== null && criteriaTotal !== null && criteriaTotal > 0 ? criteriaMet / criteriaTotal : 1;
  // A failed job is never lifted: a good opinion on it is shown and weighs nothing.
  const score = outcome === 'failure' ? 0 : facts.outcome === 'failed' ? null : 100 * share;
  return {
    key: 'judgement',
    weight: JUDGEMENT_WEIGHT,
    score,
    detail: {
      judgement: outcome,
      ...(criteriaMet !== null && criteriaTotal !== null ? { criteriaMet, criteriaTotal } : {}),
    },
  };
}

/** The builder with the model's opinion. What the cap takes is booked on the opinion, so the deductions still add up. */
function scoreJudgedBuilder(facts: ChainFacts, judgement: Judgement): RoleScore {
  const scored = scoreRoleDimensions('builder', [...builderRaw(facts), judgementRaw(facts, judgement)]);
  if (judgement.outcome !== 'failure' || scored.score === null || scored.score <= JUDGED_FAILURE_MAX) return scored;
  const over = scored.score - JUDGED_FAILURE_MAX;
  const dimensions = scored.dimensions.map((d) => (d.key === 'judgement' ? { ...d, lost: d.lost + over } : d));
  const biggest = dimensions.reduce((most, d) => (d.lost > most.lost ? d : most));
  return { ...scored, score: JUDGED_FAILURE_MAX, dimensions, biggestDeduction: biggest.key };
}

/**
 * Scores one chain. Always returns the builder row; adds the reviewer row only
 * when there was a first review (`firstReview !== 'none'`). A model's opinion
 * touches the builder's row alone.
 */
export function scoreChain(facts: ChainFacts, judgement: Judgement | null = null): RoleScore[] {
  const out: RoleScore[] = [
    judgement ? scoreJudgedBuilder(facts, judgement) : scoreRoleDimensions('builder', builderRaw(facts)),
  ];
  if (facts.firstReview !== 'none') {
    out.push(scoreRoleDimensions('reviewer', reviewerRaw(facts)));
  }
  return out;
}
