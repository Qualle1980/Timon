/**
 * Way B (owner decision 2026-12-08): a return for work an earlier General
 * conversation started goes to the conversation the person last wrote into or
 * started, never to the superseded one (live test 4, 2026-12-07: the return
 * resumed 9e71dfb8 on its old session, it held the General's slot and the
 * person's new messages failed with `slot_busy`). Without a current
 * conversation the return takes the new-wake-mission path, and a worker or
 * ordinary orchestrator that started the work keeps receiving its returns.
 *
 * `npm test -- src/wake-current-general.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WAKE_SWEEP_MS = '100';
await import('../tests/helpers/claude-provider.js');

const { upsertAgent, holdGeneralRolloverForTest } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { MAIN_AGENT_KEY } = await import('./main-agent.js');
const { notePersonTurn } = await import('./general-conversation.js');
const { startWake, leadingMainMission } = await import('./wake.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

async function until(check: () => boolean, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const GENERAL = 'cg-general';
const LEAD = 'cg-lead';
const WORKER = 'cg-worker';
for (const name of [GENERAL, LEAD, WORKER]) upsertAgent({ name, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
dbApi.setSetting(MAIN_AGENT_KEY, GENERAL);

let accounts = 0;
function owner(): string {
  accounts += 1;
  return createTestAccount(dbApi, { email: `cg-owner-${accounts}@example.test`, name: 'Owner', passwordHash: 'x', isSuperadmin: true }).id;
}

/** A finished, resumable (it has a session) conversation of `agent` the person had in the chat. */
function conversation(agent: string, ownerId: string): string {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'talk with the person', { channel: 'web' }, ownerId);
  dbApi.setMissionSession(id, randomUUID());
  dbApi.finishMission(id, 'completed', 0);
  return id;
}

/** A task `creator` started, its worker finished, and the wake loop's notice of a closed pull request. */
function returnOf(creator: string, toAgent: string, ownerId: string): { noticeId: string; taskId: string } {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'build the sum', WORKER, { type: 'code', creatorMissionId: creator, seriesId: creator, ownerUserId: ownerId });
  const worker = randomUUID();
  dbApi.createMission(worker, WORKER, 'build the sum', { channel: 'dispatcher' }, ownerId);
  dbApi.setMissionLineage(worker, { taskId });
  dbApi.finishMission(worker, 'completed', 0);
  const notice = dbApi.enqueueMessage({ id: randomUUID(), fromMission: worker, fromAgent: 'orchestrator-wake', ownerUserId: ownerId,
    toAgent, kind: 'notification',
    payload: JSON.stringify({ kind: 'wake_recap', title: 'Pull request closed: feat/sum', body: 'closed', task_id: taskId }) });
  return { noticeId: notice.id, taskId };
}

/**
 * Runs the real wake loop until `noticeId` is no longer pending, and returns the
 * missions it delivered into and the wake missions it spawned (their log lines:
 * the one observable that does not depend on how the backend then starts).
 */
async function wakeUntilHandled(noticeId: string): Promise<{ delivered: string[]; spawned: string[] }> {
  const delivered: string[] = [];
  const spawned: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    const line = String(args[0]);
    const into = /msg\(s\) delivered into mission ([0-9a-f]{8})/.exec(line);
    if (into) delivered.push(into[1]!);
    const wake = /\[wake\] wake \S+ \(mission ([0-9a-f]{8})/.exec(line);
    if (wake) spawned.push(wake[1]!);
    log(...args);
  };
  let stop: (() => void) | undefined;
  try {
    stop = startWake();
    await until(() => dbApi.getMessage(noticeId)?.status !== 'pending');
    return { delivered, spawned };
  } finally {
    stop?.();
    console.log = log;
  }
}

test('(a) the person wrote into B after A: the return of the work A started goes into B, A gets no turn', { timeout: 20000 }, async () => {
  const ownerId = owner();
  const a = conversation(GENERAL, ownerId);
  notePersonTurn(a);
  const { noticeId, taskId } = returnOf(a, GENERAL, ownerId);
  const b = conversation(GENERAL, ownerId);
  notePersonTurn(b);
  assert.equal(dbApi.currentMainConversation(ownerId), b);
  assert.equal(leadingMainMission(dbApi.getTask(taskId)!)?.id, b, 'a blocked recap names B as the lead');

  const { delivered, spawned } = await wakeUntilHandled(noticeId);
  assert.equal(dbApi.getMessage(noticeId)?.status, 'picked', 'the notice is delivered, not set aside');
  assert.deepEqual(delivered, [b.slice(0, 8)], 'B reads it, A is never resumed');
  assert.deepEqual(spawned, [], 'no wake mission either');
  // (b) A wake's delivery is no person's message: the pointer stays on B.
  assert.equal(dbApi.currentMainConversation(ownerId), b);
});

