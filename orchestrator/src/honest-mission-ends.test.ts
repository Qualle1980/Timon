/**
 * Phase 4.1 — honest mission ends (A4 / B8):
 *  - a busy Windows slot / low commit is a wait, not a crash;
 *  - a General or person stop through DELETE is user_stop → BLOCKED, never requeued;
 *  - a system kill still requeues; a worker death without DONE wakes the General.
 */
import '../tests/helpers/no-load-gate.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-honest-ends-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_MAX_PARALLEL = '8';
process.env.TIMON_DAY_MAX_PARALLEL = '8';
process.env.TIMON_BREAKER_ENABLED = '0';

const { AGENTS_DIR } = await import('./paths.js');
const { db, dbApi, generalStore } = await import('./db.js');
const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude');
await mountOfficialProviders();
const { getHost } = await import('./host/index.js');
const { upsertAgent, killAgent } = await import('./agent.js');
const { isSpawnWaitRefusal, startDispatcher, watchMissionComplete } = await import('./dispatcher.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { enqueueMissionReturn } = await import('./mission-return.js');
const { isUrgentReturn, returnPayloadOf } = await import('./wake-digest.js');
const { bus } = await import('./bus.js');
const { handleTaskBlocked, startWake } = await import('./wake.js');
const missionRoutes = await import('./plugins-bundled/missions/routes.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const WORKER = 'honest.coder';
const PILOT = 'honest.main';
for (const a of [WORKER, PILOT]) mkdirSync(join(AGENTS_DIR, a), { recursive: true });
upsertAgent({
  name: WORKER,
  system_prompt: 'honest ends witness',
  config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});
upsertAgent({
  name: PILOT,
  system_prompt: 'pilot',
  config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', role: 'orchestrator' },
});
const OWNER = createTestAccount(dbApi, {
  id: 'honest-owner',
  email: 'honest@example.test',
  name: 'Honest',
  passwordHash: 'x',
  isSuperadmin: true,
}).id;

const host = getHost();
const originalSpawn = host.spawn;
const children: ChildProcess[] = [];
let spawnHook: (() => void) | null = null;
host.spawn = ((..._args: Parameters<typeof host.spawn>) => {
  if (spawnHook) spawnHook();
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  return child;
}) as typeof host.spawn;

after(async () => {
  host.spawn = originalSpawn;
  db.prepare(`UPDATE tasks SET status = 'DONE' WHERE status <> 'DONE'`).run();
  await Promise.all(children.splice(0).map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once('close', () => resolve());
    child.kill();
  })));
});

async function until(ok: () => boolean, ms = 8_000): Promise<void> {
  for (let waited = 0; waited < ms && !ok(); waited += 20) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ok(), 'condition never reached');
}

