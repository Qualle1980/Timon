/**
 * Ranking and trend: groups per role, agent and model, a group with too little
 * data never above one with enough, the subject's end decides the window, only
 * the viewer's rows and rows without an owner, and nothing is written.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-evaluation-ranking-'));
await import('../tests/helpers/paid-license.js');

const { db } = await import('./db.js');
await import('./evaluation.js');
const { evaluationRanking, evaluationTrend } = await import('./evaluation-ranking.js');

const NOW = Date.UTC(2026, 11, 15, 12);
const DAY = 24 * 60 * 60 * 1000;

type Seed = {
  id?: string;
  revision?: number;
  role?: 'builder' | 'reviewer' | 'general';
  agent?: string | null;
  model?: string | null;
  score?: number | null;
  owner?: string | null;
  endedAt?: number | null;
  createdAt?: number;
  facts?: Record<string, unknown>;
};

function seed(s: Seed = {}): string {
  const id = s.id ?? randomUUID();
  const role = s.role ?? 'builder';
  const endedAt = s.endedAt === undefined ? NOW - DAY : s.endedAt;
  const facts = role === 'general'
    ? { msTotal: 600_000, generalCostUsd: null, endedAt, ...s.facts }
    : { reviewRounds: 1, failedRuns: 0, quotaDeaths: 0, durationMs: 60_000, costUsd: null, endedAt, ...s.facts };
  db.prepare(
    `INSERT INTO evaluations (id, subject_kind, subject_id, revision, role, agent_name, model, rubric_version, score,
       dimensions, facts, trigger, created_at, owner_user_id, digest)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, '[]', ?, 'sweep', ?, ?, 'x')`,
  ).run(
    randomUUID(),
    role === 'general' ? 'plan' : 'chain',
    id,
    s.revision ?? 1,
    role,
    s.agent === undefined ? 'coder' : s.agent,
    s.model === undefined ? 'model-a' : s.model,
    s.score === undefined ? 80 : s.score,
    JSON.stringify(facts),
    s.createdAt ?? NOW,
    s.owner === undefined ? 'me' : s.owner,
  );
  return id;
}

function times(n: number, s: Seed): void {
  for (let i = 0; i < n; i += 1) seed(s);
}

function groups(role: string, days?: number) {
  return evaluationRanking('me', days, NOW).roles.find((r) => r.role === role)!.groups;
}

beforeEach(() => { db.exec('DELETE FROM evaluations'); });

test('an empty store has the three roles and no figure', () => {
  const ranking = evaluationRanking('me', undefined, NOW);
  assert.deepEqual(ranking.roles, [
    { role: 'builder', groups: [] }, { role: 'reviewer', groups: [] }, { role: 'general', groups: [] },
  ]);
  assert.equal(ranking.windowDays, 30);
  assert.equal(ranking.trial, false);
  const trend = evaluationTrend('me', undefined, NOW);
  assert.equal(trend.roles[0]!.buckets.length, 8);
  assert.ok(trend.roles.every((r) => r.buckets.every((b) => b.evaluated === 0 && b.averageScore === null)));
});

test('a group with fewer than five subjects never stands above one with enough', () => {
  times(4, { model: 'lucky', score: 100 });
  times(5, { model: 'steady', score: 55 });
  times(6, { model: 'better', score: 70 });
  times(5, { model: 'better', agent: 'other', score: 70 });
  assert.deepEqual(
    groups('builder').map((g) => [g.agentName, g.model, g.evaluated, g.averageScore, g.tooLittleData]),
    [
      ['coder', 'better', 6, 70, false],
      ['other', 'better', 5, 70, false],
      ['coder', 'steady', 5, 55, false],
      ['coder', 'lucky', 4, 100, true],
    ],
  );
});

test('five subjects of which one has no score are still too little', () => {
  times(4, {});
  seed({ score: null });
  const [group] = groups('builder');
  assert.equal(group!.evaluated, 5);
  assert.equal(group!.averageScore, 80);
  assert.equal(group!.tooLittleData, true);
});

test('figures of a builder; what was not measured is null', () => {
  seed({ facts: { reviewRounds: 2, durationMs: 120_000, costUsd: 0.5 } });
  seed({ facts: { failedRuns: 1, quotaDeaths: 1 } });
  seed({ facts: { failedRuns: 1, durationMs: null } });
  const [group] = groups('builder');
  assert.deepEqual(group!.withoutRework, { count: 1, of: 3 }, 'a quota stop is no rework');
  assert.equal(group!.averageDurationMs, 90_000);
  assert.equal(group!.averageCostUsd, 0.5);
});

test("a reviewer gets no time, cost or rework of the job; the General has its plan's time", () => {
  seed({ role: 'reviewer', agent: 'checker', model: null, facts: { costUsd: 3 } });
  seed({ role: 'general', agent: 'general', model: null });
  const [reviewer] = groups('reviewer');
  assert.deepEqual(
    [reviewer!.model, reviewer!.withoutRework, reviewer!.averageDurationMs, reviewer!.averageCostUsd],
    [null, null, null, null],
  );
  const [general] = groups('general');
  assert.equal(general!.averageDurationMs, 600_000);
  assert.equal(general!.averageCostUsd, null);
  assert.equal(general!.withoutRework, null);
});

test("only the current revision, and only the viewer's rows and rows without an owner", () => {
  const id = seed({ score: 20 });
  seed({ id, revision: 2, score: 90 });
  seed({ owner: null, score: 70 });
  seed({ owner: 'someone-else', score: 0 });
  const [group] = groups('builder');
  assert.equal(group!.evaluated, 2);
  assert.equal(group!.averageScore, 80);
  const last = evaluationTrend('me', 1, NOW).roles[0]!.buckets[0]!;
  assert.deepEqual([last.evaluated, last.averageScore], [2, 80]);
});

test('the window follows the end of the subject, not the day it was scored', () => {
  seed({ endedAt: NOW - 10 * DAY, createdAt: NOW });
  seed({ endedAt: null, createdAt: NOW - DAY });
  assert.equal(groups('builder', 7)[0]!.evaluated, 1);
  assert.equal(groups('builder')[0]!.evaluated, 2);
});

test('the trend has one bucket per week, oldest first, each subject in exactly one', () => {
  seed({ endedAt: NOW, score: 90 });
  seed({ endedAt: NOW - 7 * DAY, score: 70 });
  seed({ endedAt: NOW - 7 * DAY - 1, score: 40 });
  seed({ endedAt: NOW - 21 * DAY - 1, score: 10 });
  seed({ role: 'general', score: 60 });
  const trend = evaluationTrend('me', 3, NOW);
  assert.equal(trend.bucketDays, 7);
  const [builder, , general] = trend.roles;
  assert.deepEqual(builder!.buckets.map((b) => [b.evaluated, b.averageScore]), [[0, null], [1, 40], [2, 80]]);
  assert.deepEqual(builder!.buckets.map((b) => b.to), [NOW - 14 * DAY, NOW - 7 * DAY, NOW]);
  assert.deepEqual(general!.buckets.map((b) => b.evaluated), [0, 0, 1]);
});

test('reading writes nothing', () => {
  seed();
  const changes = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const before = changes();
  evaluationRanking('me', 30, NOW);
  evaluationTrend('me', 8, NOW);
  assert.equal(changes(), before);
});
