/**
 * Rubric v2 (§4.5): every scoring rule and the edge cases the plan names.
 * Pure facts in, RoleScore out — no database.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChainFacts, Dimension, RoleScore } from './evaluation-types.js';
import { scoreChain, scoreRoleDimensions } from './evaluation-rubric.js';

function facts(over: Partial<ChainFacts> = {}): ChainFacts {
  return {
    rootTaskId: 'root',
    title: 't',
    agent: 'coder',
    backend: 'claude',
    model: 'sonnet',
    project: 'p',
    taskType: 'code',
    reviewerAgent: null,
    outcome: 'done',
    reviewRounds: 1,
    firstReview: 'none',
    criteriaMet: null,
    criteriaTotal: null,
    settledBy: null,
    finalReview: 'none',
    finalCriteriaMet: null,
    finalCriteriaTotal: null,
    runs: 1,
    failedRuns: 0,
    requeues: 0,
    quotaDeaths: 0,
    toolCalls: null,
    toolErrors: null,
    durationMs: 1000,
    costUsd: 1,
    tokensIn: null,
    tokensOut: null,
    ci: null,
    personCorrections: 0,
    rulesShown: 0,
    rulesMissed: 0,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 10 },
    endedAt: 1,
    ...over,
  };
}

function dim(role: RoleScore, key: string): Dimension {
  const d = role.dimensions.find((x) => x.key === key);
  assert.ok(d, `missing dimension ${key}`);
  return d;
}

function builderOf(f: ChainFacts): RoleScore {
  const rows = scoreChain(f);
  assert.equal(rows[0]?.role, 'builder');
  return rows[0]!;
}

test('builder row is always present; reviewer only when there was a review', () => {
  const none = scoreChain(facts({ firstReview: 'none' }));
  assert.equal(none.length, 1);
  assert.equal(none[0]!.role, 'builder');

  const withReview = scoreChain(facts({ firstReview: 'pass', reviewerAgent: 'rev' }));
  assert.equal(withReview.length, 2);
  assert.equal(withReview[1]!.role, 'reviewer');
});

test('outcome: merged/done = 100, failed = 0, waiting/cancelled not scorable', () => {
  assert.equal(dim(builderOf(facts({ outcome: 'merged' })), 'outcome').score, 100);
  assert.equal(dim(builderOf(facts({ outcome: 'done' })), 'outcome').score, 100);
  assert.equal(dim(builderOf(facts({ outcome: 'failed' })), 'outcome').score, 0);

  for (const outcome of ['waiting', 'cancelled'] as const) {
    const d = dim(builderOf(facts({ outcome })), 'outcome');
    assert.equal(d.score, null);
    assert.equal(d.lost, 0);
    assert.equal(d.detail.outcome, outcome);
  }
});

test('rework: −35 per round after the first, −15 per failed run, floor 0; detail has rounds and failedRuns', () => {
  const clean = dim(builderOf(facts({ reviewRounds: 1, failedRuns: 0 })), 'rework');
  assert.equal(clean.score, 100);
  assert.deepEqual(clean.detail, { rounds: 1, failedRuns: 0 });

  const oneRound = dim(builderOf(facts({ reviewRounds: 2, failedRuns: 0 })), 'rework');
  assert.equal(oneRound.score, 65);

  const twoRounds = dim(builderOf(facts({ reviewRounds: 3, failedRuns: 0 })), 'rework');
  assert.equal(twoRounds.score, 30);

  const withFails = dim(builderOf(facts({ reviewRounds: 1, failedRuns: 2 })), 'rework');
  assert.equal(withFails.score, 70);

  const floored = dim(builderOf(facts({ reviewRounds: 5, failedRuns: 10 })), 'rework');
  assert.equal(floored.score, 0);
});

test('quota deaths never lower the rework score', () => {
  const withQuota = dim(builderOf(facts({
    failedRuns: 2,
    quotaDeaths: 2,
    reviewRounds: 1,
  })), 'rework');
  assert.equal(withQuota.score, 100);

  const mixed = dim(builderOf(facts({
    failedRuns: 3,
    quotaDeaths: 2,
    reviewRounds: 1,
  })), 'rework');
  assert.equal(mixed.score, 85);
});

test('CI: absent not scorable, first green 100, red→green 50, end red 0', () => {
  assert.equal(dim(builderOf(facts({ ci: null })), 'ci').score, null);

  const firstGreen = dim(builderOf(facts({
    ci: { first: 'success', last: 'success', redRounds: 0 },
  })), 'ci');
  assert.equal(firstGreen.score, 100);
  assert.equal(firstGreen.detail.first, 'success');
  assert.equal(firstGreen.detail.last, 'success');
  assert.equal(firstGreen.detail.redRounds, 0);

  const redGreen = dim(builderOf(facts({
    ci: { first: 'failure', last: 'success', redRounds: 1 },
  })), 'ci');
  assert.equal(redGreen.score, 50);

  const endRed = dim(builderOf(facts({
    ci: { first: 'success', last: 'failure', redRounds: 1 },
  })), 'ci');
  assert.equal(endRed.score, 0);

  const pending = dim(builderOf(facts({
    ci: { first: 'pending', last: 'pending', redRounds: 0 },
  })), 'ci');
  assert.equal(pending.score, null);
});

test('corrections: none 100, one 40, two or more 0', () => {
  assert.equal(dim(builderOf(facts({ personCorrections: 0 })), 'corrections').score, 100);
  assert.equal(dim(builderOf(facts({ personCorrections: 1 })), 'corrections').score, 40);
  assert.equal(dim(builderOf(facts({ personCorrections: 2 })), 'corrections').score, 0);
  assert.equal(dim(builderOf(facts({ personCorrections: 5 })), 'corrections').score, 0);
});

test('speed and cost: ratio ≤1 → 100, linear to 0 at 3; under 5 samples not scorable', () => {
  const fast = dim(builderOf(facts({
    durationMs: 500,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 10 },
  })), 'speed');
  assert.equal(fast.score, 100);
  assert.equal(fast.detail.ratio, 0.5);
  assert.equal(fast.detail.durationMs, 500);
  assert.equal(fast.detail.medianMs, 1000);
  assert.equal(fast.detail.samples, 10);

  const atOne = dim(builderOf(facts({
    durationMs: 1000,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 10 },
  })), 'speed');
  assert.equal(atOne.score, 100);

  const mid = dim(builderOf(facts({
    durationMs: 2000,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 10 },
  })), 'speed');
  assert.equal(mid.score, 50);

  const slow = dim(builderOf(facts({
    durationMs: 3000,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 10 },
  })), 'speed');
  assert.equal(slow.score, 0);

  const underSamples = dim(builderOf(facts({
    durationMs: 1000,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 4 },
  })), 'speed');
  assert.equal(underSamples.score, null);
  assert.equal(underSamples.lost, 0);

  const costMid = dim(builderOf(facts({
    costUsd: 2,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 10 },
  })), 'cost');
  assert.equal(costMid.score, 50);
  assert.equal(costMid.detail.ratio, 2);
});

test('not-scorable dimensions drop out and remaining weights scale to 100; score is rounded', () => {
  // Only outcome (30) and corrections (15) scorable → scale 100/45.
  // outcome 100, corrections 40 → total = 100*(30/45) + 40*(15/45) = 66.666… → 67
  const role = builderOf(facts({
    outcome: 'done',
    personCorrections: 1,
    ci: null,
    durationMs: null,
    costUsd: null,
    baseline: { medianDurationMs: null, medianCostUsd: null, samples: 0 },
    // rework still scorable at 100
    reviewRounds: 1,
    failedRuns: 0,
  }));
  // outcome, rework, corrections scorable (ci/speed/cost not): weights 30+25+15=70
  // 100*30/70 + 100*25/70 + 40*15/70 = (3000 + 2500 + 600)/70 = 87.142… → 87
  assert.equal(role.score, 87);
  assert.equal(dim(role, 'ci').score, null);
  assert.equal(dim(role, 'speed').score, null);
  assert.equal(dim(role, 'cost').score, null);
});

test('not-scorable dims keep lost 0; perfect score has no biggestDeduction', () => {
  const waiting = builderOf(facts({
    outcome: 'waiting',
    ci: null,
    durationMs: null,
    costUsd: null,
    baseline: { medianDurationMs: null, medianCostUsd: null, samples: 0 },
  }));
  assert.equal(dim(waiting, 'outcome').score, null);
  assert.equal(dim(waiting, 'outcome').lost, 0);
  assert.equal(dim(waiting, 'ci').score, null);
  assert.equal(dim(waiting, 'speed').score, null);
  assert.equal(dim(waiting, 'cost').score, null);
  // Rework + corrections stay scorable under v1, so the builder total is a number.
  assert.equal(typeof waiting.score, 'number');

  const clean = builderOf(facts({
    outcome: 'done',
    reviewRounds: 1,
    failedRuns: 0,
    personCorrections: 0,
    ci: { first: 'success', last: 'success', redRounds: 0 },
    durationMs: 1000,
    costUsd: 1,
    baseline: { medianDurationMs: 1000, medianCostUsd: 1, samples: 10 },
  }));
  assert.equal(clean.score, 100);
  assert.equal(clean.biggestDeduction, null);
});

test('all dimensions null → role score null', () => {
  // Under v1 the builder always has rework + corrections. The empty scorable
  // set is still required by the contract: prove it through the same scaler
  // scoreChain uses.
  const empty = scoreRoleDimensions('builder', [
    { key: 'outcome', weight: 30, score: null, detail: { outcome: 'waiting' } },
    { key: 'ci', weight: 15, score: null, detail: {} },
    { key: 'speed', weight: 10, score: null, detail: { samples: 0 } },
    { key: 'cost', weight: 5, score: null, detail: { samples: 0 } },
  ]);
  assert.equal(empty.score, null);
  assert.equal(empty.biggestDeduction, null);
  assert.ok(empty.dimensions.every((d) => d.score === null && d.lost === 0));
});

test('biggestDeduction is the dimension with the largest lost', () => {
  const role = builderOf(facts({
    outcome: 'failed', // 0 on weight 30
    reviewRounds: 1,
    failedRuns: 0,
    personCorrections: 0,
    ci: null,
    durationMs: null,
    costUsd: null,
    baseline: { medianDurationMs: null, medianCostUsd: null, samples: 0 },
  }));
  // Scorable: outcome 30, rework 25, corrections 15 → total 70
  // outcome lost = 100 * 30/70 ≈ 42.86; others 0
  assert.equal(role.biggestDeduction, 'outcome');
  assert.ok(dim(role, 'outcome').lost > 0);
});

test('reviewer: verdictReadable unknown=0 else 100; verdictHeld when the verdict proved right', () => {
  const readablePass = scoreChain(facts({ firstReview: 'pass' }))[1]!;
  assert.equal(dim(readablePass, 'verdictReadable').score, 100);
  assert.equal(dim(readablePass, 'verdictHeld').score, 100);

  const unknown = scoreChain(facts({ firstReview: 'unknown' }))[1]!;
  assert.equal(dim(unknown, 'verdictReadable').score, 0);
  assert.equal(dim(unknown, 'verdictHeld').score, 0);

  // Finding a fault that is then repaired is the reviewer's job, not a mistake.
  const repaired = scoreChain(facts({ firstReview: 'changes_requested', settledBy: 'reviewer', reviewRounds: 2 }))[1]!;
  assert.equal(dim(repaired, 'verdictHeld').score, 100);
  assert.equal(repaired.score, 100);
  // The General decided to send it back: the reviewer was right.
  const sentBack = scoreChain(facts({ firstReview: 'changes_requested', settledBy: 'general', reviewRounds: 2 }))[1]!;
  assert.equal(dim(sentBack, 'verdictHeld').score, 100);
  const blocked = scoreChain(facts({ firstReview: 'cannot_review', settledBy: 'general', reviewRounds: 1 }))[1]!;
  assert.equal(dim(blocked, 'verdictHeld').score, null);
  const overruled = scoreChain(facts({ firstReview: 'changes_requested', settledBy: 'general', reviewRounds: 1 }))[1]!;
  assert.equal(dim(overruled, 'verdictHeld').score, 0);
  const untold = scoreChain(facts({ firstReview: 'changes_requested', settledBy: 'reviewer', reviewRounds: 1 }))[1]!;
  assert.equal(dim(untold, 'verdictReadable').score, 100);
  assert.equal(dim(untold, 'verdictHeld').score, null);

  const passThenRed = scoreChain(facts({
    firstReview: 'pass',
    ci: { first: 'failure', last: 'failure', redRounds: 1 },
  }))[1]!;
  assert.equal(dim(passThenRed, 'verdictHeld').score, 0);

  const passThenCorrection = scoreChain(facts({
    firstReview: 'pass',
    personCorrections: 1,
  }))[1]!;
  assert.equal(dim(passThenCorrection, 'verdictHeld').score, 0);

  // Weights 40 + 60: unknown readable 0, held 0 → score 0
  assert.equal(unknown.score, 0);
  // pass held: 100 → 100
  assert.equal(readablePass.score, 100);
});

test('nominal builder weights are 30/25/15/15/10/5 and reviewer 40/60', () => {
  const b = builderOf(facts());
  assert.deepEqual(
    Object.fromEntries(b.dimensions.map((d) => [d.key, d.weight])),
    { outcome: 30, rework: 25, ci: 15, corrections: 15, speed: 10, cost: 5 },
  );
  const r = scoreChain(facts({ firstReview: 'pass' }))[1]!;
  assert.deepEqual(
    Object.fromEntries(r.dimensions.map((d) => [d.key, d.weight])),
    { verdictReadable: 40, verdictHeld: 60 },
  );
});

test('the last review counts: its criteria, half of them when it still refuses; unreadable is not scorable', () => {
  const none = builderOf(facts());
  assert.equal(none.dimensions.some((d) => d.key === 'review'), false);

  const pass = dim(builderOf(facts({ finalReview: 'pass', finalCriteriaMet: 3, finalCriteriaTotal: 3 })), 'review');
  assert.equal(pass.score, 100);
  assert.equal(pass.weight, 25);
  assert.equal(dim(builderOf(facts({ finalReview: 'pass' })), 'review').score, 100);
  assert.equal(dim(builderOf(facts({ finalReview: 'changes_requested' })), 'review').score, 50);
  for (const finalReview of ['unknown', 'cannot_review'] as const) {
    assert.equal(dim(builderOf(facts({ finalReview })), 'review').score, null);
  }

  // Job 71beeb9b: refused, 1 of 3 criteria met, overruled by the General. It had 100 points under v1.
  const overruled = builderOf(facts({
    outcome: 'done', firstReview: 'changes_requested', settledBy: 'general',
    finalReview: 'changes_requested', finalCriteriaMet: 1, finalCriteriaTotal: 3,
  }));
  assert.ok(overruled.score! < 85, `${overruled.score}`);
  assert.equal(overruled.biggestDeduction, 'review');
  assert.deepEqual(dim(overruled, 'review').detail, { verdict: 'changes_requested', criteriaMet: 1, criteriaTotal: 3 });
});
