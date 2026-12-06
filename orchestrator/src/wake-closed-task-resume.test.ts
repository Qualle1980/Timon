/**
 * Phase 3, B2: a message for the mission of a closed task never resumes it.
 * The message is set aside (`expired`) and its sender is told once; the pilot
 * of a series stays reachable. A launch the fence refuses waits a growing
 * pause instead of the 30 s sweep.
 *
 * `npm test -- src/wake-closed-task-resume.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WAKE_SWEEP_MS = '100';
const { getHost } = await import('./host/index.js');
await import('../tests/helpers/claude-provider.js');

const { upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { startWake, closedRecipientTask, spawnRetryDelayMs, MAX_LAUNCH_REFUSALS } = await import('./wake.js');

async function until(check: () => boolean, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

for (const name of ['cr-sender', 'cr-reviewer']) upsertAgent({ name, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });

/** A reviewer mission bound to its own task, resumable (it has a session). */
function reviewerOf(status: 'DONE' | 'IN_PROGRESS'): { missionId: string; taskId: string } {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'review iter:1', 'cr-reviewer', { type: 'review' });
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'cr-reviewer', 'review the change', { channel: 'dispatcher' });
  dbApi.setMissionLineage(missionId, { taskId });
  dbApi.setMissionSession(missionId, randomUUID());
  dbApi.finishMission(missionId, 'completed', 0);
  if (status === 'DONE') dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'verdict: pass' });
  else dbApi.updateTaskStatus(taskId, 'IN_PROGRESS');
  return { missionId, taskId };
}

test('closedRecipientTask: a DONE task closes its mission, an open one or a series pilot does not', () => {
  const done = reviewerOf('DONE');
  assert.equal(closedRecipientTask(done.missionId)?.id, done.taskId);
  const open = reviewerOf('IN_PROGRESS');
  assert.equal(closedRecipientTask(open.missionId), null);
  // A mission without a task (a chat, the General) is never closed this way.
  const chat = randomUUID();
  dbApi.createMission(chat, 'cr-sender', 'a chat');
  assert.equal(closedRecipientTask(chat), null);
  // The pilot of a series keeps the plan: still reachable once its own task closed.
  const pilot = reviewerOf('DONE');
  dbApi.createTask(randomUUID(), 'follow-up', 'cr-sender', { type: 'code', creatorMissionId: pilot.missionId, seriesId: pilot.missionId });
  assert.equal(closedRecipientTask(pilot.missionId), null);
});

test('the fence refusal pause grows and gives up after a quarter of an hour', () => {
  const pauses = Array.from({ length: MAX_LAUNCH_REFUSALS - 1 }, (_, i) => spawnRetryDelayMs(i + 1));
  assert.deepEqual(pauses, [30_000, 60_000, 120_000, 240_000, 480_000]);
});

test('real wake: a request to the reviewer of a closed task expires, nothing starts, the sender is told', { timeout: 20000 }, async () => {
  const host = getHost();
  const original = host.spawn;
  const spawned: string[] = [];
  host.spawn = ((_cmd, _args, options) => {
    spawned.push(String(options?.env?.TIMON_MISSION_ID));
    const child = new EventEmitter() as ChildProcessWithoutNullStreams;
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.pid = 4244;
    child.kill = () => { child.emit('exit', 0); child.emit('close', 0); return true; };
    return child;
  }) as typeof host.spawn;
  let stop: (() => void) | undefined;
  try {
    const reviewer = reviewerOf('DONE');
    const sender = randomUUID();
    dbApi.createMission(sender, 'cr-sender', 'asks the reviewer', { channel: 'dispatcher' });
    const late = dbApi.enqueueMessage({ id: randomUUID(), fromMission: sender, fromAgent: 'cr-sender',
      toAgent: 'cr-reviewer', toMission: reviewer.missionId, kind: 'request', payload: 'one more look?' });
    stop = startWake();
    await until(() => dbApi.getMessage(late.id)?.status === 'expired');
    assert.equal(spawned.includes(reviewer.missionId), false, 'the closed reviewer is never resumed');
    assert.equal(dbApi.getMission(reviewer.missionId)?.status, 'completed');
    const notices = dbApi.listMessagesForMission(sender)
      .filter((m) => m.to_mission === sender && m.payload.includes('recipient_closed'));
    assert.equal(notices.length, 1, 'the sender learns once that its message was set aside');
    assert.match(notices[0]!.payload, /closed/);
  } finally {
    stop?.();
    host.spawn = original;
  }
});
