/**
 * One task never starts two missions (P02). The dispatcher claims a task in
 * SQLite before it spawns, hands the claim back when the spawn fails, leaves a
 * verdict written meanwhile alone, and reconciliation recovers the claim of a
 * daemon that died between the two.
 *
 * Fake host spawn (an idle node process), stand-in CLI, throwaway TIMON_HOME.
 */
import '../tests/helpers/no-load-gate.js';
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-task-claim-test-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_MAX_PARALLEL = '8';
process.env.TIMON_DAY_MAX_PARALLEL = '8';
// The fake missions die in bursts: without this they sideline the backend.
process.env.TIMON_BREAKER_ENABLED = '0';

const { db, dbApi } = await import('./db.js');
import type { MissionRow } from './db.js';
const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude');
await mountOfficialProviders();
const { getHost } = await import('./host/index.js');
const { upsertAgent } = await import('./agent.js');
const { noteBackendRateLimit, clearBackendCooldown } = await import('./backend-fallback.js');
const { reconcileOrphanedTasks, startDispatcher } = await import('./dispatcher.js');

upsertAgent({
  name: 'claim-agent',
  system_prompt: 'claim witness, does nothing.',
  config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const host = getHost();
const originalSpawn = host.spawn;
const children: ChildProcess[] = [];
/** Runs where the process of a mission is created: after the claim, before the link. */
let onSpawn: () => void = () => undefined;
host.spawn = (() => {
  onSpawn();
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  return child;
}) as unknown as typeof host.spawn;

afterEach(async () => {
  onSpawn = () => undefined;
  db.prepare(`UPDATE tasks SET status = 'DONE' WHERE status <> 'DONE'`).run();
  const live = children.splice(0);
  await Promise.all(live.map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once('close', () => resolve());
    child.kill();
  })));
});
after(() => { host.spawn = originalSpawn; });

function newTask(): string {
  const id = randomUUID();
  dbApi.createTask(id, `claim ${id.slice(0, 8)}`, 'claim-agent', { type: 'chore', backendOverride: 'claude', fallbackBackendOverride: 'none' });
  return id;
}

function missionsOf(taskId: string): MissionRow[] {
  return db.prepare(`SELECT * FROM missions WHERE json_extract(source_meta, '$.task_id') = ? ORDER BY started_at`)
    .all(taskId) as MissionRow[];
}

async function until(ok: () => boolean, ms = 8_000): Promise<void> {
  for (let waited = 0; waited < ms && !ok(); waited += 20) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ok(), 'condition never reached');
}

/** One dispatch pass per call: the interval is out of reach of the test. */
async function onePass(done: () => boolean): Promise<void> {
  const stop = startDispatcher(3_600_000);
  try {
    await until(done);
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    stop();
  }
}

test('20 parallel passes start exactly one mission per task', async () => {
  const ids = [newTask(), newTask(), newTask()];
  const stops = Array.from({ length: 20 }, () => startDispatcher(3_600_000));
  try {
    await until(() => ids.every((id) => dbApi.getTask(id)?.mission_id));
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    for (const stop of stops) stop();
  }
  assert.deepEqual(ids.map((id) => missionsOf(id).length), [1, 1, 1]);
  for (const id of ids) {
    const task = dbApi.getTask(id);
    assert.equal(task?.status, 'IN_PROGRESS');
    assert.equal(task?.mission_id, missionsOf(id)[0]?.id);
    assert.equal(task?.dispatch_claim, null);
  }
});

test('the claim is taken by one caller, on a PENDING task only', () => {
  const id = newTask();
  assert.equal(dbApi.claimTaskForSpawn(id, 'a'), true);
  assert.equal(dbApi.claimTaskForSpawn(id, 'b'), false);
  assert.equal(dbApi.getTask(id)?.status, 'IN_PROGRESS');
  assert.equal(dbApi.releaseTaskClaim(id, 'b'), false, 'only the owner hands it back');
  assert.equal(dbApi.releaseTaskClaim(id, 'a'), true);
  assert.equal(dbApi.getTask(id)?.status, 'PENDING');
  for (const status of ['DONE', 'BLOCKED', 'IN_PROGRESS'] as const) {
    dbApi.updateTaskStatus(id, status);
    assert.equal(dbApi.claimTaskForSpawn(id, 'c'), false, status);
  }
});

