/**
 * The chats of a project: filing a conversation under one and taking it out, by the General for its
 * own chat and by a person with a click.
 *
 * `npm test -- src/project-chats.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { upsertAgent } = await import('./agent.js');
const { db, dbApi } = await import('./db.js');
const { MAIN_AGENT_KEY } = await import('./main-agent.js');
const { createProject, listProjects } = await import('./projects.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { registerProjectChatRoutes } = await import('./plugins-bundled/missions/project-chat-routes.js');
const { generalRouteAllowed } = await import('./general/guard.js');
const { bus } = await import('./bus.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const GENERAL = 'chats-general';
const WORKER = 'chats-worker';
for (const name of [GENERAL, WORKER]) {
  upsertAgent({ name, system_prompt: 'Test agent.',
    config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
}
dbApi.setSetting(MAIN_AGENT_KEY, GENERAL);
const owner = createTestAccount(dbApi, { email: 'chats-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
const ada = createTestAccount(dbApi, { email: 'chats-ada@example.test', name: 'Ada', passwordHash: 'x', isSuperadmin: false });
const bob = createTestAccount(dbApi, { email: 'chats-bob@example.test', name: 'Bob', passwordHash: 'x', isSuperadmin: false });
for (const slug of ['studio', 'salon']) createProject(slug, { name: slug });

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const who = req.header('x-test-user');
  const mission = req.header('x-test-mission');
  const user = [owner, ada, bob].find((u) => u.id === who) ?? null;
  if (mission) {
    req.auth = { kind: 'api-token', user, actorId: user?.id ?? null, isSuperadmin: false, missionId: mission, permissions: [] } as unknown as typeof req.auth;
  } else if (user) {
    req.auth = { kind: 'session', user, isSuperadmin: user.id === owner.id } as typeof req.auth;
  } else if (who === 'daemon') {
    req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true } as typeof req.auth;
  }
  next();
});
registerRoutes(app);
registerProjectChatRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type As = { user?: string; mission?: string };
async function call(method: string, path: string, as: As, body?: unknown): Promise<{ status: number; body: Record<string, any> }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(as.user ? { 'x-test-user': as.user } : {}), ...(as.mission ? { 'x-test-mission': as.mission } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}

let clock = 1_700_000_000_000;
/** One conversation with `last` activity, each newer than the one before. */
function chat(user: string | null, opts: { agent?: string; title?: string; channel?: string } = {}): string {
  const id = randomUUID();
  clock += 60_000;
  dbApi.createMission(id, opts.agent ?? GENERAL, `brief ${id.slice(0, 4)}`, { channel: opts.channel ?? 'web' }, user);
  db.prepare(`UPDATE missions SET started_at = ?, status = 'completed', title = ? WHERE id = ?`).run(clock, opts.title ?? null, id);
  return id;
}

beforeEach(() => { db.prepare(`DELETE FROM project_conversations`).run(); });

test('the General files its own chat under a project and takes it out again; the board follows the link', async () => {
  assert.ok(generalRouteAllowed('POST', '/api/general/project-link'));
  const id = chat(ada.id);
  const focused: string[] = [];
  const listen = (ev: { kind: string; project?: string }) => { if (ev.kind === 'board_focus') focused.push(ev.project!); };
  bus.on('event', listen);
  try {
    const linked = await call('POST', '/api/general/project-link', { user: ada.id, mission: id }, { project: 'studio' });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    assert.deepEqual(linked.body, { project: 'studio', linked: true, changed: true, projects: ['studio'] });
    const again = await call('POST', '/api/general/project-link', { user: ada.id, mission: id }, { project: 'studio' });
    assert.equal(again.body.changed, false, 'a second link is no second row');
    assert.deepEqual(dbApi.listProjectConversationIds('studio'), [id]);
    const second = await call('POST', '/api/general/project-link', { user: ada.id, mission: id }, { project: 'salon' });
    assert.deepEqual([...second.body.projects].sort(), ['salon', 'studio'], 'a chat may belong to two projects');
    assert.deepEqual(focused, ['studio', 'studio', 'salon']);
    const gone = await call('POST', '/api/general/project-link', { user: ada.id, mission: id }, { project: 'studio', remove: true });
    assert.deepEqual(gone.body, { project: 'studio', linked: false, changed: true, projects: ['salon'] });
    assert.equal(focused.length, 3, 'taking a chat out moves nothing');
  } finally { bus.off('event', listen); }
});

