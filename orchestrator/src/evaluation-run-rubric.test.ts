/**
 * Pure scoring of one General run. No database.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  scoreRun,
  scoreRunDimensions,
  type RunFacts,
} from './evaluation-run-rubric.js';

function facts(over: Partial<RunFacts> = {}): RunFacts {
  return {
    missionId: 'm1',
    title: 'Build the app',
    project: 'demo',
    ownerUserId: 'u1',
    agent: 'general',
    startedAt: 1_000,
    endedAt: 1_000 + 60 * 60_000,
    durationMs: 60 * 60_000,
    helpersByRole: { helfer: 3, leser: 1 },
    helperCalls: 4,
    failedHelpers: 0,
    minutesIdle: 10,
    minutesOne: 30,
    minutesTwo: 15,
    minutesMany: 5,
    msToFirstBuilder: 5 * 60_000,
    personMessages: 2,
    toolErrors: 0,
    costUsd: 1.5,
    peakContext: 80_000,
    baseline: {
      medianMsToFirstBuilder: 5 * 60_000,
      samplesToFirstBuilder: 10,
      medianMsTotal: 60 * 60_000,
      samplesTotal: 10,
    },
    ...over,
  };
}

function dim(role: ReturnType<typeof scoreRun>, key: string) {
  return role.dimensions.find((d) => d.key === key)!;
}

test('a clean run scores near 100 on every scorable dimension', () => {
  const role = scoreRun(facts());
  assert.equal(role.role, 'general');
  assert.ok(role.score !== null && role.score >= 90, `score ${role.score}`);
  assert.equal(dim(role, 'helpers').score, 100);
  assert.equal(dim(role, 'toolErrors').score, 100);
  assert.equal(dim(role, 'context').score, 100);
});

test('helpers: failed share lowers the score; no helpers is not scorable', () => {
  assert.equal(dim(scoreRun(facts({ helperCalls: 4, failedHelpers: 0 })), 'helpers').score, 100);
  assert.equal(dim(scoreRun(facts({ helperCalls: 4, failedHelpers: 2 })), 'helpers').score, 50);
  assert.equal(dim(scoreRun(facts({ helperCalls: 4, failedHelpers: 4 })), 'helpers').score, 0);
  const empty = dim(scoreRun(facts({ helperCalls: 0, failedHelpers: 0 })), 'helpers');
  assert.equal(empty.score, null);
});

test('concurrency: busy share of the minutes', () => {
  assert.equal(dim(scoreRun(facts({
    minutesIdle: 0, minutesOne: 40, minutesTwo: 10, minutesMany: 10,
  })), 'concurrency').score, 100);
  assert.equal(dim(scoreRun(facts({
    minutesIdle: 50, minutesOne: 50, minutesTwo: 0, minutesMany: 0,
  })), 'concurrency').score, 50);
  const unknown = dim(scoreRun(facts({
    minutesIdle: null, minutesOne: null, minutesTwo: null, minutesMany: null,
  })), 'concurrency');
  assert.equal(unknown.score, null);
});

test('runSpeed: whole duration against the baseline, left out below five samples', () => {
  const atOne = dim(scoreRun(facts({
    msToFirstBuilder: 5 * 60_000,
    durationMs: 60 * 60_000,
  })), 'runSpeed');
  assert.equal(atOne.score, 100);

  const slow = dim(scoreRun(facts({
    msToFirstBuilder: 15 * 60_000,
    durationMs: 180 * 60_000,
    baseline: {
      medianMsToFirstBuilder: 5 * 60_000,
      samplesToFirstBuilder: 10,
      medianMsTotal: 60 * 60_000,
      samplesTotal: 10,
    },
  })), 'runSpeed');
  assert.equal(slow.score, 0);

  // Waiting with the first builder (a plan came first) costs nothing; it stays a shown figure.
  const planned = dim(scoreRun(facts({
    msToFirstBuilder: 45 * 60_000,
    durationMs: 60 * 60_000,
    baseline: {
      medianMsToFirstBuilder: 5 * 60_000,
      samplesToFirstBuilder: 10,
      medianMsTotal: 60 * 60_000,
      samplesTotal: 10,
    },
  })), 'runSpeed');
  assert.equal(planned.score, 100);
  assert.equal(planned.detail.msToFirstBuilder, 45 * 60_000);

  const under = dim(scoreRun(facts({
    baseline: {
      medianMsToFirstBuilder: 5 * 60_000,
      samplesToFirstBuilder: 4,
      medianMsTotal: 60 * 60_000,
      samplesTotal: 4,
    },
  })), 'runSpeed');
  assert.equal(under.score, null);
});

test('context: full at 100k, zero at 200k, linear between', () => {
  assert.equal(dim(scoreRun(facts({ peakContext: 100_000 })), 'context').score, 100);
  assert.equal(dim(scoreRun(facts({ peakContext: 150_000 })), 'context').score, 50);
  assert.equal(dim(scoreRun(facts({ peakContext: 200_000 })), 'context').score, 0);
  assert.equal(dim(scoreRun(facts({ peakContext: null })), 'context').score, null);
});

test('toolErrors: zero is full, more steps down; missing is not scorable', () => {
  assert.equal(dim(scoreRun(facts({ toolErrors: 0 })), 'toolErrors').score, 100);
  assert.equal(dim(scoreRun(facts({ toolErrors: 1 })), 'toolErrors').score, 60);
  assert.equal(dim(scoreRun(facts({ toolErrors: 2 })), 'toolErrors').score, 30);
  assert.equal(dim(scoreRun(facts({ toolErrors: 3 })), 'toolErrors').score, 0);
  assert.equal(dim(scoreRun(facts({ toolErrors: null })), 'toolErrors').score, null);
});

test('a missing figure leaves its dimension out and scales the others', () => {
  const role = scoreRun(facts({
    peakContext: null,
    toolErrors: null,
    minutesIdle: null,
    minutesOne: null,
    minutesTwo: null,
    minutesMany: null,
    baseline: {
      medianMsToFirstBuilder: null,
      samplesToFirstBuilder: 0,
      medianMsTotal: null,
      samplesTotal: 0,
    },
  }));
  assert.equal(dim(role, 'context').score, null);
  assert.equal(dim(role, 'toolErrors').score, null);
  assert.equal(dim(role, 'concurrency').score, null);
  assert.equal(dim(role, 'runSpeed').score, null);
  assert.equal(dim(role, 'helpers').score, 100);
  assert.equal(role.score, 100);
});

test('nothing scorable yields a null total', () => {
  const empty = scoreRunDimensions([
    { key: 'helpers', weight: 30, score: null, detail: {} },
    { key: 'concurrency', weight: 20, score: null, detail: {} },
  ]);
  assert.equal(empty.score, null);
  assert.equal(empty.biggestDeduction, null);
});

test('a model failure caps the run at 59', () => {
  const clean = scoreRun(facts());
  assert.ok(clean.score! > 59);
  const failed = scoreRun(facts(), { outcome: 'failure', criteriaMet: null, criteriaTotal: null });
  assert.equal(failed.score, 59);
  assert.ok(dim(failed, 'judgement').score === 0);
});

test('a model success adds the judgement dimension without capping', () => {
  const plain = scoreRun(facts());
  const judged = scoreRun(facts(), { outcome: 'success', criteriaMet: null, criteriaTotal: null });
  assert.equal(dim(judged, 'judgement').score, 100);
  assert.ok(judged.score! >= plain.score! - 5);
});