test('the task is IN_PROGRESS without a mission while its process starts', async () => {
  const id = newTask();
  let seen: unknown;
  onSpawn = () => { const t = dbApi.getTask(id); seen = [t?.status, t?.mission_id, typeof t?.dispatch_claim]; };
  await onePass(() => !!dbApi.getTask(id)?.mission_id);
  assert.deepEqual(seen, ['IN_PROGRESS', null, 'string']);
});

test('a failed spawn hands the task back as it was, then counts one death at the third failure', async () => {
  const id = newTask();
  const previous = randomUUID();
  dbApi.createMission(previous, 'claim-agent', 'previous attempt');
  db.prepare(`UPDATE tasks SET mission_id = ? WHERE id = ?`).run(previous, id);
  onSpawn = () => { throw new Error('no process today'); };
  for (let pass = 1; pass <= 2; pass++) {
    await onePass(() => missionsOf(id).length === pass);
    const task = dbApi.getTask(id);
    assert.equal(task?.status, 'PENDING');
    assert.equal(task?.dispatch_claim, null);
    assert.equal(task?.mission_id, previous);
    assert.equal(task?.requeue_count, 0);
  }
  await onePass(() => missionsOf(id).length === 3);
  const task = dbApi.getTask(id);
  assert.equal(task?.status, 'PENDING', 'requeued with its backoff');
  assert.equal(task?.requeue_count, 1, 'one death, through the usual budget');
  assert.equal(task?.dispatch_claim, null);
});

test('a spawn refused on a dry backend leaves no claim behind', async () => {
  const id = newTask();
  noteBackendRateLimit('claude', { kind: 'rate_limit', window: 'five_hour', resetsAt: Date.now() + 3_600_000, source: 'event', pending: false });
  try {
    await onePass(() => dbApi.getTask(id)?.status === 'BLOCKED');
  } finally {
    clearBackendCooldown('claude');
  }
  assert.equal(dbApi.getTask(id)?.interrupted_reason, 'rate_limit');
  assert.equal(dbApi.getTask(id)?.dispatch_claim, null);
});

test('a task closed while its mission starts keeps its verdict, and the mission is stopped', async () => {
  const id = newTask();
  onSpawn = () => {
    dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'closed fast' });
    db.prepare(`UPDATE tasks SET chain_ran = 1 WHERE id = ?`).run(id);
  };
  await onePass(() => missionsOf(id).length === 1 && missionsOf(id)[0]!.status !== 'running');
  const task = dbApi.getTask(id);
  assert.equal(task?.status, 'DONE');
  assert.equal(task?.done_comment, 'closed fast');
  assert.equal(task?.mission_id, missionsOf(id)[0]?.id);
  assert.equal(task?.chain_ran, 1, 'the chain of the closure is not replayed');
  assert.equal(task?.dispatch_claim, null);
});

test('a task sent back to PENDING while its mission starts loses that mission', async () => {
  const id = newTask();
  onSpawn = () => dbApi.updateTaskStatus(id, 'PENDING');
  await onePass(() => missionsOf(id).length === 1 && missionsOf(id)[0]!.status !== 'running');
  assert.equal(dbApi.getTask(id)?.status, 'PENDING');
  assert.equal(dbApi.getTask(id)?.mission_id, null);
  assert.equal(dbApi.getTask(id)?.dispatch_claim, null);
});

test('a task blocked by a person while its spawn fails stays blocked by that person', async () => {
  const id = newTask();
  onSpawn = () => {
    dbApi.updateTaskStatus(id, 'BLOCKED', { blockedReason: 'not now', byPerson: true });
    throw new Error('no process today');
  };
  await onePass(() => missionsOf(id).length === 1);
  const task = dbApi.getTask(id);
  assert.equal(task?.status, 'BLOCKED');
  assert.equal(task?.blocked_reason, 'not now');
  assert.equal(task?.dispatch_claim, null);
});

