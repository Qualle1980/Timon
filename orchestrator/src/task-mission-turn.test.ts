/**
 * A follow-up to an old mission of a task that moved on, or to a mission whose
 * result is being landed, is refused before anything relaunches it. Live
 * 2026-12-04: the General's `mission_send` (POST /api/agents/:id/send) to the
 * task's stopped first mission relaunched it beside the task's current one.
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';

const { getHost } = await import('./host/index.js');
const { dbApi } = await import('./db.js');
const { openLanding, submitResult } = await import('./task-landings.js');
const { taskMissionTurnRefusal } = await import('./task-mission-turn.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');

// No test here may start a process: a refused turn never reaches the launch.
const host = getHost();
const originalSpawn = host.spawn;
let spawns = 0;
host.spawn = (() => { spawns += 1; throw new Error('no spawn expected in this test'); }) as typeof host.spawn;

const app = express();
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;

after(() => {
  server.close();
  host.spawn = originalSpawn;
});

/** A task whose first mission was stopped and whose second one holds it now. */
function taskMovedOn(): { taskId: string; old: string; current: string } {
  const taskId = randomUUID();
  const old = randomUUID();
  const current = randomUUID();
  dbApi.createTask(taskId, 'fenced code', 'p.coder', { type: 'code' });
  for (const id of [old, current]) {
    dbApi.createMission(id, 'p.coder', 'brief');
    dbApi.setMissionLineage(id, { taskId });
  }
  dbApi.assignTaskMission(taskId, old);
  dbApi.finishMission(old, 'terminated', 0, 'killed');
  dbApi.assignTaskMission(taskId, current);
  return { taskId, old, current };
}

function send(missionId: string, input: string) {
  return fetch(`http://127.0.0.1:${port}/api/agents/${missionId}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ input }),
  });
}

const userEvents = (missionId: string) => dbApi.listEvents(missionId).filter((e) => e.type === 'user').length;

test('a message to the old mission of a moved-on task is refused and names the current one (Wrong: the old mission relaunches beside it)', async () => {
  const { old, current } = taskMovedOn();
  const before = userEvents(old);
  const r = await send(old, 'Continue in repo and close the task.\n');
  assert.equal(r.status, 409, await r.clone().text());
  const body = await r.json() as { code?: string; error?: string; params?: { current_mission?: string } };
  assert.equal(body.code, 'mission_task_moved_on');
  assert.equal(body.params?.current_mission, current);
  assert.match(body.error ?? '', new RegExp(current));
  assert.equal(spawns, 0);
  assert.equal(userEvents(old), before);
  assert.equal(dbApi.getMission(old)?.status, 'terminated');
});

test('a message to a mission whose submitted result is being landed is refused (Wrong: a new turn rewrites its slot meanwhile)', async () => {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, 'fenced code', 'p.coder', { type: 'code' });
  dbApi.createMission(missionId, 'p.coder', 'brief');
  dbApi.setMissionLineage(missionId, { taskId });
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.finishMission(missionId, 'terminated', 0, 'killed');
  openLanding({ task_id: taskId, mission_id: missionId, slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) });
  // Opened but not submitted yet: the mission is still at work.
  assert.equal(taskMissionTurnRefusal({ id: missionId, task_id: taskId }), null);
  submitResult(taskId, 'b'.repeat(40), missionId);
  const r = await send(missionId, 'One more thing.\n');
  assert.equal(r.status, 409, await r.clone().text());
  assert.equal((await r.json() as { code?: string }).code, 'mission_result_submitted');
  assert.equal(spawns, 0);
});

test('the mission that still holds its task, and a mission with no task, may take a turn (Wrong: every task mission refused)', () => {
  const { taskId, current } = taskMovedOn();
  assert.equal(taskMissionTurnRefusal({ id: current, task_id: taskId }), null);
  assert.equal(taskMissionTurnRefusal({ id: randomUUID(), task_id: null }), null);
});
