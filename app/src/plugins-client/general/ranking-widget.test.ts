/**
 * The Ranking tile keeps the daemon's order, says "too little data" instead of
 * a figure, leaves out what was not measured, and shows the weekly averages.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '@/lib/i18n';
import '@/lib/i18n-test-locales';
import {
  parseEvaluationRanking,
  parseEvaluationTrend,
  shownBuckets,
  type EvaluationRanking,
  type EvaluationTrend,
  type RankingGroup,
} from './ranking-view';
import { RankingPanel } from './ranking-widget';

setLocale('en');

const WEEK = 7 * 24 * 60 * 60 * 1000;
const START = new Date(2026, 10, 24, 12).getTime();

function group(over: Partial<RankingGroup> = {}): RankingGroup {
  return {
    agentName: 'coder',
    model: 'model-a',
    evaluated: 12,
    averageScore: 81,
    withoutRework: { count: 9, of: 12 },
    averageDurationMs: 18 * 60_000,
    averageCostUsd: 0.4,
    tooLittleData: false,
    ...over,
  };
}

function ranking(builder: RankingGroup[], general: RankingGroup[] = [], over: Partial<EvaluationRanking> = {}): EvaluationRanking {
  return {
    enabled: true,
    trial: false,
    windowDays: 30,
    minEvaluated: 5,
    roles: [{ role: 'builder', groups: builder }, { role: 'reviewer', groups: [] }, { role: 'general', groups: general }],
    ...over,
  };
}

function trend(general: [evaluated: number, averageScore: number | null][]): EvaluationTrend {
  return {
    bucketDays: 7,
    roles: [
      { role: 'builder', buckets: [] },
      {
        role: 'general',
        buckets: general.map(([evaluated, averageScore], i) => ({
          from: START + i * WEEK, to: START + (i + 1) * WEEK, evaluated, averageScore,
        })),
      },
    ],
  };
}

function html(props: Parameters<typeof RankingPanel>[0]): string {
  return renderToStaticMarkup(React.createElement(RankingPanel, props));
}

test('no answer, switched off and nothing evaluated are one sentence each', () => {
  assert.match(html({ ranking: null, trend: null, failed: true }), /Ranking not available/);
  assert.equal(html({ ranking: null, trend: null, failed: false }), '');
  assert.match(html({ ranking: ranking([group()], [], { enabled: false }), trend: null, failed: false }), /Evaluation is switched off/);
  const empty = html({ ranking: ranking([]), trend: trend([[0, null]]), failed: false });
  assert.match(empty, /Nothing evaluated yet/);
  assert.doesNotMatch(empty, /Builder|General/);
});

test('a group shows its figures, in the order the daemon gave', () => {
  const text = html({ ranking: ranking([group(), group({ model: 'model-b', averageScore: 64 })]), trend: null, failed: false });
  assert.match(text, /Last 30 days/);
  assert.match(text, /Ø 81 points · good · 12 jobs/);
  assert.match(text, /Without rework: 9 of 12/);
  assert.match(text, /Whole run on average: 18 min/);
  assert.doesNotMatch(text, /\$|Cost/, 'no list price in an everyday view');
  assert.ok(text.indexOf('model-a') < text.indexOf('model-b'));
  assert.doesNotMatch(text, /Week by week/);
});

test('too little data replaces the figures', () => {
  const text = html({ ranking: ranking([group({ evaluated: 3, averageScore: 100, tooLittleData: true })]), trend: null, failed: false });
  assert.match(text, /3 jobs · too little data \(from 5\)/);
  assert.doesNotMatch(text, /100|Without rework|Whole run/);
});

test('what was not measured is left out or named, never zero', () => {
  const text = html({
    ranking: ranking(
      [group({ agentName: null, model: null, averageCostUsd: null })],
      [group({ agentName: 'general', model: null, withoutRework: null, averageDurationMs: null, averageCostUsd: null, evaluated: 6 })],
    ),
    trend: null,
    failed: false,
  });
  assert.match(text, /Unknown agent/);
  assert.equal(text.match(/Unknown model/g)?.length, 1, 'the General has no model to miss');
  assert.match(text, /6 plans/);
  assert.doesNotMatch(text, /Cost on average/);
});

test('the trend starts at the first week with an evaluation and keeps later gaps', () => {
  const text = html({ ranking: ranking([]), trend: trend([[0, null], [2, 60], [0, null], [1, 74]]), failed: false });
  assert.match(text, /Week by week/);
  assert.doesNotMatch(text, /From Nov 24/);
  assert.match(text, /From Dec 1/);
  assert.match(text, /Ø 60 points · 2 plans/);
  assert.match(text, /nothing evaluated/);
  assert.match(text, /Ø 74 points · 1 plan/);
  assert.equal(text.match(/width:/g)?.length, 2, 'a week without a score has no bar');
  assert.deepEqual(shownBuckets([]), []);
});

test('a body of another shape is refused', () => {
  const good = ranking([group()], [group({ withoutRework: null })]);
  assert.ok(parseEvaluationRanking(good));
  assert.equal(parseEvaluationRanking({ error: 'unauthorized' }), null);
  assert.equal(parseEvaluationRanking({ ...good, roles: [{ role: 'builder', groups: [{ agentName: 'x' }] }] }), null);
  assert.equal(parseEvaluationRanking({ ...good, roles: [{ role: 'judge', groups: [] }] }), null);
  assert.ok(parseEvaluationTrend(trend([[1, 60]])));
  assert.equal(parseEvaluationTrend({ bucketDays: 7, roles: [{ role: 'general', buckets: [{ from: 1 }] }] }), null);
  assert.equal(parseEvaluationTrend(null), null);
});

test('the proxies forward to the daemon routes', () => {
  const dir = join(process.cwd(), 'src', 'app', 'api', 'ui', 'evaluations');
  for (const name of ['ranking', 'trend']) {
    assert.ok(readFileSync(join(dir, name, 'route.ts'), 'utf8').includes(`proxyJson('GET', '/api/evaluations/${name}')`), name);
  }
});
