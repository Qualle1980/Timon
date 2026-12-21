/** `/api/google/...`: only the General of the owner gets in; every route is tested for the refusal of everybody else. */
// french-ok-file: German text with umlauts and an emoji is the data these tests check (positions, quoting, titles)
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createFakeGoogle, FAKE_CLIENT_ID, FAKE_REFRESH, FAKE_SECRET, para } from './fake-google.js';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-google-routes-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerGoogleRoutes } = await import('./routes.js');
const { createGoogleClient } = await import('./client.js');
const { dbApi } = await import('../../db.js');
const { setSetting } = await import('../../settings.js');
const { upsertAgent } = await import('../../agent.js');
const { setMainAgentName } = await import('../../main-agent.js');
const { SESSION_COOKIE } = await import('../../users/session.js');
const { generalRouteAllowed } = await import('../../general/guard.js');
const { GENERAL_PRE_APPROVED_MCP_TOOLS } = await import('../../backends/mcp-preapproved.js');
const tools = await import('../../../bin/mcp-tools-general.mjs');

const TOKEN = 'witness-daemon-token';
const agentConfig = { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } as const;
upsertAgent({ name: 'Chief', system_prompt: 'the General', config: { ...agentConfig, role: 'orchestrator', skills: [], mcp_servers: [] } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { ...agentConfig, skills: [], mcp_servers: [] } });
setMainAgentName('Chief');

const fake = createFakeGoogle();
fake.addCalendar({ id: 'primary', summary: 'Main', primary: true, accessRole: 'owner', timeZone: 'Europe/Berlin' }, [
  { id: 'e1', etag: '"1"', status: 'confirmed', summary: 'Zahnarzt', start: { dateTime: '2027-03-25T09:00:00+01:00' }, end: { dateTime: '2027-03-25T10:00:00+01:00' }, organizer: { self: true } },
  { id: 'e2', etag: '"1"', status: 'confirmed', summary: 'Mit Gästen', start: { dateTime: '2027-03-26T09:00:00+01:00' }, end: { dateTime: '2027-03-26T10:00:00+01:00' }, organizer: { self: true }, attendees: [{ self: true }, { email: 'x@example.org' }] },
]);
const DOC = 'doc-lerntagebuch-0001';
fake.addDoc({ id: DOC, title: 'Lerntagebuch', tabs: [{ id: 't.0', title: 'A', blocks: [{ para: para('Heute habe ich gelernt: Routen.') }] }] });
const client = createGoogleClient({
  fetch: fake.fetch, credentials: () => ({ clientId: FAKE_CLIENT_ID, clientSecret: FAKE_SECRET, refreshToken: FAKE_REFRESH }),
  now: () => Date.now(), sleep: async () => undefined, timeoutMs: 5000, maxBytes: 8 * 1024 * 1024,
});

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
registerGoogleRoutes(app, { client, now: () => Date.now() });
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
  return { status: res.status, text: await res.clone().text(), json: await res.json() as Record<string, any> };
}
const mission = (agent: string, owner?: string): Who => { const id = randomUUID(); dbApi.createMission(id, agent, 'x', undefined, owner ?? admin); return { 'x-test-mission': id }; };
const GENERAL = mission('Chief');

const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/api/google/calendar/list?from=2027-03-22&to=2027-03-28'],
  ['POST', '/api/google/calendar/create', { title: 'x', start: '2027-04-01T10:00' }],
  ['POST', '/api/google/calendar/update', { id: 'e1', etag: '"1"', title: 'y' }],
  ['POST', '/api/google/calendar/delete', { id: 'e1', etag: '"1"' }],
  ['GET', '/api/google/docs/find?name=Lern'],
  ['GET', `/api/google/docs/read?id=${DOC}`],
  ['POST', '/api/google/docs/edit', { id: DOC, revision: 'rev-1', edits: [{ op: 'append', text: 'z' }] }],
];

test('anonymous callers, workers, the daemon token, persons and other accounts are refused on every route; Google is not asked', async () => {
  setSetting('GOOGLE_ENABLED', 'true');
  for (const [method, path, body] of ROUTES) {
    assert.equal((await call(method, path, {}, body)).status, 401, `${method} ${path} anonymous`);
    assert.equal((await call(method, path, mission('p.coder'), body)).status, 403, `${method} ${path} worker`);
    assert.equal((await call(method, path, AGENT_TOKEN, body)).status, 403, `${method} ${path} daemon token`);
    assert.equal((await call(method, path, GUEST, body)).status, 403, `${method} ${path} another account`);
    assert.equal((await call(method, path, PERSON, body)).status, 403, `${method} ${path} even the signed-in person: only the General`);
    assert.equal((await call(method, path, mission('Chief', guest), body)).status, 403, `${method} ${path} the General of another account`);
  }
  assert.equal(fake.log.length, 0, 'not one request to Google');
});