async function deleteMission(
  missionId: string,
  auth: express.Request['auth'],
): Promise<{ status: number; json: Record<string, unknown> }> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = auth as never;
    next();
  });
  missionRoutes.registerRoutes(app);
  const server = app.listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/missions/${missionId}`, { method: 'DELETE' });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  } finally {
    server.close();
  }
}

function workerTaskMission(): { taskId: string; missionId: string } {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, `work ${taskId.slice(0, 8)}`, WORKER, { type: 'code', ownerUserId: OWNER });
  dbApi.createMission(missionId, WORKER, 'work', { channel: 'dispatcher' }, OWNER);
  dbApi.setMissionLineage(missionId, { taskId, parentAgent: PILOT });
  dbApi.assignTaskMission(taskId, missionId);
  return { taskId, missionId };
}

test('isSpawnWaitRefusal: only slot_busy and low_commit are waits', () => {
  assert.equal(isSpawnWaitRefusal(new LaunchRefusedError('slot_busy', 'taken', 'Wait.')), true);
  assert.equal(isSpawnWaitRefusal(new LaunchRefusedError('low_commit', 'full', 'Wait.')), true);
  assert.equal(isSpawnWaitRefusal(new LaunchRefusedError('fence_unavailable', 'down', 'Fix.')), false);
  assert.equal(isSpawnWaitRefusal(new Error('boom')), false);
});

test('busy slot across five dispatcher ticks: task stays PENDING, no crash, requeue_count unchanged', async () => {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'wait for a slot', WORKER, {
    type: 'chore', backendOverride: 'claude', fallbackBackendOverride: 'none', ownerUserId: OWNER,
  });
  let throws = 0;
  spawnHook = () => {
    throws++;
    throw new LaunchRefusedError('slot_busy', 'All 3 Windows worker slot(s) are taken.', 'Wait.');
  };
  const stop = startDispatcher(40);
  try {
    await until(() => throws >= 5, 10_000);
    const task = dbApi.getTask(taskId);
    assert.equal(task?.status, 'PENDING');
    assert.equal(task?.requeue_count ?? 0, 0);
    assert.equal(task?.interrupted_reason, null);
    assert.notEqual(task?.status, 'BLOCKED');
  } finally {
    stop();
    spawnHook = null;
  }
});

test('system kill still requeues the task as before', () => {
  const stop = watchMissionComplete();
  try {
    const { taskId, missionId } = workerTaskMission();
    const reason = dbApi.finishMission(missionId, 'terminated', 0, 'killed');
    bus.publish({ kind: 'mission_complete', missionId, status: 'terminated', exitCode: 0, reason });
    const task = dbApi.getTask(taskId);
    assert.equal(task?.status, 'PENDING');
    assert.equal(task?.requeue_count, 1);
    // A requeue clears interrupted_reason so the next attempt starts clean.
    assert.equal(task?.interrupted_reason, null);
  } finally {
    stop();
  }
});

test('General DELETE stops the task as BLOCKED "stopped by the General", never requeued', async () => {
  const generalId = randomUUID();
  dbApi.createMission(generalId, PILOT, 'general', { channel: 'chat' }, OWNER);
  generalStore.linkGeneralMission({ generalId: `general-${OWNER}`, missionId: generalId, now: Date.now() });
  const { taskId, missionId } = workerTaskMission();

  const res = await deleteMission(missionId, {
    kind: 'api-token',
    user: null,
    isSuperadmin: true,
    actorId: OWNER,
    permissions: ['*'],
    missionId: generalId,
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const task = dbApi.getTask(taskId);
  assert.equal(task?.status, 'BLOCKED');
  assert.equal(task?.interrupted_reason, 'user_stop');
  assert.equal(task?.requeue_count ?? 0, 0);
  assert.match(task?.blocked_reason ?? '', /stopped by the General/);
  assert.equal(dbApi.getMission(missionId)?.interrupted_reason, 'user_stop');
});

test('person DELETE stops the task as BLOCKED "stopped by the person"', async () => {
  const { taskId, missionId } = workerTaskMission();
  const res = await deleteMission(missionId, {
    kind: 'session',
    user: { id: OWNER, email: 'honest@example.test', display_name: 'Honest', is_superadmin: true },
    isSuperadmin: true,
    actorId: OWNER,
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const task = dbApi.getTask(taskId);
  assert.equal(task?.status, 'BLOCKED');
  assert.equal(task?.interrupted_reason, 'user_stop');
  assert.equal(task?.requeue_count ?? 0, 0);
  assert.match(task?.blocked_reason ?? '', /stopped by the person/);
});

test('mission return carries end_reason; killed/crashed non-DONE return is urgent', () => {
  const { taskId, missionId } = workerTaskMission();
  dbApi.finishMission(missionId, 'terminated', 0, 'killed');
  assert.equal(enqueueMissionReturn(missionId, 'terminated'), true);
  const inbox = dbApi.listInbox(PILOT, { limit: 50 })
    .filter((m) => m.from_mission === missionId);
  assert.equal(inbox.length, 1);
  const payload = returnPayloadOf(inbox[0]!);
  assert.ok(payload);
  assert.equal(payload.end_reason, 'killed');
  assert.equal(payload.task_id, taskId);
  assert.notEqual(payload.task_status, 'DONE');
  assert.equal(isUrgentReturn(payload, false), true);
});

test('General stop wakes once via blocked; mission return is not stacked again', () => {
  const stopWatch = watchMissionComplete();
  const stopWake = startWake();
  try {
    const { taskId, missionId } = workerTaskMission();
    assert.equal(dbApi.setTaskInterrupted(taskId, 'user_stop', 'stopped by the General'), 'blocked');
    // handleTaskBlocked (from task_blocked) marks the return; call it if the
    // wake loop has not drained the event yet in this same tick.
    if (!dbApi.isTaskReturnNotified(taskId)) {
      handleTaskBlocked(taskId, 'stopped by the General');
    }
    assert.equal(dbApi.isTaskReturnNotified(taskId), true);
    killAgent(missionId, { source: 'DELETE /api/missions/:id', reason: 'user_stop' });
    assert.equal(enqueueMissionReturn(missionId, 'terminated'), false, 'blocked path already marked the return');
    const task = dbApi.getTask(taskId);
    assert.equal(task?.status, 'BLOCKED');
    assert.equal(task?.requeue_count ?? 0, 0);
  } finally {
    stopWake();
    stopWatch();
  }
});
