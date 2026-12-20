/** `/api/jobs`: who may read and change what. The search engine is a stand-in that only counts. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-jobs-routes-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerJobRoutes } = await import('./routes.js');
const store = await import('./store.js');
const { defaultProfile } = await import('./types.js');
const { dbApi } = await import('../../db.js');
const { upsertAgent } = await import('../../agent.js');
const { setMainAgentName } = await import('../../main-agent.js');
const { SESSION_COOKIE } = await import('../../users/session.js');
const { generalRouteAllowed } = await import('../../general/guard.js');
const { GENERAL_PRE_APPROVED_MCP_TOOLS } = await import('../../backends/mcp-preapproved.js');

const TOKEN = 'witness-daemon-token';
const agentConfig = { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } as const;
upsertAgent({ name: 'Chief', system_prompt: 'the General', config: { ...agentConfig, role: 'orchestrator', skills: [], mcp_servers: [] } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { ...agentConfig, skills: [], mcp_servers: [] } });
setMainAgentName('Chief');

let free = true;
const started: string[] = [];
const engine = {
  start: (owner: string) => { if (free) started.push(owner); return { started: free, done: Promise.resolve() }; },
  runningFor: () => false, tick: async () => undefined, dispose: () => undefined,
};

const app = express();
const daemon = createDaemonAuthMiddleware({ token: TOKEN, required: true });
app.use((req, res, next) => {
  const mission = req.header('x-test-mission');
  const user = req.header('x-test-user');
  if (mission) req.auth = { kind: 'api-token', user: null, isSuperadmin: false, missionId: mission, permissions: ['missions:spawn'] };
  else if (user) req.auth = { kind: 'session', user: dbApi.listUsers().find((u) => u.id === user)!, isSuperadmin: false };
  else { daemon(req, res, next); return; }
  next();
});
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerJobRoutes(app, engine);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const setup = await fetch(`${base}/api/auth/setup`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'admin@example.com', name: 'Admin', password: 'admin-secret' }),
});
assert.equal(setup.status, 201);
const cookie = setup.headers.getSetCookie().find((l) => l.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]!;
const admin = dbApi.listUsers()[0]!.id;
const guest = dbApi.createUser({ email: 'guest@example.com', name: 'Guest', passwordHash: 'x', source: 'test' }).id;

type Who = Record<string, string>;
const PERSON: Who = { cookie };
const GUEST: Who = { 'x-test-user': guest };
const AGENT_TOKEN: Who = { authorization: `Bearer ${TOKEN}` };
async function call(method: string, path: string, who: Who, body?: unknown) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...who, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json() as Record<string, any> };
}
const mission = (agent: string): Who => { const id = randomUUID(); dbApi.createMission(id, agent, 'x'); return { 'x-test-mission': id }; };

const add = (owner: string, id: string): number => {
  store.addJob(owner, {
    source: 'himalayas', sourceId: id, title: `T ${id}`, company: 'C', location: '', countries: [], remoteHint: 'all', workTime: 'full',
    url: `https://example.com/${id}`, text: 'secret advert text', postedAt: 1, expiresAt: null,
  }, 'full', Date.now());
  return store.listJobs(owner).find((j) => j.source_id === id)!.id;
};
const mine = add(admin, 'mine');
store.setPoints(admin, mine, { score: 88, fit: 'f', drawback: 'd', years: null }, 1);

const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/api/jobs'], ['GET', '/api/jobs/list'], ['PUT', '/api/jobs/profile', defaultProfile()], ['POST', '/api/jobs/search', {}],
  ['PATCH', `/api/jobs/${mine}`, { status: 'hidden' }],
];

test('anonymous callers, workers and the daemon token are refused on every route', async () => {
  for (const [method, path, body] of ROUTES) {
    assert.equal((await call(method, path, {}, body)).status, 401, `${method} ${path} anonymous`);
    assert.equal((await call(method, path, mission('p.coder'), body)).status, 403, `${method} ${path} worker`);
    assert.equal((await call(method, path, AGENT_TOKEN, body)).status, 403, `${method} ${path} daemon token`);
    assert.equal((await call(method, path, GUEST, body)).status, 403, `${method} ${path} an account without the page`);
  }
  assert.equal(started.length, 0);
  assert.equal(store.getJob(admin, mine)!.status, 'new');
});

test('a person reads their own search only, without the advert\'s long text', async () => {
  const theirs = add(guest, 'theirs');
  const read = await call('GET', '/api/jobs', PERSON);
  assert.equal(read.status, 200);
  assert.deepEqual(read.json.jobs.map((j: { id: number }) => j.id), [mine]);
  assert.deepEqual(read.json.best.map((j: { id: number }) => j.id), [mine]);
  assert.equal(JSON.stringify(read.json).includes('secret advert text'), false);
  assert.equal((await call('PATCH', `/api/jobs/${theirs}`, PERSON, { status: 'hidden' })).status, 404, 'a superadmin too');
  assert.equal(store.getJob(guest, theirs)!.status, 'new');
});

test('status, note and day of the application; anything else is refused', async () => {
  assert.equal((await call('PATCH', `/api/jobs/${mine}`, PERSON, { status: 'applied', appliedOn: '2026-06-01', note: 'n' })).status, 200);
  const job = store.getJob(admin, mine)!;
  assert.deepEqual([job.status, job.applied_on, job.note], ['applied', '2026-06-01', 'n']);
  for (const bad of [{}, { status: 'sold' }, { appliedOn: 'yesterday' }, { score: 100 }]) {
    assert.equal((await call('PATCH', `/api/jobs/${mine}`, PERSON, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call('PATCH', '/api/jobs/x', PERSON, { status: 'new' })).status, 404);
});

test('the profile is checked whole; a search by hand starts once; another site cannot start it', async () => {
  const profile = { ...defaultProfile(), enabled: true, countries: ['de'], searchTerms: ['n8n', 'N8N'] };
  const saved = await call('PUT', '/api/jobs/profile', PERSON, profile);
  assert.deepEqual([saved.status, saved.json.profile.countries, saved.json.profile.searchTerms], [200, ['DE'], ['n8n']]);
  for (const bad of [{ ...profile, searchTerms: [] }, { ...profile, countries: ['Germany'] }, { ...profile, extra: 1 }]) {
    assert.equal((await call('PUT', '/api/jobs/profile', PERSON, bad)).status, 400);
  }
  assert.equal((await call('POST', '/api/jobs/search', { ...PERSON, 'sec-fetch-site': 'cross-site' }, {})).status, 403);
  assert.equal((await call('POST', '/api/jobs/search', PERSON, {})).status, 202);
  assert.deepEqual(started, [admin]);
  free = false;
  assert.equal((await call('POST', '/api/jobs/search', PERSON, {})).status, 409);
});

test('the General reads the list of its own account and can change nothing', async () => {
  const general = mission('Chief');
  const all = await call('GET', '/api/jobs/list', general);
  assert.deepEqual([all.status, all.json.total, all.json.jobs[0].id], [200, 1, mine]);
  assert.equal(JSON.stringify(all.json).includes('searchTerms'), false, 'the facts of the profile stay out');
  assert.equal((await call('GET', '/api/jobs/list?status=new', general)).json.total, 0);
  assert.equal((await call('GET', '/api/jobs/list?min_score=90', general)).json.total, 0);
  assert.equal((await call('GET', '/api/jobs/list?limit=999', general)).status, 400);
  for (const [method, path, body] of ROUTES.filter(([, p]) => p !== '/api/jobs/list')) assert.equal((await call(method, path, general, body)).status, 403);
  assert.equal(generalRouteAllowed('GET', '/api/jobs/list'), true);
  assert.equal(generalRouteAllowed('POST', '/api/jobs/search'), false);
  assert.ok(GENERAL_PRE_APPROVED_MCP_TOOLS.includes('mcp__timon__job_list'));
});
