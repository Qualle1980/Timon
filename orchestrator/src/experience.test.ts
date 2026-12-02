/**
 * Experience ledger: one row per ended task run, read back for the General.
 * Temporary TIMON_HOME, tasks and missions only through dbApi.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DbViewer, TaskType } from './db.js';
import type { ExperienceRow } from './experience.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-experience-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi, ensureTaskExperienceSchema } = await import('./db.js');
const { listExperience, recordTaskExperience, summarizeExperience, watchTaskExperience } = await import('./experience.js');

const ada = createTestAccount(dbApi, { email: 'ada-experience@example.test', name: 'Ada', passwordHash: 'x' });
const bob = createTestAccount(dbApi, { email: 'bob-experience@example.test', name: 'Bob', passwordHash: 'x' });
const adaView: DbViewer = { id: ada.id, isSuperadmin: false, permissions: [] };
const bobView: DbViewer = { id: bob.id, isSuperadmin: false, permissions: [] };

function countRuns(taskId: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM task_experience WHERE task_id = ?`).get(taskId) as { n: number }).n;
}

type Close = 'done' | 'blocked' | 'failed' | 'cancelled';

function closeTask(opts: {
  project: string;
  ownerId: string | null;
  agent?: string;
  type?: TaskType;
  close: Close;
  /** One entry per mission, oldest first. The last mission is the run. null = unknown cost. */
  costs?: Array<number | null>;
  backend?: string | null;
  model?: string | null;
  taskBackend?: string | null;
  taskModel?: string | null;
  durationMs?: number;
}): { taskId: string; row: ExperienceRow } {
  const taskId = randomUUID();
  dbApi.createTask(taskId, opts.project, opts.agent ?? 'exp.coder', {
    type: opts.type ?? 'code',
    project: opts.project,
    ownerUserId: opts.ownerId,
    backendOverride: opts.taskBackend ?? null,
    modelOverride: opts.taskModel ?? null,
  });
  const costs = opts.costs ?? [null];
  let lastMission: string | null = null;
  for (const cost of costs) {
    const missionId = randomUUID();
    dbApi.createMission(missionId, opts.agent ?? 'exp.coder', opts.project, undefined, opts.ownerId);
    dbApi.setMissionLineage(missionId, { taskId });
    if (opts.backend !== undefined || opts.model !== undefined) {
      dbApi.setMissionLlmOverrides(missionId, opts.backend ?? null, opts.model ?? null);
    }
    if (typeof cost === 'number') dbApi.updateMissionUsage(missionId, cost, null, null);
    lastMission = missionId;
  }
  if (lastMission) dbApi.assignTaskMission(taskId, lastMission);
  if (opts.close === 'done') dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'closed' });
  else if (opts.close === 'blocked') dbApi.updateTaskStatus(taskId, 'BLOCKED', { blockedReason: 'need a decision' });
  else if (opts.close === 'failed') dbApi.setTaskInterrupted(taskId, 'permission_denied', 'permission denied on a tool');
  else dbApi.setTaskInterrupted(taskId, 'user_stop', 'stopped by hand');
  const started = dbApi.getTask(taskId)?.started_at ?? null;
  const now = started != null && opts.durationMs != null ? started + opts.durationMs : Date.now();
  const row = recordTaskExperience(taskId, now);
  assert.ok(row, `${opts.project} should record a terminal ${opts.close}`);
  return { taskId, row };
}