test('(b) only a person moves the pointer: no task, child, wake or other agent mission becomes the current conversation', () => {
  const ownerId = owner();
  const b = conversation(GENERAL, ownerId);
  notePersonTurn(b);
  const wake = randomUUID();
  dbApi.createMission(wake, GENERAL, 'inbox', { channel: 'wake', meta: { parent_agent: GENERAL } }, ownerId);
  const child = randomUUID();
  dbApi.createMission(child, GENERAL, 'sub', { channel: 'web' }, ownerId);
  dbApi.setMissionLineage(child, { parentMissionId: b, parentAgent: GENERAL });
  const taskMission = randomUUID();
  dbApi.createMission(taskMission, GENERAL, 'task', { channel: 'dispatcher' }, ownerId);
  const lead = conversation(LEAD, ownerId);
  for (const id of [wake, child, taskMission, lead]) notePersonTurn(id);
  assert.equal(dbApi.currentMainConversation(ownerId), b);
});

test('(c) no current conversation noted: nothing is superseded, the return goes to A as before', { timeout: 20000 }, async () => {
  const ownerId = owner();
  const a = conversation(GENERAL, ownerId);
  const { noticeId, taskId } = returnOf(a, GENERAL, ownerId);
  assert.equal(dbApi.currentMainConversation(ownerId), null);
  assert.equal(leadingMainMission(dbApi.getTask(taskId)!)?.id, a, 'A leads its own work');

  const { delivered, spawned } = await wakeUntilHandled(noticeId);
  assert.equal(dbApi.getMessage(noticeId)?.status, 'picked');
  assert.deepEqual(delivered, [a.slice(0, 8)], 'the conversation that started the work reads it');
  assert.deepEqual(spawned, []);
});

test('(c2) the noted conversation was stopped by the person: the superseded A is still not resumed', { timeout: 20000 }, async () => {
  const ownerId = owner();
  const a = conversation(GENERAL, ownerId);
  const b = conversation(GENERAL, ownerId);
  notePersonTurn(b);
  dbApi.finishMission(b, 'terminated', -1, 'user_stop');
  assert.equal(dbApi.getMission(b)?.interrupted_reason, 'user_stop');
  const { noticeId } = returnOf(a, GENERAL, ownerId);

  const { delivered, spawned } = await wakeUntilHandled(noticeId);
  assert.equal(dbApi.getMessage(noticeId)?.status, 'picked');
  assert.deepEqual(delivered, [], 'neither A nor the stopped B is resumed');
  assert.equal(spawned.length, 1, 'one wake mission handles it');
});

test('(d) work an ordinary orchestrator started: its return still goes to that mission', { timeout: 20000 }, async () => {
  const ownerId = owner();
  const b = conversation(GENERAL, ownerId);
  notePersonTurn(b);
  const lead = conversation(LEAD, ownerId);
  const { noticeId } = returnOf(lead, LEAD, ownerId);

  const { delivered, spawned } = await wakeUntilHandled(noticeId);
  assert.equal(dbApi.getMessage(noticeId)?.status, 'picked');
  assert.deepEqual(delivered, [lead.slice(0, 8)], 'the orchestrator that started the work reads it');
  assert.deepEqual(spawned, []);
});

test('(e) a return while the General\'s conversation moves waits, then goes to the new one; no wake mission meanwhile', { timeout: 20000 }, async () => {
  const ownerId = owner();
  const a = conversation(GENERAL, ownerId);
  notePersonTurn(a);
  const { noticeId } = returnOf(a, GENERAL, ownerId);
  // The move under way: the pointer already names the new conversation B, whose process is not up yet.
  const b = conversation(GENERAL, ownerId);
  notePersonTurn(b);
  const release = holdGeneralRolloverForTest(ownerId, GENERAL, [a, b]);
  const delivered: string[] = [];
  const spawned: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    const line = String(args[0]);
    const into = /msg\(s\) delivered into mission ([0-9a-f]{8})/.exec(line);
    if (into) delivered.push(into[1]!);
    const wake = /\[wake\] wake \S+ \(mission ([0-9a-f]{8})/.exec(line);
    if (wake) spawned.push(wake[1]!);
    log(...args);
  };
  let stop: (() => void) | undefined;
  let released = false;
  try {
    stop = startWake();
    // Several sweeps (100 ms each) pass during the move.
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(dbApi.getMessage(noticeId)?.status, 'pending', 'the return waits for the move');
    assert.deepEqual(spawned, [], 'no wake mission stands in for the General');
    assert.deepEqual(delivered, []);
    release();
    released = true;
    await until(() => dbApi.getMessage(noticeId)?.status !== 'pending');
    assert.equal(dbApi.getMessage(noticeId)?.status, 'picked');
    assert.deepEqual(delivered, [b.slice(0, 8)], 'the new conversation reads it');
    assert.deepEqual(spawned, []);
  } finally {
    if (!released) release();
    stop?.();
    console.log = log;
  }
});