test('reconcile: a claim left by a dead daemon without a mission is released', async () => {
  const id = newTask();
  dbApi.claimTaskForSpawn(id, randomUUID());
  await reconcileOrphanedTasks(0);
  const task = dbApi.getTask(id);
  assert.equal(task?.status, 'PENDING');
  assert.equal(task?.dispatch_claim, null);
  assert.equal(task?.requeue_count, 0, 'nothing ran: no death to count');
});

test('reconcile: a claim whose mission is alive adopts it instead of starting a second one', async () => {
  const id = newTask();
  const claim = randomUUID();
  const missionId = randomUUID();
  dbApi.claimTaskForSpawn(id, claim);
  dbApi.createMission(missionId, 'claim-agent', 'm', { channel: 'dispatcher', meta: { task_id: id, claim } });
  await reconcileOrphanedTasks(0);
  const task = dbApi.getTask(id);
  assert.equal(task?.status, 'IN_PROGRESS');
  assert.equal(task?.mission_id, missionId);
  assert.equal(task?.dispatch_claim, null);
  assert.equal(dbApi.getMission(missionId)?.task_id, id);
});

test('reconcile: a claim whose mission died with the daemon counts as a crash', async () => {
  const id = newTask();
  const claim = randomUUID();
  const missionId = randomUUID();
  dbApi.claimTaskForSpawn(id, claim);
  dbApi.createMission(missionId, 'claim-agent', 'm', { channel: 'dispatcher', meta: { task_id: id, claim } });
  dbApi.finishMission(missionId, 'failed', -1, 'crash');
  await reconcileOrphanedTasks(0);
  const task = dbApi.getTask(id);
  assert.equal(task?.status, 'PENDING');
  assert.equal(task?.requeue_count, 1);
  assert.equal(task?.dispatch_claim, null);
});

test('reconcile: a claim that never spawned gives the former mission back', async () => {
  const id = newTask();
  const former = randomUUID();
  dbApi.createMission(former, 'claim-agent', 'm', { channel: 'dispatcher', meta: { task_id: id } });
  dbApi.assignTaskMission(id, former);
  dbApi.updateTaskStatus(id, 'PENDING');
  assert.equal(dbApi.claimTaskForSpawn(id, randomUUID()), true);
  assert.equal(dbApi.getTask(id)?.mission_id, null);
  await reconcileOrphanedTasks(0);
  assert.equal(dbApi.getTask(id)?.status, 'PENDING');
  assert.equal(dbApi.getTask(id)?.mission_id, former);
});

test('reconcile: a stale claim on a task moved since is only dropped', async () => {
  const id = newTask();
  dbApi.claimTaskForSpawn(id, randomUUID());
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'by hand' });
  await reconcileOrphanedTasks(0);
  assert.equal(dbApi.getTask(id)?.status, 'DONE');
  assert.equal(dbApi.getTask(id)?.done_comment, 'by hand');
  assert.equal(dbApi.getTask(id)?.dispatch_claim, null);
});

test('reconcile: a card moved to IN_PROGRESS by hand is left alone', async () => {
  const id = newTask();
  dbApi.updateTaskStatus(id, 'IN_PROGRESS');
  await reconcileOrphanedTasks(0);
  assert.equal(dbApi.getTask(id)?.status, 'IN_PROGRESS');
});

test('reconcile never takes a claim whose spawn is still running in this daemon', async () => {
  const id = newTask();
  let during: unknown = 'not reached';
  onSpawn = () => { void reconcileOrphanedTasks(0); during = dbApi.getTask(id)?.status; };
  await onePass(() => !!dbApi.getTask(id)?.mission_id);
  assert.equal(during, 'IN_PROGRESS');
  assert.equal(missionsOf(id).length, 1);
});

test('a pass that outlasts the interval is not joined by a second one, and an error frees the timer', async () => {
  let running = 0;
  let most = 0;
  let passes = 0;
  const stop = startDispatcher(10, async () => {
    passes++;
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 60));
    running--;
    throw new Error('pass failed');
  });
  try {
    await until(() => passes >= 3);
  } finally {
    stop();
  }
  assert.equal(most, 1);
});
