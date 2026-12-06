/**
 * Worker duration ledger and end-time forecasts (Phase 5.3).
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-forecast-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi, generalStore } = await import('./db.js');
const {
  ensureMissionDurationSchema,
  forecastMissionEnd,
  medianDuration,
  MIN_HISTORY_SAMPLES,
  parseGeneralEstimateMs,
  recordMissionDuration,
  sizeClassFromLength,
  SIZE_M_MAX_CHARS,
  SIZE_S_MAX_CHARS,
  watchMissionDurations,
} = await import('./mission-forecast.js');

const owner = createTestAccount(dbApi, {
  email: 'forecast-owner@example.test',
  name: 'Forecast',
  passwordHash: 'x',
});

function countSamples(missionId?: string): number {
  if (missionId) {
    return (db.prepare(`SELECT COUNT(*) AS n FROM mission_duration_samples WHERE mission_id = ?`)
      .get(missionId) as { n: number }).n;
  }
  return (db.prepare(`SELECT COUNT(*) AS n FROM mission_duration_samples`).get() as { n: number }).n;
}

function seedCompletedWorker(opts: {
  agent?: string;
  brief?: string;
  type?: 'code' | 'review' | 'doc' | 'chore';
  durationMs: number;
  backend?: string;
  model?: string;
  endedAt?: number;
}): string {
  const missionId = randomUUID();
  const taskId = randomUUID();
  const endedAt = opts.endedAt ?? Date.now();
  const startedAt = endedAt - opts.durationMs;
  dbApi.createTask(taskId, 'forecast', opts.agent ?? 'fc.coder', {
    type: opts.type ?? 'code',
    project: 'forecast',
    ownerUserId: owner.id,
    description: opts.brief ?? 'Ship the change',
  });
  dbApi.createMission(missionId, opts.agent ?? 'fc.coder', opts.brief ?? 'Ship the change', undefined, owner.id);
  dbApi.setMissionLineage(missionId, { taskId });
  if (opts.backend !== undefined || opts.model !== undefined) {
    dbApi.setMissionLlmOverrides(missionId, opts.backend ?? null, opts.model ?? null);
  }
  // Force started_at / ended_at for a known duration.
  db.prepare(`UPDATE missions SET started_at = ?, status = 'completed', ended_at = ?, exit_code = 0 WHERE id = ?`)
    .run(startedAt, endedAt, missionId);
  dbApi.assignTaskMission(taskId, missionId);
  return missionId;
}

function runningWorker(opts: {
  agent?: string;
  brief?: string;
  type?: 'code' | 'review' | 'doc' | 'chore';
  startedAt?: number;
  backend?: string;
}): ReturnType<typeof dbApi.getMission> {
  const missionId = randomUUID();
  const taskId = randomUUID();
  const startedAt = opts.startedAt ?? Date.now() - 60_000;
  dbApi.createTask(taskId, 'forecast', opts.agent ?? 'fc.coder', {
    type: opts.type ?? 'code',
    project: 'forecast',
    ownerUserId: owner.id,
    description: opts.brief ?? 'Work in progress',
  });
  dbApi.createMission(missionId, opts.agent ?? 'fc.coder', opts.brief ?? 'Work in progress', undefined, owner.id);
  dbApi.setMissionLineage(missionId, { taskId });
  if (opts.backend) dbApi.setMissionLlmOverrides(missionId, opts.backend, null);
  db.prepare(`UPDATE missions SET started_at = ?, status = 'running', ended_at = NULL WHERE id = ?`)
    .run(startedAt, missionId);
  dbApi.assignTaskMission(taskId, missionId);
  const row = dbApi.getMission(missionId);
  assert.ok(row);
  return row;
}

test('size classes follow the brief length thresholds', () => {
  assert.equal(sizeClassFromLength(0), 'S');
  assert.equal(sizeClassFromLength(SIZE_S_MAX_CHARS), 'S');
  assert.equal(sizeClassFromLength(SIZE_S_MAX_CHARS + 1), 'M');
  assert.equal(sizeClassFromLength(SIZE_M_MAX_CHARS), 'M');
  assert.equal(sizeClassFromLength(SIZE_M_MAX_CHARS + 1), 'L');
});

test('median of an odd and even list', () => {
  assert.equal(medianDuration([]), null);
  assert.equal(medianDuration([10]), 10);
  assert.equal(medianDuration([10, 30, 20]), 20);
  assert.equal(medianDuration([10, 20, 30, 40]), 25);
});

test('parseGeneralEstimateMs reads minutes and hours from a General estimate line', () => {
  const label = 'Einsch\u00e4tzung';
  assert.equal(
    parseGeneralEstimateMs(`${label}: Teile: 1; ca. 45 Min; Recherche nein -> mit Workern, weil gross`),
    45 * 60_000,
  );
  assert.equal(parseGeneralEstimateMs('Estimate: about 1.5 hours'), Math.round(1.5 * 3_600_000));
  assert.equal(parseGeneralEstimateMs('ETA: ~30m'), 30 * 60_000);
  assert.equal(
    parseGeneralEstimateMs(`${label}: Teile: 2; ca. 5 Schritte; Recherche ja -> mit Workern`),
    null,
    'steps alone are not a duration',
  );
  assert.equal(parseGeneralEstimateMs('no estimate here'), null);
});

test('the duration table is created again without losing rows', () => {
  ensureMissionDurationSchema(db);
  const names = (db.prepare(`PRAGMA table_info(mission_duration_samples)`).all() as { name: string }[])
    .map((c) => c.name);
  for (const column of [
    'id', 'mission_id', 'task_type', 'backend', 'model', 'size_class',
    'duration_ms', 'ended_at', 'owner_user_id',
  ]) {
    assert.ok(names.includes(column), column);
  }
  const id = seedCompletedWorker({ durationMs: 1_000, brief: 'tiny' });
  assert.ok(recordMissionDuration(id));
  const before = countSamples();
  ensureMissionDurationSchema(db);
  assert.equal(countSamples(), before);
  assert.equal(countSamples(id), 1);
});

test('a successful worker mission is recorded once', () => {
  const id = seedCompletedWorker({
    durationMs: 12_000,
    type: 'code',
    backend: 'claude',
    model: 'sonnet',
    brief: 'x'.repeat(100),
  });
  const row = recordMissionDuration(id);
  assert.ok(row);
  assert.equal(row.mission_id, id);
  assert.equal(row.task_type, 'code');
  assert.equal(row.duration_ms, 12_000);
  assert.equal(row.size_class, 'S');
  assert.equal(row.backend, 'claude');
  assert.equal(row.model, 'sonnet');
  const again = recordMissionDuration(id);
  assert.equal(again?.id, row.id);
  assert.equal(countSamples(id), 1);
});

test('failed, terminated, wake and General missions are never recorded', () => {
  const failed = seedCompletedWorker({ durationMs: 5_000 });
  db.prepare(`UPDATE missions SET status = 'failed', exit_code = 1 WHERE id = ?`).run(failed);
  assert.equal(recordMissionDuration(failed), null);

  const terminated = seedCompletedWorker({ durationMs: 5_000 });
  db.prepare(`UPDATE missions SET status = 'terminated', exit_code = 0 WHERE id = ?`).run(terminated);
  assert.equal(recordMissionDuration(terminated), null);

  const wake = seedCompletedWorker({ durationMs: 5_000, agent: 'fc.wake' });
  db.prepare(`UPDATE missions SET source_channel = 'wake' WHERE id = ?`).run(wake);
  assert.equal(recordMissionDuration(wake), null);

  const generalId = randomUUID();
  dbApi.createMission(generalId, 'Jarvis', 'General turn', undefined, owner.id);
  db.prepare(`UPDATE missions SET status = 'completed', ended_at = ?, exit_code = 0 WHERE id = ?`)
    .run(Date.now(), generalId);
  generalStore.linkGeneralMission({ generalId: 'g-forecast', missionId: generalId, now: Date.now() });
  assert.equal(generalStore.isGeneralMission(generalId), true);
  assert.equal(recordMissionDuration(generalId), null);
});

test('fewer than 3 history samples yield no history forecast', () => {
  const type = 'doc' as const;
  db.prepare(`DELETE FROM mission_duration_samples WHERE task_type = ?`).run(type);
  const a = seedCompletedWorker({ durationMs: 11_000, type, brief: 'doc-a' });
  const b = seedCompletedWorker({ durationMs: 13_000, type, brief: 'doc-b' });
  recordMissionDuration(a);
  recordMissionDuration(b);
  const running = runningWorker({ type, brief: 'doc-running' });
  assert.equal(forecastMissionEnd(running!), null);
});

test('median of ≥3 type+size samples beats type-only and General estimate', () => {
  const type = 'review' as const;
  db.prepare(`DELETE FROM mission_duration_samples WHERE task_type = ?`).run(type);
  const short = 'r'; // size S
  const samples = [10 * 60_000, 20 * 60_000, 30 * 60_000];
  for (const durationMs of samples) {
    const id = seedCompletedWorker({ durationMs, type, brief: short });
    assert.ok(recordMissionDuration(id));
  }
  // Extra type-only of a different size must not pull the type+size median.
  const longBrief = 'L'.repeat(SIZE_M_MAX_CHARS + 10);
  const other = seedCompletedWorker({ durationMs: 90 * 60_000, type, brief: longBrief });
  assert.ok(recordMissionDuration(other));

  const startedAt = 1_700_000_000_000;
  const running = runningWorker({
    type,
    brief: `${short}\nEinsch\u00e4tzung: ca. 5 Min; should lose to history`,
    startedAt,
  });
  const forecast = forecastMissionEnd(running!);
  assert.ok(forecast);
  assert.equal(forecast.estimate_source, 'history');
  assert.equal(forecast.duration_ms, 20 * 60_000);
  assert.equal(forecast.estimated_end_at, startedAt + 20 * 60_000);
});

test('type-only median is used when type+size has fewer than 3 hits', () => {
  const type = 'chore' as const;
  db.prepare(`DELETE FROM mission_duration_samples WHERE task_type = ?`).run(type);
  // Three chores of mixed sizes → type-only path for a new size.
  for (const [durationMs, brief] of [
    [4 * 60_000, 'c1'],
    [6 * 60_000, 'c2'],
    [8 * 60_000, 'c3'],
  ] as const) {
    const id = seedCompletedWorker({ durationMs, type, brief });
    assert.ok(recordMissionDuration(id));
  }
  const startedAt = 1_700_000_100_000;
  const running = runningWorker({
    type,
    brief: 'X'.repeat(SIZE_S_MAX_CHARS + 50), // size M, only type matches
    startedAt,
  });
  const forecast = forecastMissionEnd(running!);
  assert.ok(forecast);
  assert.equal(forecast.estimate_source, 'history');
  assert.equal(forecast.duration_ms, 6 * 60_000);
  assert.equal(forecast.estimated_end_at, startedAt + 6 * 60_000);
});

test('General estimate is used when history is thin', () => {
  db.prepare(`DELETE FROM mission_duration_samples WHERE task_type = 'code'`).run();
  const startedAt = 1_700_000_200_000;
  const running = runningWorker({
    type: 'code',
    brief: 'Fix the tip\n\nEinsch\u00e4tzung: Teile: 1; ca. 25 Min; Recherche nein -> mit Workern, weil UI',
    startedAt,
  });
  const forecast = forecastMissionEnd(running!);
  assert.ok(forecast);
  assert.equal(forecast.estimate_source, 'general');
  assert.equal(forecast.duration_ms, 25 * 60_000);
  assert.equal(forecast.estimated_end_at, startedAt + 25 * 60_000);
});

test('wake and General running missions never get a forecast', () => {
  const wake = runningWorker({ brief: 'Einsch\u00e4tzung: ca. 10 Min' });
  db.prepare(`UPDATE missions SET source_channel = 'wake' WHERE id = ?`).run(wake!.id);
  const wakeRow = dbApi.getMission(wake!.id)!;
  assert.equal(forecastMissionEnd(wakeRow), null);

  const generalId = randomUUID();
  dbApi.createMission(generalId, 'Jarvis', 'Einsch\u00e4tzung: ca. 10 Min', undefined, owner.id);
  generalStore.linkGeneralMission({ generalId: 'g-forecast-run', missionId: generalId, now: Date.now() });
  const g = dbApi.getMission(generalId)!;
  assert.equal(forecastMissionEnd(g), null);
});

test('watchMissionDurations records on mission_complete completed', async () => {
  const { bus } = await import('./bus.js');
  const stop = watchMissionDurations();
  try {
    const id = seedCompletedWorker({ durationMs: 9_000, brief: 'watched' });
    assert.equal(countSamples(id), 0);
    bus.publish({ kind: 'mission_complete', missionId: id, status: 'completed', exitCode: 0 });
    assert.equal(countSamples(id), 1);
    bus.publish({ kind: 'mission_complete', missionId: id, status: 'failed', exitCode: 1 });
    assert.equal(countSamples(id), 1);
  } finally {
    stop();
  }
});

test('MIN_HISTORY_SAMPLES is 3', () => {
  assert.equal(MIN_HISTORY_SAMPLES, 3);
});
