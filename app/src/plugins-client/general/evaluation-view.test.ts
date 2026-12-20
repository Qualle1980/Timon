/**
 * Evaluation tile helpers: the parsers refuse a body that is not the daemon's
 * shape, and every sentence is built from recorded figures only.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setLocale, t } from '@/lib/i18n';
import '@/lib/i18n-test-locales';
import {
  agreementPercent,
  deductionSentence,
  dimensionLines,
  dimensionScoreText,
  durationText,
  parseEvaluationDetail,
  parseEvaluationSummary,
  scoreWordOf,
  scoreWordText,
  type Dimension,
  type EvaluationListItem,
  type EvaluationSummary,
} from './evaluation-view';

setLocale('en');

function item(over: Partial<EvaluationListItem> = {}): EvaluationListItem {
  return {
    subjectKind: 'chain',
    subjectId: 'root-1',
    revision: 1,
    role: 'builder',
    title: 'Add the export button',
    agentName: 'builder-1',
    project: 'demo',
    score: 72,
    word: 'medium',
    biggestDeduction: 'rework',
    deductionDetail: { rounds: 2 },
    createdAt: 1,
    ...over,
  };
}

function summary(over: Partial<EvaluationSummary> = {}): EvaluationSummary {
  return {
    enabled: true,
    trial: false,
    windowDays: 7,
    averageScore: 78,
    evaluated: 23,
    withoutRework: { count: 15, of: 23 },
    ciFirstGreen: { count: 9, of: 12 },
    personCorrections: 4,
    agreementRate: 0.82,
    recent: [item()],
    chainIntact: true,
    ...over,
  };
}

function dimension(over: Partial<Dimension>): Dimension {
  return { key: 'outcome', weight: 30, score: 100, lost: 0, detail: {}, ...over };
}

test('a summary of the daemon shape is read, anything else is refused', () => {
  assert.deepEqual(parseEvaluationSummary(summary()), summary());
  assert.equal(parseEvaluationSummary(null), null);
  assert.equal(parseEvaluationSummary({ error: 'not found' }), null);
  assert.equal(parseEvaluationSummary({ ...summary(), recent: [{ subjectId: 'x' }] }), null);
  assert.equal(parseEvaluationSummary({ ...summary(), recent: [item({ biggestDeduction: 'luck' as never })] }), null);
  assert.equal(parseEvaluationSummary({ ...summary(), withoutRework: 3 }), null);
});

test('a detail needs its item, scored dimensions and the judged flag', () => {
  const body = { item: item(), dimensions: [dimension({})], facts: { reviewRounds: 2 }, judged: false };
  assert.ok(parseEvaluationDetail(body));
  assert.equal(parseEvaluationDetail({ ...body, judged: 'no' }), null);
  assert.equal(parseEvaluationDetail({ ...body, dimensions: [{ key: 'outcome' }] }), null);
  assert.equal(parseEvaluationDetail({ ...body, facts: null }), null);
});

test('score words follow the daemon thresholds', () => {
  assert.equal(scoreWordOf(80), 'good');
  assert.equal(scoreWordOf(79), 'medium');
  assert.equal(scoreWordOf(60), 'medium');
  assert.equal(scoreWordOf(59), 'weak');
  assert.equal(scoreWordOf(null), null);
  assert.equal(scoreWordText('weak', 95), 'weak', 'the daemon word wins');
  assert.equal(scoreWordText(null, 85), 'good');
  assert.equal(scoreWordText(null, null), null);
});

test('the biggest deduction is one sentence from its figures', () => {
  assert.equal(deductionSentence('rework', { rounds: 2 }), 'Biggest deduction: 2 review rounds');
  assert.equal(deductionSentence('rework', { rounds: 1, failedRuns: 1 }), 'Biggest deduction: 1 failed run');
  assert.equal(deductionSentence('ci', { first: 'failure', last: 'failure' }), 'Biggest deduction: CI red at the end');
  assert.equal(deductionSentence('ci', { first: 'failure', last: 'success' }), 'Biggest deduction: CI red first, then green');
  assert.equal(deductionSentence('corrections', { corrections: 1 }), 'Biggest deduction: 1 correction from you');
  assert.equal(
    deductionSentence('speed', { ratio: 2.3, durationMs: 41 * 60_000, medianMs: 18 * 60_000 }),
    'Biggest deduction: whole run 41 min, usually 18 min',
  );
  assert.equal(deductionSentence('outcome', { outcome: 'failed' }), 'Biggest deduction: job failed');
  assert.equal(deductionSentence(null, { rounds: 2 }), null, 'nothing lost, no sentence');
});

test('without a figure the dimension name stands in, nothing is made up', () => {
  assert.equal(deductionSentence('speed', {}), 'Biggest deduction: Speed (whole run)');
  assert.equal(deductionSentence('cost', null), 'Biggest deduction: Cost');
  assert.equal(deductionSentence('rework', { rounds: 'many' }), 'Biggest deduction: Rework');
});

test('dimension lines show the measured figures', () => {
  assert.deepEqual(dimensionLines(dimension({ key: 'rework', detail: { rounds: 3 } })), ['Review rounds: 3']);
  assert.deepEqual(
    dimensionLines(dimension({ key: 'speed', detail: { durationMs: 41 * 60_000, medianMs: 18 * 60_000, samples: 12 } })),
    ['Whole run: 41 min, usually 18 min', 'Compared runs: 12'],
  );
  assert.deepEqual(
    dimensionLines(dimension({ key: 'ci', detail: { first: 'failure', last: 'success', redRounds: 1 } })),
    ['CI first red, at the end green', 'Red rounds: 1'],
  );
  assert.deepEqual(dimensionLines(dimension({ key: 'cost', detail: { costUsd: 0.4, medianUsd: 0.2 } })), ['Consumption: 200% of the usual']);
  assert.deepEqual(dimensionLines(dimension({ key: 'cost', detail: { costUsd: 0.4 } })), [], 'no figure without the usual one');
  assert.equal(deductionSentence('cost', { costUsd: 0.3, medianUsd: 0.2 }), 'Biggest deduction: consumption 150% of the usual');
  assert.deepEqual(dimensionLines(dimension({ key: 'outcome', detail: { outcome: 'merged' } })), ['Result: merged']);
  assert.deepEqual(dimensionLines(dimension({ key: 'verdictHeld', detail: { verdict: 'pass' } })), ['First review: passed']);
});

test('the facts complete a figure the detail lacks, and quota stops are shown apart', () => {
  const lines = dimensionLines(
    dimension({ key: 'rework', detail: {} }),
    { reviewRounds: 2, failedRuns: 1, quotaDeaths: 1 },
  );
  assert.deepEqual(lines, ['Review rounds: 2', 'Failed runs: 1', 'Stopped by quota (not counted): 1']);
  assert.deepEqual(dimensionLines(dimension({ key: 'speed', detail: {} })), [], 'no figure, no line');
});

test('points, weight, durations and the agreement share', () => {
  assert.equal(dimensionScoreText(dimension({ score: 39.6, weight: 25 })), '40 points, weight 25');
  assert.equal(dimensionScoreText(dimension({ score: null, weight: 15 })), 'Not scorable, weight 15');
  assert.equal(durationText(42_000), '42 s');
  assert.equal(durationText(41 * 60_000), '41 min');
  assert.equal(durationText(135 * 60_000), '2 h 15 min');
  assert.equal(agreementPercent(0.82), 82);
  assert.equal(agreementPercent(1.4), 100);
});

test('German wording of the plan', () => {
  setLocale('de');
  try {
    assert.equal(deductionSentence('rework', { rounds: 2 }), 'Größter Abzug: 2 Review-Runden'); // french-ok: the German locale under test
    assert.deepEqual(dimensionLines(dimension({ key: 'rework', detail: { rounds: 3 } })), ['Review-Runden: 3']);
    assert.deepEqual(
      dimensionLines(dimension({ key: 'speed', detail: { durationMs: 41 * 60_000, medianMs: 18 * 60_000 } })),
      ['Dauer ganzer Lauf: 41 min, üblich 18 min'], // french-ok: the German locale under test
    );
  } finally {
    setLocale('en');
  }
});

test('the detail names the daemon rubric writes are all read', () => {
  // The exact `detail` shapes of orchestrator/src/evaluation-rubric.ts (v1).
  assert.equal(
    deductionSentence('corrections', { personCorrections: 2 }),
    deductionSentence('corrections', { corrections: 2 }),
  );
  assert.deepEqual(
    dimensionLines(dimension({ key: 'cost', detail: { ratio: 2, costUsd: 1.2, medianCostUsd: 0.6, samples: 9 } })),
    dimensionLines(dimension({ key: 'cost', detail: { costUsd: 1.2, medianUsd: 0.6 } })),
  );
  assert.deepEqual(
    dimensionLines(dimension({ key: 'verdictHeld', detail: { firstReview: 'pass', personCorrections: 0, ciFirst: 'failure', ciLast: 'success', redRounds: 1 } })),
    dimensionLines(dimension({ key: 'verdictHeld', detail: { verdict: 'pass' } })),
  );
  assert.ok(dimensionLines(dimension({ key: 'ci', detail: { redRounds: 1, first: 'failure', last: 'success' } })).length === 2);
  assert.ok(dimensionLines(dimension({ key: 'speed', detail: { ratio: 1.5, durationMs: 90_000, medianMs: 60_000, samples: 7 } })).length === 2);
});

test('the last review is a line of its own, and its deduction names the criteria or the refusal', () => {
  const detail = { verdict: 'changes_requested', criteriaMet: 1, criteriaTotal: 3 };
  setLocale('en');
  assert.deepEqual(dimensionLines(dimension({ key: 'review', detail })), [
    `Last review: ${t('cockpit.evaluation.review.changes_requested')}`, 'Acceptance criteria met: 1 of 3',
  ]);
  assert.match(deductionSentence('review', detail)!, /1 of 3/);
  assert.match(deductionSentence('review', { verdict: 'changes_requested' })!, /still asked for changes/);
});
