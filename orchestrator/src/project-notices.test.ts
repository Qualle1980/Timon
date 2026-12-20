/**
 * The dot on a project: what is new or waits there, each person's own, and who may ask for it. And
 * the main chat of a project answers its own workers' requests, no other chat's.
 *
 * `npm test -- src/project-notices.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';

const { upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { setMainAgentName } = await import('./main-agent.js');
const { createProject } = await import('./projects.js');
const { requestPermission, listPending, decideAsGeneral } = await import('./permissions.js');
const { noteInterruptedDelivery } = await import('./project-home.js');
const { noteDelivered, projectNotices, watchProjectNotices } = await import('./project-notices.js');
const { registerProjectNoticeRoutes } = await import('./plugins-bundled/missions/project-notice-routes.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const GENERAL = 'notice-general';
const WORKER = 'notice-worker';
for (const name of [GENERAL, WORKER]) upsertAgent({ name, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);
for (const slug of ['alpha', 'beta']) createProject(slug, { name: slug });
const account = (name: string) => createTestAccount(dbApi, { email: `notice-${name}@example.test`, name, passwordHash: 'x', isSuperadmin: false });
const ada = account('ada');
const bob = account('bob');

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const user = [ada, bob].find((u) => u.id === req.header('x-test-user')) ?? null;
  if (req.header('x-test-mission')) req.auth = { kind: 'api-token', user, isSuperadmin: false, missionId: req.header('x-test-mission'), permissions: [] } as unknown as typeof req.auth;
  else if (user) req.auth = { kind: 'session', user, isSuperadmin: false } as typeof req.auth;
  next();
});
registerProjectNoticeRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: unknown }> {
  const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json() };
}

function chat(owner: string, project: string): string {
  const id = randomUUID();
  dbApi.createMission(id, GENERAL, 'talk', { channel: 'web' }, owner);
  dbApi.setMissionSession(id, randomUUID());
  dbApi.finishMission(id, 'completed', 0);
  dbApi.linkProjectConversation(project, id);
  return id;
}

test('an anonymous caller and an agent\'s token are refused, a person reads and clears only their own', async () => {
  const alpha = chat(ada.id, 'alpha');
  noteDelivered(alpha, 'alpha');
  const seen = { mission_id: alpha };
  assert.equal((await call('GET', '/api/project-notices', {})).status, 401);
  assert.equal((await call('POST', '/api/project-notices/seen', {}, seen)).status, 401);
  const token = { 'x-test-user': ada.id, 'x-test-mission': alpha };
  assert.equal((await call('GET', '/api/project-notices', token)).status, 403);
  assert.equal((await call('POST', '/api/project-notices/seen', token, seen)).status, 403);

  const asBob = { 'x-test-user': bob.id };
  assert.deepEqual((await call('GET', '/api/project-notices', asBob)).body, { projects: [] });
  assert.equal((await call('POST', '/api/project-notices/seen', asBob, seen)).status, 404, 'a chat he cannot read');
  assert.equal((await call('POST', '/api/project-notices/seen', asBob, { project: 'alpha' })).status, 200);

  const asAda = { 'x-test-user': ada.id };
  assert.deepEqual((await call('GET', '/api/project-notices', asAda)).body, { projects: [{ project: 'alpha', new: true, waiting: false }] });
  assert.equal((await call('POST', '/api/project-notices/seen', asAda, { project: '../x' })).status, 400);
  assert.deepEqual((await call('POST', '/api/project-notices/seen', asAda, seen)).body, { projects: [] });
  noteDelivered(alpha, 'alpha');
  assert.equal(projectNotices(ada.id)[0]?.new, true, 'something arrived again');
  dbApi.markProjectSeen('alpha', ada.id);
});

test('the end of a turn and a card tell the owner; what waits stays after looking, until it is answered', async () => {
  const told: string[] = [];
  const listen = (ev: { kind: string; ownerUserId?: string | null; project?: string }) => {
    if (ev.kind === 'project_notices') told.push(`${ev.ownerUserId}:${ev.project}`);
  };
  bus.on('event', listen);
  const stop = watchProjectNotices();
  try {
    const beta = chat(ada.id, 'beta');
    bus.publish({ kind: 'turn_complete', missionId: beta, outcome: 'completed' } as Parameters<typeof bus.publish>[0]);
    assert.deepEqual(told, [`${ada.id}:beta`]);
    const asked = requestPermission({ mission_id: beta, agent: GENERAL, tool_name: 'Bash', input: { command: 'node seed.js' }, tool_use_id: randomUUID() });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(told.length > 1, 'the card is told');
    dbApi.markProjectSeen('beta', ada.id);
    assert.deepEqual(projectNotices(ada.id), [{ project: 'beta', new: false, waiting: true }]);
    assert.deepEqual(projectNotices(bob.id), []);
    const { resolvePermission } = await import('./permissions.js');
    resolvePermission(listPending(beta)[0]!.id, { behavior: 'deny', message: 'test' });
    await asked;
    assert.deepEqual(projectNotices(ada.id), []);
  } finally {
    stop();
    bus.off('event', listen);
  }
});

test('the main chat of a project decides for its own workers while another chat is current, not for others', async () => {
  const alpha = chat(bob.id, 'alpha');
  const other = chat(bob.id, 'beta');
  const open = chat(bob.id, 'beta');
  dbApi.unlinkProjectConversation('beta', open);
  dbApi.setCurrentMainConversation(bob.id, open);
  const worker = randomUUID();
  dbApi.createMission(worker, WORKER, 'a worker', undefined, bob.id);
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'work', WORKER, { type: 'code', creatorMissionId: open, ownerUserId: bob.id, project: 'alpha' });
  dbApi.assignTaskMission(taskId, worker);
  const asked = requestPermission({ mission_id: worker, agent: WORKER, tool_name: 'Bash', input: { command: 'node seed.js' }, tool_use_id: randomUUID() });
  await new Promise((r) => setTimeout(r, 20));
  const id = listPending(worker)[0]!.id;
  assert.deepEqual(projectNotices(bob.id).filter((n) => n.waiting), [], 'it waits for the General, not for the person');
  const refused = decideAsGeneral(id, other, 'allow', 'fine');
  assert.equal(refused.ok === false ? refused.code : null, 'general_superseded');
  assert.deepEqual(decideAsGeneral(id, alpha, 'deny', 'not needed'), { ok: true });
  await asked;
});

test('a chat interrupted twice repeats the first message, not the copy of a copy', () => {
  const alpha = chat(ada.id, 'alpha');
  dbApi.setCurrentMainConversation(ada.id, chat(ada.id, 'beta'));
  const first = dbApi.enqueueMessage({ id: randomUUID(), fromMission: alpha, fromAgent: 'orchestrator-wake', toAgent: GENERAL, toMission: alpha,
    kind: 'notification', ownerUserId: ada.id, payload: JSON.stringify({ kind: 'wake_recap', title: 'Task blocked', body: 'the very reason' }) });
  const input = (id: string) => dbApi.insertEvent(alpha, 'user', { type: 'user', message: { role: 'user', content: 'x' }, origin: { kind: 'wake', from: 'orchestrator-wake', message_ids: [id] } });
  const waiting = () => dbApi.listInbox(GENERAL, { status: 'pending', limit: 50 }).filter((m) => m.payload.includes('project_interrupted'));
  dbApi.pickMessage(first.id);
  input(first.id);
  noteInterruptedDelivery(alpha);
  const [once] = waiting();
  dbApi.pickMessage(once!.id);
  input(once!.id);
  noteInterruptedDelivery(alpha);
  const [twice, ...more] = waiting();
  assert.equal(more.length, 0);
  const p = JSON.parse(twice!.payload) as { body: string; about: string; project: string };
  assert.equal(p.about, first.id);
  assert.equal(p.project, 'alpha');
  assert.equal(p.body.split('the very reason').length, 2, 'said once');
});