test('the ledger table is created again without losing rows', () => {
  ensureTaskExperienceSchema(db);
  const names = (db.prepare(`PRAGMA table_info(task_experience)`).all() as { name: string }[]).map((c) => c.name);
  for (const column of [
    'id', 'task_id', 'mission_id', 'task_type', 'project', 'agent_name', 'backend', 'model',
    'outcome', 'retries', 'duration_ms', 'cost_usd', 'ended_at', 'owner_user_id',
  ]) {
    assert.ok(names.includes(column), column);
  }
  const indexes = db.prepare(
    `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_experience'`,
  ).all() as { name: string; sql: string }[];
  const byName = new Map(indexes.map((index) => [index.name, index.sql]));
  assert.match(byName.get('idx_task_experience_run') ?? '', /IFNULL\(mission_id/);
  assert.match(byName.get('idx_task_experience_type_ended') ?? '', /task_type/);
  assert.match(byName.get('idx_task_experience_type_ended') ?? '', /ended_at/);

  const { taskId } = closeTask({ project: 'schema', ownerId: ada.id, close: 'done', costs: [1] });
  ensureTaskExperienceSchema(db);
  assert.equal(countRuns(taskId), 1);
});

test('one row per end, and a second call returns that row', () => {
  const { taskId, row } = closeTask({
    project: 'once', ownerId: ada.id, close: 'done', costs: [1], durationMs: 1500,
    backend: 'claude', model: 'sonnet',
  });
  const again = recordTaskExperience(taskId, row.ended_at + 50);
  assert.equal(again?.id, row.id);
  assert.equal(countRuns(taskId), 1);
  assert.equal(row.outcome, 'done');
  assert.equal(row.retries, 0);
  assert.equal(row.duration_ms, 1500);
  assert.equal(row.backend, 'claude');
  assert.equal(row.model, 'sonnet');
  assert.equal(row.agent_name, 'exp.coder');
  assert.equal(row.task_type, 'code');
  assert.equal(row.owner_user_id, ada.id);
  assert.equal(again?.ended_at, row.ended_at);
});

test('a missing task and a task that is not terminal record nothing', () => {
  assert.equal(recordTaskExperience(randomUUID()), null);

  const pending = randomUUID();
  dbApi.createTask(pending, 'pending', 'exp.coder', { type: 'chore', project: 'open', ownerUserId: ada.id });
  assert.equal(recordTaskExperience(pending), null);
  assert.equal(countRuns(pending), 0);

  const running = randomUUID();
  dbApi.createTask(running, 'running', 'exp.coder', { type: 'chore', project: 'open', ownerUserId: ada.id });
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'exp.coder', 'still going', undefined, ada.id);
  dbApi.setMissionLineage(missionId, { taskId: running });
  dbApi.assignTaskMission(running, missionId);
  dbApi.finishMission(missionId, 'failed', 1, 'crash');
  assert.equal(dbApi.getTask(running)?.status, 'IN_PROGRESS');
  assert.equal(recordTaskExperience(running), null);
  assert.equal(countRuns(running), 0);
});

test('a failed task and a cancelled task keep that outcome', () => {
  const failed = closeTask({ project: 'failed', ownerId: ada.id, close: 'failed', costs: [null] });
  assert.equal(dbApi.getTask(failed.taskId)?.status, 'BLOCKED');
  assert.equal(dbApi.getTask(failed.taskId)?.interrupted_reason, 'permission_denied');
  assert.equal(failed.row.outcome, 'failed');

  const cancelled = closeTask({ project: 'cancelled', ownerId: ada.id, close: 'cancelled', costs: [null] });
  assert.equal(dbApi.getTask(cancelled.taskId)?.interrupted_reason, 'user_stop');
  assert.equal(cancelled.row.outcome, 'cancelled');

  const stopped = randomUUID();
  dbApi.createTask(stopped, 'stopped', 'exp.coder', { type: 'chore', project: 'stopped', ownerUserId: ada.id });
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'exp.coder', 'cut', undefined, ada.id);
  dbApi.setMissionLineage(missionId, { taskId: stopped });
  dbApi.assignTaskMission(stopped, missionId);
  assert.equal(dbApi.setTaskInterrupted(stopped, 'stopped', 'turn stopped by hand'), 'blocked');
  assert.equal(recordTaskExperience(stopped)?.outcome, 'cancelled');

  const blocked = closeTask({ project: 'blocked', ownerId: ada.id, close: 'blocked', costs: [null] });
  assert.equal(dbApi.getTask(blocked.taskId)?.interrupted_reason, null);
  assert.equal(blocked.row.outcome, 'blocked');
});

