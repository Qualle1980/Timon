/**
 * Ticket 66: an unattended worker that no General can answer gets its refusal at once.
 * Before, its card waited for the 5-minute auto-deny while nobody could give the approval.
 * Each test names the wrong variant it guards against.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { requestPermission, listPending } = await import('./permissions.js');

const GENERAL = 'Jarvis';
const agentConfig = { backend: 'claude', model: 'opus', skills: [], mcp_servers: [], memory_scope: 'NONE' } as const;
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { ...agentConfig } });

const bash = (missionId: string, agent = 'p.coder') => ({
  mission_id: missionId, agent, tool_name: 'Bash', input: { command: 'node scripts/seed.js' }, tool_use_id: randomUUID(),
});

/** A mission of a Kanban task: autonomous, with `creator` as the mission that created the task. */
function taskWorker(creator?: string): string {
  const worker = randomUUID();
  dbApi.createMission(worker, 'p.coder', 'a worker', { channel: 'dispatcher' });
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'a job', 'p.coder', { type: 'code', ...(creator ? { creatorMissionId: creator } : {}) });
  dbApi.assignTaskMission(taskId, worker);
  return worker;
}

test('no General at all: an unattended request is refused at once, with no card (Wrong: waits 5 minutes)', async () => {
  // No orchestrator agent exists yet: nobody could ever answer.
  const worker = taskWorker();
  const decision = await requestPermission(bash(worker));
  assert.equal(decision.behavior, 'deny');
  const message = decision.behavior === 'deny' ? decision.message : '';
  assert.match(message, /unattended/);
  assert.match(message, /no one can approve/i);
  assert.match(message, /without this tool|report it/i);
  assert.equal(listPending(worker).length, 0, 'no card');
  assert.equal(dbApi.listEvents(worker).some((e) => e.type === 'permission_request'), false, 'no request event');
});

test('the General itself on an unattended mission has nobody above it: refused at once', async () => {
  upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { ...agentConfig, role: 'orchestrator' } });
  setMainAgentName(GENERAL);
  const mission = randomUUID();
  dbApi.createMission(mission, GENERAL, 'wake turn', { channel: 'wake' });
  const decision = await requestPermission(bash(mission, GENERAL));
  assert.equal(decision.behavior, 'deny');
  assert.equal(listPending(mission).length, 0);
});

test('a General can answer: the request still waits for it (Wrong: every worker refused)', async () => {
  upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { ...agentConfig, role: 'orchestrator' } });
  setMainAgentName(GENERAL);
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  const worker = taskWorker(general);
  const pending = requestPermission(bash(worker));
  await new Promise((r) => setTimeout(r, 20));
  const [card] = listPending(worker);
  assert.ok(card, 'the card waits for the General');
  const inbox = dbApi.listMessagesForMission(general, 50).filter((m) => m.to_mission === general).map((m) => m.payload);
  assert.ok(inbox.some((p) => p.includes('PERMISSION-REQUEST')), 'the General got the request');
  const { resolvePermission } = await import('./permissions.js');
  resolvePermission(card.id, { behavior: 'deny', message: 'test' });
  await pending;
});

test('an attended chat mission still shows its card (Wrong: every mission refused)', async () => {
  const chat = randomUUID();
  dbApi.createMission(chat, 'p.coder', 'hello', { channel: 'chat' });
  const pending = requestPermission(bash(chat));
  await new Promise((r) => setTimeout(r, 20));
  const [card] = listPending(chat);
  assert.ok(card, 'the person sees the card');
  const { resolvePermission } = await import('./permissions.js');
  resolvePermission(card.id, { behavior: 'deny', message: 'test' });
  await pending;
});

test('a person-only action of an unattended mission with no General is refused at once, no card (Wrong: waits 5 minutes)', async () => {
  // A routine that is no task and has no parent: no General has a seat above it.
  const routine = randomUUID();
  dbApi.createMission(routine, 'p.coder', 'nightly', { channel: 'routine' });
  for (const [tool_name, input] of [['deploy_rebuild', { project: 'x' }], ['Bash', { command: 'rm -rf build' }]] as const) {
    const decision = await requestPermission({ mission_id: routine, agent: 'p.coder', tool_name, input, tool_use_id: randomUUID() });
    assert.equal(decision.behavior, 'deny', tool_name);
    const message = decision.behavior === 'deny' ? decision.message : '';
    assert.match(message, /unattended/, tool_name);
    assert.match(message, /owner's approval|no one can approve/i, tool_name);
    assert.equal(listPending(routine).length, 0, `${tool_name}: no card`);
  }
  assert.equal(dbApi.listEvents(routine).some((e) => e.type === 'permission_request'), false, 'no request event');
});

test('a person-only action with a General still goes through it and keeps its card (Wrong: deploy approvals refused)', async () => {
  const worker = taskWorker();
  const pending = requestPermission({
    mission_id: worker, agent: 'p.coder', tool_name: 'deploy_rebuild', input: { project: 'x' }, tool_use_id: randomUUID(),
  });
  await new Promise((r) => setTimeout(r, 20));
  const [card] = listPending(worker);
  assert.ok(card, 'the person sees the card');
  const { resolvePermission } = await import('./permissions.js');
  resolvePermission(card.id, { behavior: 'deny', message: 'test' });
  await pending;
});

test('the General\'s own autonomous mission keeps the person\'s card for a person-only action (Wrong: refused at once, the person never sees it)', async () => {
  upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { ...agentConfig, role: 'orchestrator' } });
  setMainAgentName(GENERAL);
  const { resolvePermission } = await import('./permissions.js');
  for (const channel of ['wake', 'agent'] as const) {
    const mission = randomUUID();
    dbApi.createMission(mission, GENERAL, 'merge turn', { channel });
    const pending = requestPermission({
      mission_id: mission, agent: GENERAL, tool_name: 'mcp__timon__task_integrate', input: { task_id: 't1' }, tool_use_id: randomUUID(),
    });
    await new Promise((r) => setTimeout(r, 20));
    const [card] = listPending(mission);
    assert.ok(card, `${channel}: the person sees the merge card`);
    resolvePermission(card.id, { behavior: 'deny', message: 'test' });
    await pending;
    // Counter-test: a non-person-only tool of the same mission is still refused at once.
    const other = await requestPermission(bash(mission, GENERAL));
    assert.equal(other.behavior, 'deny', `${channel}: Bash`);
    assert.equal(listPending(mission).length, 0, `${channel}: Bash has no card`);
  }
});