test('the General cannot name another chat, an unknown project is refused and never created', async () => {
  const mine = chat(ada.id);
  const other = chat(bob.id);
  const before = listProjects().length;
  const named = await call('POST', '/api/general/project-link', { user: ada.id, mission: mine }, { project: 'studio', mission_id: other });
  assert.equal(named.status, 400);
  const unknown = await call('POST', '/api/general/project-link', { user: ada.id, mission: mine }, { project: 'nope' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'project_unknown');
  assert.equal((await call('POST', '/api/general/project-link', { user: ada.id, mission: mine }, { project: 'a b' })).status, 400);
  assert.equal(listProjects().length, before);
  assert.deepEqual(dbApi.projectsOfConversation(mine), []);
  assert.deepEqual(dbApi.projectsOfConversation(other), []);
});

test('a worker, a task of the main agent, a person, the daemon token and an anonymous caller cannot use the General\'s link route', async () => {
  const body = { project: 'studio' };
  const parent = chat(ada.id);
  const worker = chat(ada.id, { agent: WORKER });
  const child = chat(ada.id);
  dbApi.setMissionLineage(child, { parentMissionId: parent, parentAgent: GENERAL, taskId: null, routineId: null });
  for (const as of [{ user: ada.id, mission: worker }, { user: ada.id, mission: child }, { user: ada.id }, { user: 'daemon' }]) {
    assert.equal((await call('POST', '/api/general/project-link', as, body)).status, 403, JSON.stringify(as));
  }
  assert.equal((await call('POST', '/api/general/project-link', {}, body)).status, 401);
  assert.deepEqual(dbApi.listProjectConversationIds('studio'), []);
});

test('a person files their own chat with a click and takes it out again', async () => {
  const id = chat(ada.id);
  const put = (project: string, linked: boolean) => call('PUT', `/api/missions/${id}/projects`, { user: ada.id }, { project, linked });
  assert.deepEqual((await put('studio', true)).body, { id, project: 'studio', linked: true, changed: true, projects: ['studio'] });
  assert.equal((await put('studio', true)).body.changed, false);
  assert.deepEqual([...(await put('salon', true)).body.projects].sort(), ['salon', 'studio']);
  assert.deepEqual((await put('studio', false)).body.projects, ['salon']);
  assert.equal((await put('nope', true)).status, 404);
  assert.equal((await put('nope', false)).status, 404);
  assert.equal((await call('PUT', `/api/missions/${id}/projects`, { user: ada.id }, { project: 'studio' })).status, 400);
  assert.deepEqual(dbApi.projectsOfConversation(id), ['salon']);
});

test('the click is refused to an anonymous caller, every token and another account; a superadmin may', async () => {
  const id = chat(ada.id);
  const body = { project: 'studio', linked: true };
  const path = `/api/missions/${id}/projects`;
  assert.equal((await call('PUT', path, {}, body)).status, 401);
  assert.equal((await call('PUT', path, { user: 'daemon' }, body)).status, 403);
  assert.equal((await call('PUT', path, { user: ada.id, mission: id }, body)).status, 403);
  assert.equal((await call('PUT', path, { user: bob.id }, body)).status, 404, 'another account does not learn that the chat exists');
  assert.deepEqual(dbApi.projectsOfConversation(id), []);
  assert.equal((await call('PUT', path, { user: owner.id }, body)).status, 200);
  // A chat without an owner (from before accounts) is the superadmin's to file.
  assert.equal((await call('PUT', `/api/missions/${chat(null)}/projects`, { user: owner.id }, body)).status, 200);
  assert.equal((await call('PUT', `/api/missions/${chat(ada.id, { agent: WORKER })}/projects`, { user: ada.id }, body)).status, 409);
});

const pc = await import('./project-conversations.js');

async function latestOf(project: string, as: As): Promise<string | null> {
  const r = await call('GET', `/api/missions/latest?agent=${GENERAL}&project=${project}`, as);
  assert.equal(r.status, 200);
  return r.body.mission?.id ?? null;
}

test('the main chat of a project: the pinned one, else the latest; not archived, and one per owner', async () => {
  const pinned = chat(ada.id);
  const older = chat(ada.id);
  const newest = chat(ada.id);
  const bobs = chat(bob.id);
  const unowned = chat(null);
  for (const id of [pinned, older, newest, bobs, unowned]) dbApi.linkProjectConversation('studio', id);
  assert.equal(await latestOf('studio', { user: ada.id }), newest);
  dbApi.setMissionPinned(pinned, true);
  assert.equal(await latestOf('studio', { user: ada.id }), pinned, 'a pin beats newer activity');
  assert.equal(await latestOf('studio', { user: bob.id }), bobs, 'the pin of one account is nothing to another');
  assert.equal(await latestOf('studio', { user: owner.id }), null, 'a superadmin opens a chat of their own, never somebody else\'s');
  dbApi.setMissionArchived(ada.id, pinned, true);
  assert.equal(await latestOf('studio', { user: ada.id }), newest, 'an archived chat is not the main one');
  // What a delivery asks, without a request.
  const of = (id: string) => pc.mainProjectConversation('studio', { agent: GENERAL, viewer: null, ownerUserId: id })?.id;
  assert.equal(of(ada.id), newest);
  assert.equal(of(bob.id), bobs);
  assert.equal(of(owner.id), undefined);
});

test('the successors of earlier handovers are linked once; one taken out afterwards stays out', async () => {
  const [a, b, c] = [chat(ada.id), chat(ada.id), chat(ada.id)] as [string, string, string];
  dbApi.insertEvent(a, 'context_conversation_moved', { to: b, reason: 'handoff_threshold' });
  dbApi.insertEvent(b, 'context_conversation_moved', { to: c, reason: 'handoff_threshold' });
  dbApi.linkProjectConversation('studio', a);
  assert.equal(await latestOf('studio', { user: ada.id }), c, 'followed even before the links are filled in');
  assert.equal(pc.linkPastSuccessors(), 2);
  assert.deepEqual(dbApi.listProjectConversationIds('studio').sort(), [a, b, c].sort());
  dbApi.unlinkProjectConversation('studio', c);
  assert.equal(pc.linkPastSuccessors(), 0);
  assert.equal(await latestOf('studio', { user: ada.id }), b, 'a successor taken out of the project is not opened for it');
});