test('a re-dispatch writes a second row and counts the new mission as a retry', () => {
  const first = closeTask({ project: 'retry', ownerId: ada.id, close: 'done', costs: [1], durationMs: 100 });
  assert.equal(first.row.retries, 0);
  assert.equal(first.row.cost_usd, 1);

  const missionId = randomUUID();
  dbApi.createMission(missionId, 'exp.coder', 'second run', undefined, ada.id);
  dbApi.setMissionLineage(missionId, { taskId: first.taskId });
  dbApi.updateMissionUsage(missionId, 4, null, null);
  dbApi.assignTaskMission(first.taskId, missionId);
  dbApi.updateTaskStatus(first.taskId, 'DONE', { doneComment: 'second close' });
  const started = dbApi.getTask(first.taskId)?.started_at;
  assert.equal(typeof started, 'number');
  const second = recordTaskExperience(first.taskId, (started as number) + 500);
  assert.ok(second);
  assert.notEqual(second.id, first.row.id);
  assert.equal(second.mission_id, missionId);
  assert.equal(second.retries, 1);
  assert.equal(second.outcome, 'done');
  // The first mission's cost stays on the first row.
  assert.equal(second.cost_usd, 4);
  assert.equal(countRuns(first.taskId), 2);
  assert.equal(recordTaskExperience(first.taskId, second.ended_at)?.id, second.id);
  assert.equal(countRuns(first.taskId), 2);
});

test('a system requeue counts even when no extra mission was linked', () => {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'requeue', 'exp.coder', { type: 'code', project: 'requeue', ownerUserId: ada.id });
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'exp.coder', 'died', undefined, ada.id);
  dbApi.setMissionLineage(missionId, { taskId });
  dbApi.assignTaskMission(taskId, missionId);
  assert.equal(dbApi.setTaskInterrupted(taskId, 'crash', 'process died'), 'requeued');
  assert.equal(dbApi.getTask(taskId)?.status, 'PENDING');
  assert.equal(dbApi.getTask(taskId)?.requeue_count, 1);
  dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'closed after the requeue' });
  const row = recordTaskExperience(taskId);
  assert.equal(row?.outcome, 'done');
  assert.equal(row?.retries, 1);
  assert.equal(row?.mission_id, null);
});

test('unknown cost stays null, a known zero stays zero, known costs are summed', () => {
  const unknown = closeTask({ project: 'cost-null', ownerId: ada.id, close: 'done', costs: [null] });
  assert.equal(unknown.row.cost_usd, null);

  const zero = closeTask({ project: 'cost-zero', ownerId: ada.id, close: 'done', costs: [0] });
  assert.equal(zero.row.cost_usd, 0);

  const summed = closeTask({ project: 'cost-sum', ownerId: ada.id, close: 'done', costs: [1, 2], durationMs: 50 });
  assert.equal(summed.row.cost_usd, 3);

  const mixed = closeTask({ project: 'cost-mixed', ownerId: ada.id, close: 'done', costs: [1, null] });
  assert.equal(mixed.row.cost_usd, null);

  const fromTask = closeTask({
    project: 'cost-backend', ownerId: ada.id, close: 'done', costs: [null],
    taskBackend: 'grok', taskModel: 'grok-4',
  });
  assert.equal(fromTask.row.backend, 'grok');
  assert.equal(fromTask.row.model, 'grok-4');

  const bare = closeTask({ project: 'cost-bare', ownerId: ada.id, close: 'done', costs: [null] });
  assert.equal(bare.row.backend, null);
  assert.equal(bare.row.model, null);
});

