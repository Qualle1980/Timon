/**
 * A `doc` task the librarian closes with `doc_outcome: nothing_new` sends no
 * return to the General: the empty return only cost a wake-up. The `task_done`
 * event stays published, and every other close is delivered as before.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-doc-quiet-return-test-'));

const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { handleTaskDone, handleTaskBlocked } = await import('./wake.js');
const { enqueueMissionReturn } = await import('./mission-return.js');
const { registerRoutes } = await import('./plugins-bundled/kanban/routes.js');
const { buildDocDescription, buildVaultToolDocDescription } = await import('./doc-task.js');
const { vaultLayout } = await import('./vault-layout.js');

function returnsTo(agent: string, taskId: string) {
  return dbApi.listInbox(agent, { limit: 100 })
    .map((m) => JSON.parse(m.payload) as { kind?: string; task_id?: string })
    .filter((p) => p.task_id === taskId);
}

async function withApi<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true }; next(); });
  registerRoutes(app);
  const server = app.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try { return await fn(`http://127.0.0.1:${port}`); } finally { server.close(); }
}

/** A task with its mission (the mission carries a parent, as a dispatched one does). */
function setup(type: 'doc' | 'code'): { taskId: string; missionId: string } {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, `${type} task`, 'p.librarian', { type });
  dbApi.createMission(missionId, 'p.librarian', `${type} task`);
  dbApi.setMissionLineage(missionId, { parentAgent: '_main', taskId });
  dbApi.assignTaskMission(taskId, missionId);
  return { taskId, missionId };
}

async function close(missionId: string, body: Record<string, unknown>): Promise<number> {
  return withApi(async (base) => {
    const r = await fetch(`${base}/api/tasks/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-TIMON-Mission': missionId },
      body: JSON.stringify({ outcome: 'done', ...body }),
    });
    return r.status;
  });
}

test('doc DONE with nothing_new: no message for the General, task_done still published', async () => {
  const { taskId, missionId } = setup('doc');
  let published = 0;
  const listener = (ev: { kind: string; taskId?: string }): void => {
    if (ev.kind === 'task_done' && ev.taskId === taskId) published++;
  };
  bus.on('event', listener);
  try {
    assert.equal(await close(missionId, { comment: 'Nothing to add.', doc_outcome: 'nothing_new' }), 200);
  } finally { bus.off('event', listener); }
  assert.equal(published, 1);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 0);
  assert.equal(dbApi.isTaskReturnNotified(taskId), true);
  // The mission-return path stays quiet too.
  assert.equal(enqueueMissionReturn(missionId, 'completed'), false);
  assert.equal(returnsTo('_main', taskId).length, 0);
});

test('doc DONE with nothing_new needs no comment', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { doc_outcome: 'nothing_new' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 0);
});

test('doc DONE with written is delivered', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { comment: 'Proposed a note.', doc_outcome: 'written' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 1);
});

test('doc DONE without outcome is delivered', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { comment: 'done' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 1);
});

test('doc BLOCKED is delivered', () => {
  const { taskId } = setup('doc');
  dbApi.updateTaskStatus(taskId, 'BLOCKED', { blockedReason: 'no vault' });
  assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
  assert.equal(dbApi.getTask(taskId)?.doc_outcome ?? null, null);
});

test('a non-doc task closed with nothing_new is still delivered', async () => {
  const { taskId, missionId } = setup('code');
  assert.equal(await close(missionId, { comment: 'work', doc_outcome: 'nothing_new' }), 200);
  handleTaskDone(taskId);
  assert.equal(returnsTo('_main', taskId).length, 1);
});

test('an invalid doc_outcome is rejected', async () => {
  const { taskId, missionId } = setup('doc');
  assert.equal(await close(missionId, { comment: 'x', doc_outcome: 'maybe' }), 400);
  assert.equal(dbApi.getTask(taskId)?.status === 'DONE', false);
});

test('both librarian descriptions mention doc_outcome', () => {
  const task = dbApi.getTask(setup('code').taskId)!;
  assert.match(buildDocDescription(task, null, vaultLayout(null)), /doc_outcome/);
  assert.match(buildVaultToolDocDescription(task, null), /doc_outcome/);
  assert.match(buildDocDescription(task, null, vaultLayout(null)), /nothing_new/);
  assert.match(buildVaultToolDocDescription(task, null), /nothing_new/);
});

/** Messages in the General's inbox that mention the task, whatever their shape. */
function mentions(agent: string, taskId: string): number {
  return dbApi.listInbox(agent, { limit: 200 }).filter((m) => m.payload.includes(taskId)).length;
}

/** A doc task DONE with an outcome, closed straight in the database: no handleTaskDone ran. */
function doneDoc(outcome: 'written' | 'nothing_new'): { taskId: string; missionId: string } {
  const s = setup('doc');
  dbApi.setTaskDocOutcome(s.taskId, outcome);
  dbApi.updateTaskStatus(s.taskId, 'DONE', { comment: 'closed' });
  assert.equal(dbApi.isTaskReturnNotified(s.taskId), false);
  return s;
}

test('mission-return alone: doc DONE nothing_new enqueues nothing and is marked handled', () => {
  const { taskId, missionId } = doneDoc('nothing_new');
  assert.equal(enqueueMissionReturn(missionId, 'completed'), false);
  assert.equal(mentions('_main', taskId), 0);
  assert.equal(dbApi.isTaskReturnNotified(taskId), true);
});

test('mission-return alone: doc DONE written is delivered', () => {
  const { taskId, missionId } = doneDoc('written');
  assert.equal(enqueueMissionReturn(missionId, 'completed'), true);
  assert.equal(mentions('_main', taskId), 1);
});

for (const outcome of [null, 'nothing_new'] as const) {
  test(`doc BLOCKED (doc_outcome ${outcome}) is delivered by wake and by mission-return`, () => {
    const a = setup('doc');
    dbApi.setTaskDocOutcome(a.taskId, outcome);
    dbApi.updateTaskStatus(a.taskId, 'BLOCKED', { blockedReason: 'no vault' });
    handleTaskBlocked(a.taskId, 'no vault');
    assert.ok(mentions('_main', a.taskId) >= 1);

    const b = setup('doc');
    dbApi.setTaskDocOutcome(b.taskId, outcome);
    dbApi.updateTaskStatus(b.taskId, 'BLOCKED', { blockedReason: 'no vault' });
    assert.equal(enqueueMissionReturn(b.missionId, 'completed'), true);
    assert.equal(mentions('_main', b.taskId), 1);
  });
}
