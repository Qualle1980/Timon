/**
 * Plan rubric v1 (§4.5): every scoring rule and the edge cases the order names.
 * Pure facts in, PlanScore out — no database.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  scorePlan,
  scorePlanDimensions,
  type PlanDimension,
  type PlanFacts,
  type PlanScore,
} from './evaluation-plan-rubric.js';

function facts(over: Partial<PlanFacts> = {}): PlanFacts {
  return {
    planId: 'plan',
    title: 'Ship the feature',
    ownerUserId: 'u1',
    agent: 'general',
    project: 'demo',
    stepsTotal: 2,
    stepsDone: 2,
    stepsStuck: 0,
    stepsDropped: 0,
    planChanges: 0,
    sentBack: 0,
    handoffs: 0,
    msToFirstWorker: 1000,
    msTotal: 2000,
    generalPeakContext: 50_000,
    generalCostUsd: 1,
    endedAt: 1,
    chainScores: [80, 90],
    baseline: {
      medianMsToFirstWorker: 1000,
      medianMsTotal: 2000,
      samplesToFirstWorker: 10,
      samplesTotal: 10,
    },
    ...over,
  };
}

function dim(role: PlanScore, key: string): PlanDimension {
  const d = role.dimensions.find((x) => x.key === key);
  assert.ok(d, `missing dimension ${key}`);
  return d;
}

test('role is always general; nominal weights are 30/20/20/15/15', () => {
  const role = scorePlan(facts());
  assert.equal(role.role, 'general');
  assert.deepEqual(
    Object.fromEntries(role.dimensions.map((d) => [d.key, d.weight])),
    { steps: 30, orders: 20, planCorrections: 20, planSpeed: 15, context: 15 },
  );
});

test('steps: share of done × 100; no step not scorable', () => {
  assert.equal(dim(scorePlan(facts({ stepsTotal: 4, stepsDone: 2 })), 'steps').score, 50);
  assert.equal(dim(scorePlan(facts({ stepsTotal: 1, stepsDone: 1 })), 'steps').score, 100);
  assert.equal(dim(scorePlan(facts({ stepsTotal: 5, stepsDone: 0 })), 'steps').score, 0);

  const empty = dim(scorePlan(facts({ stepsTotal: 0, stepsDone: 0 })), 'steps');
  assert.equal(empty.score, null);
  assert.equal(empty.lost, 0);
  assert.equal(empty.detail.stepsTotal, 0);
});

test('orders: mean of chainScores; empty not scorable', () => {
  assert.equal(dim(scorePlan(facts({ chainScores: [100, 50] })), 'orders').score, 75);
  assert.equal(dim(scorePlan(facts({ chainScores: [80] })), 'orders').score, 80);

  const empty = dim(scorePlan(facts({ chainScores: [] })), 'orders');
  assert.equal(empty.score, null);
  assert.equal(empty.lost, 0);
  assert.equal(empty.detail.chains, 0);
});

test('planCorrections: planChanges + sentBack → 0=100, 1=40, 2+=0', () => {
  assert.equal(dim(scorePlan(facts({ planChanges: 0, sentBack: 0 })), 'planCorrections').score, 100);
  assert.equal(dim(scorePlan(facts({ planChanges: 1, sentBack: 0 })), 'planCorrections').score, 40);
  assert.equal(dim(scorePlan(facts({ planChanges: 0, sentBack: 1 })), 'planCorrections').score, 40);
  assert.equal(dim(scorePlan(facts({ planChanges: 1, sentBack: 1 })), 'planCorrections').score, 0);
  assert.equal(dim(scorePlan(facts({ planChanges: 2, sentBack: 0 })), 'planCorrections').score, 0);
  assert.equal(dim(scorePlan(facts({ planChanges: 0, sentBack: 2 })), 'planCorrections').score, 0);
});

test('planSpeed: ratio edges 1.0 / 2.0 / 3.0; one half alone; under 5 samples not scorable', () => {
  const atOne = dim(scorePlan(facts({
    msToFirstWorker: 1000,
    msTotal: 2000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  })), 'planSpeed');
  assert.equal(atOne.score, 100);

  const mid = dim(scorePlan(facts({
    msToFirstWorker: 2000,
    msTotal: 4000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  })), 'planSpeed');
  assert.equal(mid.score, 50);
  assert.equal(mid.detail.ratioToFirstWorker, 2);
  assert.equal(mid.detail.ratioTotal, 2);

  const slow = dim(scorePlan(facts({
    msToFirstWorker: 3000,
    msTotal: 6000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  })), 'planSpeed');
  assert.equal(slow.score, 0);

  // Only "until first worker": that half alone.
  const firstOnly = dim(scorePlan(facts({
    msToFirstWorker: 2000,
    msTotal: null,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  })), 'planSpeed');
  assert.equal(firstOnly.score, 50);

  // Only "whole run".
  const totalOnly = dim(scorePlan(facts({
    msToFirstWorker: null,
    msTotal: 4000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  })), 'planSpeed');
  assert.equal(totalOnly.score, 50);

  // Mixed halves: first at 1.0 (=100), total at 2.0 (=50) → mean 75.
  const mixed = dim(scorePlan(facts({
    msToFirstWorker: 1000,
    msTotal: 4000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  })), 'planSpeed');
  assert.equal(mixed.score, 75);

  const underSamples = dim(scorePlan(facts({
    msToFirstWorker: 1000,
    msTotal: 2000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 4, samplesTotal: 4 },
  })), 'planSpeed');
  assert.equal(underSamples.score, null);
  assert.equal(underSamples.lost, 0);

  // Each half has its own count: too few first starts do not borrow the totals' samples.
  const oneHalf = dim(scorePlan(facts({
    msToFirstWorker: 3000,
    msTotal: 2000,
    baseline: { medianMsToFirstWorker: 1000, samplesToFirstWorker: 4, medianMsTotal: 2000, samplesTotal: 10 },
  })), 'planSpeed');
  assert.equal(oneHalf.score, 100);
});

test('context: 100k=100, 150k=50, 200k=0; unknown not scorable', () => {
  assert.equal(dim(scorePlan(facts({ generalPeakContext: 100_000 })), 'context').score, 100);
  assert.equal(dim(scorePlan(facts({ generalPeakContext: 50_000 })), 'context').score, 100);
  assert.equal(dim(scorePlan(facts({ generalPeakContext: 150_000 })), 'context').score, 50);
  assert.equal(dim(scorePlan(facts({ generalPeakContext: 200_000 })), 'context').score, 0);
  assert.equal(dim(scorePlan(facts({ generalPeakContext: 250_000 })), 'context').score, 0);

  const unknown = dim(scorePlan(facts({ generalPeakContext: null })), 'context');
  assert.equal(unknown.score, null);
  assert.equal(unknown.lost, 0);
});

test('not-scorable dimensions drop out and remaining weights scale; score is rounded', () => {
  // Only steps (30) and planCorrections (20) scorable among the five when
  // orders empty, speed under samples, context unknown. Rework-style always
  // present here via steps + corrections.
  // steps 100, corrections 40 → weights 30+20=50
  // 100*30/50 + 40*20/50 = 60 + 16 = 76
  const role = scorePlan(facts({
    stepsTotal: 2,
    stepsDone: 2,
    planChanges: 1,
    sentBack: 0,
    chainScores: [],
    generalPeakContext: null,
    msToFirstWorker: null,
    msTotal: null,
    baseline: { medianMsToFirstWorker: null, medianMsTotal: null, samplesToFirstWorker: 0, samplesTotal: 0 },
  }));
  assert.equal(role.score, 76);
  assert.equal(dim(role, 'orders').score, null);
  assert.equal(dim(role, 'planSpeed').score, null);
  assert.equal(dim(role, 'context').score, null);
});

test('all dimensions unscorable → score null', () => {
  const empty = scorePlanDimensions([
    { key: 'steps', weight: 30, score: null, detail: { stepsTotal: 0 } },
    { key: 'orders', weight: 20, score: null, detail: { chains: 0 } },
    { key: 'planCorrections', weight: 20, score: null, detail: {} },
    { key: 'planSpeed', weight: 15, score: null, detail: { samples: 0 } },
    { key: 'context', weight: 15, score: null, detail: {} },
  ]);
  assert.equal(empty.score, null);
  assert.equal(empty.biggestDeduction, null);
  assert.ok(empty.dimensions.every((d) => d.score === null && d.lost === 0));

  const viaFacts = scorePlan(facts({
    stepsTotal: 0,
    stepsDone: 0,
    chainScores: [],
    // Force corrections out by making the raw path still score them — use the
    // empty-scaler path above for the true empty set. Via facts, corrections
    // stay scorable at 100 when revisions+sentBack are 0, so prove null through
    // scorePlanDimensions only (same scaler scorePlan uses).
    generalPeakContext: null,
    baseline: { medianMsToFirstWorker: null, medianMsTotal: null, samplesToFirstWorker: 0, samplesTotal: 0 },
    msToFirstWorker: null,
    msTotal: null,
  }));
  // steps/orders/speed/context null; corrections still 100 → score is a number.
  assert.equal(typeof viaFacts.score, 'number');
});

test('perfect score has no biggestDeduction; biggestDeduction is the largest lost', () => {
  const clean = scorePlan(facts({
    stepsTotal: 2,
    stepsDone: 2,
    chainScores: [100],
    planChanges: 0,
    sentBack: 0,
    msToFirstWorker: 1000,
    msTotal: 2000,
    generalPeakContext: 80_000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  }));
  assert.equal(clean.score, 100);
  assert.equal(clean.biggestDeduction, null);

  const failed = scorePlan(facts({
    stepsTotal: 4,
    stepsDone: 0,
    chainScores: [100],
    planChanges: 0,
    sentBack: 0,
    generalPeakContext: 50_000,
    baseline: { medianMsToFirstWorker: 1000, medianMsTotal: 2000, samplesToFirstWorker: 10, samplesTotal: 10 },
  }));
  // steps 0 on weight 30 is the largest loss among scorable dims.
  assert.equal(failed.biggestDeduction, 'steps');
  assert.ok(dim(failed, 'steps').lost > 0);
});