test('summary numbers match the rows, and a group with no cost stays null', () => {
  closeTask({
    project: 'summary', ownerId: ada.id, close: 'done', costs: [1], durationMs: 100,
    backend: 'claude', model: 'sonnet',
  });
  closeTask({
    project: 'summary', ownerId: ada.id, close: 'done', costs: [3], durationMs: 300,
    backend: 'claude', model: 'sonnet',
  });
  // No mission: duration stays null, and permission_denied counts one system death.
  const failedId = randomUUID();
  dbApi.createTask(failedId, 'summary failed', 'exp.coder', {
    type: 'code', project: 'summary', ownerUserId: ada.id,
    backendOverride: 'claude', modelOverride: 'sonnet',
  });
  assert.equal(dbApi.setTaskInterrupted(failedId, 'permission_denied', 'permission denied on a tool'), 'blocked');
  const failed = recordTaskExperience(failedId, 5_000);
  assert.equal(failed?.outcome, 'failed');
  assert.equal(failed?.duration_ms, null);
  assert.equal(failed?.cost_usd, null);
  assert.equal(failed?.retries, 1);

  const quiet = randomUUID();
  dbApi.createTask(quiet, 'summary cancel', 'exp.writer', {
    type: 'doc', project: 'summary', ownerUserId: ada.id,
  });
  assert.equal(dbApi.setTaskInterrupted(quiet, 'user_stop', 'stopped by hand'), 'blocked');
  assert.equal(recordTaskExperience(quiet, 6_000)?.outcome, 'cancelled');

  const held = randomUUID();
  dbApi.createTask(held, 'summary block', 'exp.writer', {
    type: 'doc', project: 'summary', ownerUserId: ada.id,
  });
  dbApi.updateTaskStatus(held, 'BLOCKED', { blockedReason: 'need a decision' });
  assert.equal(recordTaskExperience(held, 7_000)?.outcome, 'blocked');

  const groups = summarizeExperience({ project: 'summary' });
  const code = groups.find((g) => g.task_type === 'code' && g.agent_name === 'exp.coder');
  assert.ok(code);
  assert.equal(code.backend, 'claude');
  assert.equal(code.model, 'sonnet');
  assert.equal(code.runs, 3);
  assert.equal(code.done, 2);
  assert.equal(code.failed, 1);
  assert.equal(code.cancelled, 0);
  assert.equal(code.blocked, 0);
  assert.equal(code.success_rate, 2 / 3);
  assert.equal(code.median_duration_ms, 200);
  assert.equal(code.total_cost_usd, 4);
  assert.equal(code.average_cost_usd, 2);
  assert.equal(code.average_retries, 1 / 3);

  const docs = groups.find((g) => g.task_type === 'doc' && g.agent_name === 'exp.writer');
  assert.ok(docs);
  assert.equal(docs.runs, 2);
  assert.equal(docs.done, 0);
  assert.equal(docs.cancelled, 1);
  assert.equal(docs.blocked, 1);
  assert.equal(docs.success_rate, 0);
  assert.equal(docs.median_duration_ms, null);
  assert.equal(docs.total_cost_usd, null);
  assert.equal(docs.average_cost_usd, null);
  assert.equal(docs.average_retries, 0);
  assert.equal(docs.backend, null);
  assert.equal(docs.model, null);
});