test('switched off, even the General is told so and Google is not asked', async () => {
  setSetting('GOOGLE_ENABLED', 'false');
  for (const [method, path, body] of ROUTES) {
    const answer = await call(method, path, GENERAL, body);
    assert.equal(answer.status, 409, `${method} ${path}`);
    assert.equal(answer.json.error?.code ?? answer.json.code, 'google_disabled');
  }
  assert.equal(fake.log.length, 0);
  setSetting('GOOGLE_ENABLED', 'true');
});

test('the General works the calendar through the routes; errors keep their meaning', async () => {
  const list = await call('GET', '/api/google/calendar/list?from=2027-03-22&to=2027-03-28', GENERAL);
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.events.map((e: any) => e.title), ['Zahnarzt', 'Mit Gästen']);
  assert.equal((await call('GET', '/api/google/calendar/list?from=2027-01-01&to=2027-06-30', GENERAL)).status, 400, 'more than 92 days');
  assert.equal((await call('GET', '/api/google/calendar/list?from=x&to=y', GENERAL)).status, 400);
  const made = await call('POST', '/api/google/calendar/create', GENERAL, { title: 'Neu', start: '2027-04-01T10:00', duration_minutes: 30 });
  assert.equal(made.status, 200);
  assert.equal(made.json.created, true);
  assert.equal((await call('POST', '/api/google/calendar/create', GENERAL, { title: 'Neu', start: '2027-04-01T10:00' })).json.duplicate, true);
  assert.equal((await call('POST', '/api/google/calendar/create', GENERAL, { title: 'Falsch', start: '2027-04-01T10:00', attendees: ['a@b.c'] })).status, 400, 'there is no field for guests');
  assert.equal((await call('POST', '/api/google/calendar/update', GENERAL, { id: 'e2', etag: '"1"', title: 'x' })).status, 409, 'an event with guests is refused');
  assert.equal((await call('POST', '/api/google/calendar/update', GENERAL, { id: 'e1', etag: '"9"', title: 'x' })).status, 409, 'a stale etag');
  const changed = await call('POST', '/api/google/calendar/update', GENERAL, { id: 'e1', etag: '"1"', title: 'Zahnarzt 2' });
  assert.equal(changed.status, 200);
  assert.ok(changed.json.backup);
  const gone = await call('POST', '/api/google/calendar/delete', GENERAL, { id: 'e1', etag: '"2"' });
  assert.equal(gone.status, 200);
  assert.equal((await call('POST', '/api/google/calendar/delete', GENERAL, { id: 'nope', etag: '"1"' })).status, 404);
  fake.intercept((r) => r.method === 'POST' && r.url.pathname.endsWith('/events'), () => 'network');
  const unclear = await call('POST', '/api/google/calendar/create', GENERAL, { title: 'Unklar', start: '2027-05-01T10:00' });
  assert.equal(unclear.status, 502);
  assert.equal(unclear.json.error?.code ?? unclear.json.code, 'google_unknown_outcome');
});

test('the General finds, reads and changes a document through the routes', async () => {
  const found = await call('GET', '/api/google/docs/find?name=Lern', GENERAL);
  assert.deepEqual(found.json.documents.map((d: any) => d.id), [DOC]);
  const read = await call('GET', `/api/google/docs/read?id=${DOC}`, GENERAL);
  assert.equal(read.status, 200);
  assert.equal(read.json.paragraphs[0].text, 'Heute habe ich gelernt: Routen.');
  const edited = await call('POST', '/api/google/docs/edit', GENERAL, { id: DOC, revision: read.json.revision, edits: [{ op: 'replace', find: 'Routen', text: 'Werkzeuge' }] });
  assert.equal(edited.status, 200);
  assert.match(edited.json.backup, /google-backups/);
  assert.equal(fake.textOf(fake.state.docs.get(DOC)!.tabs[0]!.blocks[0] && (fake.state.docs.get(DOC)!.tabs[0]!.blocks[0] as { para: never }).para), 'Heute habe ich gelernt: Werkzeuge.');
  assert.equal((await call('POST', '/api/google/docs/edit', GENERAL, { id: DOC, revision: read.json.revision, edits: [{ op: 'append', text: 'x' }] })).status, 409, 'the old revision');
  assert.equal((await call('POST', '/api/google/docs/edit', GENERAL, { id: DOC, revision: 'x', edits: [] })).status, 400);
  assert.equal((await call('GET', '/api/google/docs/read?id=../etc', GENERAL)).status, 400);
});

