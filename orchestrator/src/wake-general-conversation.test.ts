/**
 * A return for a plan made by an earlier General conversation reaches the
 * General's current conversation, not the old mission (live 2026-12-07: the
 * "Pull request closed" notice went to the resting General a6b2eaf9 while
 * 9e71dfb8 held the General's slot, was refused six times and expired).
 *
 * `npm test -- src/wake-general-conversation.test.ts`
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

const { upsertAgent } = await import('./agent.js');
const { dbApi, generalStore } = await import('./db.js');
const { startWake } = await import('./wake.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

async function until(check: () => boolean, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const GENERAL = 'gc-general';
const WORKER = 'gc-worker';
for (const name of [GENERAL, WORKER]) upsertAgent({ name, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });

const OWNER = createTestAccount(dbApi, { email: 'gc-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true }).id;

/** Makes `id` a finished, resumable (it has a session) mission of the owner's General. */
function linkGeneral(generalId: string, id: string): void {
  generalStore.linkGeneralMission({ generalId, missionId: id, now: Date.now() });
  dbApi.setMissionSession(id, randomUUID());
  dbApi.finishMission(id, 'completed', 0);
}

test('real wake: a plan return of an older General conversation lands in the current one, nothing expires', { timeout: 20000 }, async () => {
  // The wake loop names the mission it delivered into on its log line: the one
  // observable that does not depend on how the backend then starts.
  const delivered: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    const m = /msg\(s\) delivered into mission ([0-9a-f]{8})/.exec(String(args[0]));
    if (m) delivered.push(m[1]!);
    log(...args);
  };
  let stop: (() => void) | undefined;
  try {
    const { instance } = generalStore.ensureInstance({ id: `g-${OWNER}`, ownerUserId: OWNER, agentName: GENERAL, now: Date.now() });
    // The earlier conversation made the plan (its step task names it as creator:
    // written before the link, as a plan step's `generalLink` is not the subject
    // here); a fresh start moved the General on.
    const older = randomUUID();
    dbApi.createMission(older, GENERAL, 'talk with the person', { channel: 'web' }, OWNER);
    const taskId = randomUUID();
    dbApi.createTask(taskId, 'build the sum', WORKER, { type: 'code', creatorMissionId: older, seriesId: older, ownerUserId: OWNER });
    linkGeneral(instance.id, older);
    const current = randomUUID();
    dbApi.createMission(current, GENERAL, 'talk with the person', { channel: 'web' }, OWNER);
    linkGeneral(instance.id, current);
    assert.equal(generalStore.getInstance(instance.id)?.conversationMissionId, current);

    const worker = randomUUID();
    dbApi.createMission(worker, WORKER, 'build the sum', { channel: 'dispatcher' }, OWNER);
    dbApi.setMissionLineage(worker, { taskId });
    dbApi.finishMission(worker, 'completed', 0);

    // What `notifyIntegrationOutcome` queues for a pull request closed without a merge.
    const notice = dbApi.enqueueMessage({ id: randomUUID(), fromMission: worker, fromAgent: 'orchestrator-wake', ownerUserId: OWNER,
      toAgent: GENERAL, kind: 'notification',
      payload: JSON.stringify({ kind: 'wake_recap', title: 'Pull request closed: feat/sum', body: 'closed', task_id: taskId }) });

    stop = startWake();
    await until(() => dbApi.getMessage(notice.id)?.status !== 'pending');
    assert.equal(dbApi.getMessage(notice.id)?.status, 'picked', 'the notice is delivered, not set aside');
    assert.deepEqual(delivered, [current.slice(0, 8)], 'the current conversation reads it, the older one is never resumed');
  } finally {
    stop?.();
    console.log = log;
  }
});