test('a viewer sees only their own rows', () => {
  closeTask({ project: 'owners', ownerId: ada.id, close: 'done', costs: [1], backend: 'claude', model: 'sonnet' });
  closeTask({ project: 'owners', ownerId: bob.id, close: 'done', costs: [9], agent: 'exp.other', backend: 'grok', model: 'grok-4' });
  const system = randomUUID();
  dbApi.createTask(system, 'system', 'exp.coder', { type: 'chore', project: 'owners', ownerUserId: null });
  dbApi.updateTaskStatus(system, 'DONE', { doneComment: 'system close' });
  assert.equal(recordTaskExperience(system, 8_000)?.owner_user_id, null);

  const adaRows = listExperience({ project: 'owners' }, adaView);
  assert.deepEqual(adaRows.map((row) => row.owner_user_id), [ada.id]);
  const bobRows = listExperience({ project: 'owners' }, bobView);
  assert.deepEqual(bobRows.map((row) => row.owner_user_id), [bob.id]);

  const all = listExperience({ project: 'owners' });
  assert.equal(all.length, 3);
  const asAdmin = listExperience({ project: 'owners' }, { id: ada.id, isSuperadmin: true });
  assert.equal(asAdmin.length, 3);

  const adaSummary = summarizeExperience({ project: 'owners' }, adaView);
  assert.equal(adaSummary.length, 1);
  assert.equal(adaSummary[0]?.runs, 1);
  assert.equal(adaSummary[0]?.total_cost_usd, 1);
  assert.equal(adaSummary[0]?.agent_name, 'exp.coder');
});

test('the list is newest first and the limit stays inside 1..200', () => {
  for (let i = 0; i < 201; i += 1) {
    const taskId = randomUUID();
    dbApi.createTask(taskId, `cap ${i}`, 'exp.coder', { type: 'chore', project: 'cap', ownerUserId: ada.id });
    dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'cap' });
    const row = recordTaskExperience(taskId, 10_000 + i);
    assert.equal(row?.ended_at, 10_000 + i);
  }
  const page = listExperience({ project: 'cap' });
  assert.equal(page.length, 50);
  assert.equal(page[0]?.ended_at, 10_200);
  assert.equal(page[49]?.ended_at, 10_151);

  const capped = listExperience({ project: 'cap', limit: 10_000 });
  assert.equal(capped.length, 200);
  assert.equal(capped[0]?.ended_at, 10_200);

  const one = listExperience({ project: 'cap', limit: 0 });
  assert.equal(one.length, 1);
  assert.equal(one[0]?.ended_at, 10_200);

  const since = listExperience({ project: 'cap', sinceMs: 10_199, limit: 10 });
  assert.deepEqual(since.map((row) => row.ended_at), [10_200, 10_199]);

  const typed = listExperience({ project: 'cap', taskType: 'code' });
  assert.equal(typed.length, 0);
  const chores = listExperience({ project: 'cap', taskType: 'chore', agentName: 'exp.coder', limit: 1 });
  assert.equal(chores.length, 1);
  assert.equal(chores[0]?.task_type, 'chore');
});

test('the watcher records a block as it happens and leaves a DONE close to the task chain', () => {
  const stop = watchTaskExperience();
  try {
    const open = (project: string): string => {
      const taskId = randomUUID();
      const missionId = randomUUID();
      dbApi.createTask(taskId, project, 'exp.coder', { type: 'code', project, ownerUserId: ada.id });
      dbApi.createMission(missionId, 'exp.coder', project, undefined, ada.id);
      dbApi.setMissionLineage(missionId, { taskId });
      dbApi.assignTaskMission(taskId, missionId);
      return taskId;
    };

    const blocked = open('watch-blocked');
    dbApi.updateTaskStatus(blocked, 'BLOCKED', { blockedReason: 'need a decision' });
    assert.equal(countRuns(blocked), 1);
    assert.equal(listExperience({ project: 'watch-blocked' })[0]?.outcome, 'blocked');

    const stopped = open('watch-stopped');
    dbApi.setTaskInterrupted(stopped, 'user_stop', 'stopped by hand');
    assert.equal(countRuns(stopped), 1);
    assert.equal(listExperience({ project: 'watch-stopped' })[0]?.outcome, 'cancelled');

    const done = open('watch-done');
    dbApi.updateTaskStatus(done, 'DONE', { doneComment: 'closed' });
    assert.equal(countRuns(done), 0, 'DONE is recorded by the task chain after its verification');
  } finally {
    stop();
  }
});