test('no token, secret, sign-in value or Google message is in any answer', async () => {
  fake.intercept((r) => r.url.pathname.includes('calendarList'), () => fake.err(400, 'INVALID_ARGUMENT', 'private text: my diary entry'));
  const bad = await call('GET', '/api/google/calendar/list?from=2027-03-22&to=2027-03-28', GENERAL);
  assert.equal(bad.status, 400);
  for (const secret of [FAKE_REFRESH, FAKE_SECRET, FAKE_CLIENT_ID, 'at-', 'private text', 'diary']) assert.equal(bad.text.includes(secret), false, secret);
});

test('the guard and the tool lists know the routes and tools', async () => {
  for (const path of ['create', 'update', 'delete']) assert.equal(generalRouteAllowed('POST', `/api/google/calendar/${path}`), true, path);
  assert.equal(generalRouteAllowed('POST', '/api/google/docs/edit'), true);
  assert.equal(generalRouteAllowed('GET', '/api/google/calendar/list'), true);
  for (const path of ['/api/google/calendar/other', '/api/google/docs/create', '/api/google/docs/delete', '/api/google/calendar/create/x', '/api/google/docs/find']) assert.equal(generalRouteAllowed('POST', path), false, path);
  for (const method of ['PUT', 'PATCH', 'DELETE']) assert.equal(generalRouteAllowed(method, '/api/google/calendar/update'), false, method);
  const names = ['calendar_list', 'calendar_create', 'calendar_update', 'calendar_delete', 'gdoc_find', 'gdoc_read', 'gdoc_edit'];
  for (const name of names) {
    assert.ok(GENERAL_PRE_APPROVED_MCP_TOOLS.includes(`mcp__timon__${name}`), `${name} pre-approved`);
    assert.ok(tools.GENERAL_ONLY_TOOLS.includes(name), `${name} general only`);
    assert.ok(tools.MAIN_CONVERSATION_TOOLS.includes(name), `${name} main conversation`);
    assert.ok(tools.tools.some((t: { name: string }) => t.name === name), `${name} defined`);
    assert.equal(typeof tools.handlers[name], 'function', `${name} handler`);
  }
  assert.equal(tools.tools.some((t: { name: string }) => /^(calendar|gdoc)_(create_doc|delete_doc|invite)/.test(t.name)), false, 'no tool makes or deletes a document or invites');
});

test('each tool calls its own route with only the arguments the route takes', async () => {
  const seen: Array<[string, string, unknown]> = [];
  const callIt = async (method: string, path: string, body?: unknown) => { seen.push([method, path, body]); return {}; };
  const h = tools.handlers as Record<string, (a: Record<string, unknown>, c: { call: typeof callIt }) => Promise<unknown>>;
  await h.calendar_list!({ from: '2027-03-22', to: '2027-03-28', q: 'a b' }, { call: callIt });
  await h.calendar_create!({ title: 't', start: 's', evil: 1 }, { call: callIt });
  await h.calendar_update!({ id: 'i', etag: 'e', evil: 1 }, { call: callIt });
  await h.calendar_delete!({ id: 'i', etag: 'e', evil: 1 }, { call: callIt });
  await h.gdoc_find!({ name: 'x' }, { call: callIt });
  await h.gdoc_read!({ id: 'd', from: 3 }, { call: callIt });
  await h.gdoc_edit!({ id: 'd', revision: 'r', edits: [], evil: 1 }, { call: callIt });
  assert.deepEqual(seen, [
    ['GET', '/api/google/calendar/list?from=2027-03-22&to=2027-03-28&q=a+b', undefined],
    ['POST', '/api/google/calendar/create', { title: 't', start: 's' }],
    ['POST', '/api/google/calendar/update', { id: 'i', etag: 'e' }],
    ['POST', '/api/google/calendar/delete', { id: 'i', etag: 'e' }],
    ['GET', '/api/google/docs/find?name=x', undefined],
    ['GET', '/api/google/docs/read?id=d&from=3', undefined],
    ['POST', '/api/google/docs/edit', { id: 'd', revision: 'r', edits: [] }],
  ]);
});
