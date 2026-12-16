/**
 * A project opens its last General chat: the link table (`project_conversations`), its writers (a
 * chat opened for a project, the main agent creating one), the one-time backfill of past chats, and
 * `GET /api/missions/latest?project=`.
 *
 * `npm test -- src/project-conversations.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { MAIN_AGENT_KEY } = await import('./main-agent.js');
const { createProject, deleteProject } = await import('./projects.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');
const pc = await import('./project-conversations.js');

const GENERAL = 'pcv-general';
upsertAgent({ name: GENERAL, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
dbApi.setSetting(MAIN_AGENT_KEY, GENERAL);
const person = createTestAccount(dbApi, { email: 'pcv-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
const stranger = createTestAccount(dbApi, { email: 'pcv-other@example.test', name: 'Other', passwordHash: 'x', isSuperadmin: false });
for (const slug of ['calc', 'blog']) createProject(slug, { name: slug });

const spawn = createSpawnHandler(async (agent, brief, source, opts) => {
  const id = opts!.missionId!;
  dbApi.createMission(id, agent, brief, source, opts?.ownerUserId ?? null);
  return id;
});
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const kind = req.header('x-test-auth');
  if (kind === 'person') req.auth = { kind: 'session', user: person, isSuperadmin: true };
  if (kind === 'stranger') req.auth = { kind: 'session', user: stranger, isSuperadmin: false };
  next();
});
app.post('/api/missions', spawn);
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/missions`;

async function start(project?: string): Promise<string> {
  const r = await fetch(base, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-auth': 'person' },
    body: JSON.stringify({ agent: GENERAL, mission: 'hello', source_channel: 'web', ...(project ? { project } : {}) }),
  });
  const json = await r.json() as { mission_id?: string };
  assert.equal(r.status, 201, JSON.stringify(json));
  return json.mission_id!;
}
async function latest(project: string, who = 'person'): Promise<{ status: number; id: string | null }> {
  const r = await fetch(`${base}/latest?agent=${GENERAL}&project=${encodeURIComponent(project)}`, { headers: { 'x-test-auth': who } });
  const json = await r.json() as { mission?: { id: string } | null };
  return { status: r.status, id: json.mission?.id ?? null };
}
const assistantRow = (calls: Array<{ name: string; input: Record<string, unknown> }>, parent?: string) => JSON.stringify({
  type: 'assistant', ...(parent ? { parent_tool_use_id: parent } : {}),
  message: { role: 'assistant', content: calls.map((c, i) => ({ type: 'tool_use', id: `t${i}`, ...c })) },
});

test('a chat a person opens for a project is linked to it; one without a project is not', async () => {
  const withProject = await start('calc');
  const plain = await start();
  const unknown = await start('nope');
  assert.deepEqual(dbApi.listProjectConversationIds('calc'), [withProject]);
  assert.deepEqual(dbApi.listProjectConversationIds('nope'), []);
  assert.ok(plain && unknown);
});

test('latest?project= answers the newest linked chat only, ignoring the current-conversation pointer', async () => {
  const older = await start('blog');
  dbApi.insertEvent(older, 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text: 'a' }] } });
  await new Promise((r) => setTimeout(r, 5));
  const newer = await start('blog');
  dbApi.setCurrentMainConversation(person.id, await start('calc'));
  assert.equal((await latest('blog')).id, newer, 'the pointer names a chat of another project');
  dbApi.insertEvent(older, 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text: 'later' }] } });
  assert.equal((await latest('blog')).id, older, 'the most recent activity wins');
  assert.equal((await latest('quiet')).id, null, 'a project without a chat: nothing, never another project\'s chat');
  assert.equal((await latest('bad slug!')).status, 400);
  assert.equal((await latest('blog', 'stranger')).id, null, 'another account sees nothing of it');
});

test('a real handover is followed, a person\'s new chat is not', async () => {
  const first = await start('calc');
  const second = await start('calc');
  const third = randomUUID();
  dbApi.createMission(third, GENERAL, 'carried on', undefined, person.id);
  dbApi.insertEvent(second, 'context_conversation_moved', { to: third, reason: 'handoff_threshold' });
  dbApi.linkProjectConversation('calc', second, Date.now() + 1_000);
  dbApi.insertEvent(second, 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } });
  assert.equal((await latest('calc')).id, third, 'a handover carries the project on');
  dbApi.insertEvent(third, 'context_conversation_moved', { to: first, reason: 'person_new_chat' });
  assert.equal((await latest('calc')).id, third, 'a person\'s own new chat ends the chain');
  // A cycle ends on the last readable chat.
  dbApi.insertEvent(third, 'context_conversation_moved', { to: second, reason: 'handoff_threshold' });
  assert.notEqual((await latest('calc')).id, null, 'the walk ends instead of looping');
});

test('deleting a project removes its links; deleting the chat cascades', () => {
  const id = randomUUID();
  dbApi.createMission(id, GENERAL, 'x', undefined, person.id);
  createProject('tmp', { name: 'tmp' });
  pc.linkProjectConversation('tmp', id);
  assert.deepEqual(dbApi.listProjectConversationIds('tmp'), [id]);
  deleteProject('tmp');
  assert.deepEqual(dbApi.listProjectConversationIds('tmp'), []);
});

test('projectsOfConversation: project_create wins, else the most used project argument; unknown slugs and sub-agents count for nothing', () => {
  const known = new Set(['calc', 'blog']);
  const create = assistantRow([{ name: 'mcp__timon__project_create', input: { slug: 'blog' } }, { name: 'mcp__timon__task_add', input: { project: 'calc' } }]);
  assert.deepEqual(pc.projectsOfConversation([create], known), ['blog']);
  const usage = [
    assistantRow([{ name: 'mcp__timon__task_add', input: { project: 'calc' } }, { name: 'mcp__timon__task_add', input: { project: 'blog' } }]),
    assistantRow([{ name: 'mcp__timon__task_add', input: { project: 'calc' } }]),
  ];
  assert.deepEqual(pc.projectsOfConversation(usage, known), ['calc']);
  assert.deepEqual(pc.projectsOfConversation([assistantRow([{ name: 'mcp__timon__project_create', input: { slug: 'ghost' } }])], known), []);
  assert.deepEqual(pc.projectsOfConversation([assistantRow([{ name: 'mcp__timon__task_add', input: { project: 'calc' } }], 'sub')], known), [], 'a sub-agent row is not the General');
  assert.deepEqual(pc.projectsOfConversation(['not json'], known), []);
});

test('the backfill links past chats once, skips wake missions, tasks and other agents, and sets its marker last', async () => {
  const mk = (agent: string, channel: string | undefined, calls: Array<{ name: string; input: Record<string, unknown> }>, task?: string) => {
    const id = randomUUID();
    dbApi.createMission(id, agent, 'old chat', channel ? { channel } : undefined, person.id);
    if (task) dbApi.setMissionLineage(id, { parentMissionId: null, parentAgent: null, taskId: task, routineId: null });
    dbApi.insertEvent(id, 'assistant', JSON.parse(assistantRow(calls)));
    return id;
  };
  const created = mk(GENERAL, 'web', [{ name: 'mcp__timon__project_create', input: { slug: 'blog' } }]);
  const used = mk(GENERAL, 'web', [{ name: 'mcp__timon__task_add', input: { project: 'calc' } }]);
  const wake = mk(GENERAL, 'wake', [{ name: 'mcp__timon__project_create', input: { slug: 'blog' } }]);
  const other = mk('someone-else', 'web', [{ name: 'mcp__timon__project_create', input: { slug: 'blog' } }]);
  assert.ok(!dbApi.getAllSettings()[pc.PROJECT_CONVERSATIONS_BACKFILL_KEY]);
  const n = await pc.backfillProjectConversations({ pauseMs: 0, chunk: 2 });
  assert.ok(n >= 2);
  assert.ok(dbApi.listProjectConversationIds('blog').includes(created));
  assert.ok(dbApi.listProjectConversationIds('calc').includes(used));
  for (const skipped of [wake, other]) {
    assert.ok(!dbApi.listProjectConversationIds('blog').includes(skipped), 'not linked');
  }
  assert.ok(dbApi.getAllSettings()[pc.PROJECT_CONVERSATIONS_BACKFILL_KEY], 'marker set after the full pass');
  assert.equal(await pc.backfillProjectConversations({ pauseMs: 0 }), 0, 'never again');
});

test('a project the main agent creates is linked to the conversation that created it, not to a worker\'s', () => {
  const chat = randomUUID();
  dbApi.createMission(chat, GENERAL, 'build me an app', { channel: 'web' }, person.id);
  const worker = randomUUID();
  dbApi.createMission(worker, 'pcv-worker', 'task', { channel: 'dispatcher' }, person.id);
  const as = (missionId: string) => ({ auth: { kind: 'api-token', user: person, isSuperadmin: false, missionId, permissions: [] } }) as unknown as import('express').Request;
  pc.linkProjectCreatedByMainAgent(as(worker), 'blog');
  assert.ok(!dbApi.listProjectConversationIds('blog').includes(worker));
  pc.linkProjectCreatedByMainAgent(as(chat), 'blog');
  assert.ok(dbApi.listProjectConversationIds('blog').includes(chat));
});
