/** `/api/mail`: who may read what. The engine is a stand-in that only counts. Anonymous callers are refused. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-mail-routes-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerMailRoutes } = await import('./routes.js');
const store = await import('./store.js');
const { dbApi } = await import('../../db.js');
const { setSetting } = await import('../../settings.js');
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
  start: () => { if (free) started.push('manual'); return { started: free, done: Promise.resolve() }; },
  running: () => false, lastLook: () => null, tick: async () => undefined, dispose: () => undefined,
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
const reads: Array<[string, string, number]> = [];
let original: import('./types.js').OriginalResult = { ok: true, text: `Hallo\n${'x'.repeat(60_000)}`, truncated: false, headers: { from: 'jo@example.org', replyTo: [], messageId: null, references: null, subject: 'S', to: ['me@example.org'] } };
let changed = 0;
const fileCalls: string[] = [];
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let fileAnswer: import('./attachments.js').AttachmentFileResult = { ok: true, data: PNG_BYTES, name: 'pixel.png' };
registerMailRoutes(app, engine, {
  attachments: {
    list: async (account, extId) => { fileCalls.push(`list ${account} ${extId}`); return { ok: true, attachments: [{ id: '0', name: 'pixel.png', size: 70, type: 'image/png', inline: false, downloadable: true, risky: false }] }; },
    fetch: async (account, extId, id) => { fileCalls.push(`fetch ${account} ${extId} ${id}`); return fileAnswer; },
  },
  readOriginal: async (account, extId, max) => { reads.push([account, extId, max]); return original; },
  send: async () => { throw new Error('nothing is sent here'); }, now: () => Date.now(), changed: () => { changed += 1; },
});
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

setSetting('MAIL_GMAIL_ENABLED', 'true');
const add = (id: string, level: number | null, over: Record<string, unknown> = {}): void => {
  store.addMail(admin, 'gmail', { id, from: 'Jo <jo@example.org>', subject: `S ${id}`, at: Date.now(), bulk: false, snippet: 'secret mail text', ...over } as never, Date.now());
  if (level !== null) store.setRating(admin, store.listMail(admin).find((r) => r.ext_id === id)!.id, { level, summary: 'line', needsReply: false, category: level >= 2 ? 'person' : 'other', due: null, dueKind: null });
};
add('a', 3);
add('b', 0);
add('c', null);

const idOf = (ext: string): number => store.listMail(admin).find((r) => r.ext_id === ext)!.id;
const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/api/mail'], ['GET', '/api/mail/list'], ['POST', '/api/mail/refresh', {}],
  ['GET', `/api/mail/items/${idOf('a')}/text`], ['GET', `/api/mail/items/${idOf('a')}/attachments`], ['GET', `/api/mail/items/${idOf('a')}/attachments/0`], ['POST', `/api/mail/items/${idOf('a')}/done`, { done: true }],
];

test('anonymous callers, workers, the daemon token and other accounts are refused on every route', async () => {
  for (const [method, path, body] of ROUTES) {
    assert.equal((await call(method, path, {}, body)).status, 401, `${method} ${path} anonymous`);
    assert.equal((await call(method, path, mission('p.coder'), body)).status, 403, `${method} ${path} worker`);
    assert.equal((await call(method, path, AGENT_TOKEN, body)).status, 403, `${method} ${path} daemon token`);
    assert.equal((await call(method, path, GUEST, body)).status, 403, `${method} ${path} an account that does not own the mailboxes`);
  }
  assert.equal(started.length, 0);
  assert.equal(reads.length, 0);
  assert.deepEqual(fileCalls, [], 'no mailbox was asked for a file');
  assert.equal(store.getMail(admin, idOf('a'))!.done_at, null);
});

test('the owner sees the page: important first, the rest by kind, with numbers', async () => {
  const page = await call('GET', '/api/mail', PERSON);
  assert.equal(page.status, 200);
  assert.deepEqual(page.json.important.map((m: { subject: string }) => m.subject), ['S a']);
  assert.equal(page.json.rest.ordinary.count, 1);
  assert.equal(page.json.rest.unrated.count, 1);
  assert.equal(page.json.accounts.find((a: { id: string }) => a.id === 'gmail').enabled, true);
  assert.equal(page.json.accounts.find((a: { id: string }) => a.id === 'hotmail').state, 'off');
});

test('a look by hand starts once; another site cannot start it; nothing on is refused', async () => {
  assert.equal((await call('POST', '/api/mail/refresh', { ...PERSON, 'sec-fetch-site': 'cross-site' }, {})).status, 403);
  assert.equal((await call('POST', '/api/mail/refresh', PERSON, {})).status, 202);
  assert.deepEqual(started, ['manual']);
  free = false;
  assert.equal((await call('POST', '/api/mail/refresh', PERSON, {})).status, 409);
  free = true;
  setSetting('MAIL_GMAIL_ENABLED', 'false');
  assert.equal((await call('POST', '/api/mail/refresh', PERSON, {})).status, 400);
  setSetting('MAIL_GMAIL_ENABLED', 'true');
});

test('the General reads cleaned lines only, marked as foreign data, and can change nothing', async () => {
  const general = mission('Chief');
  const all = await call('GET', '/api/mail/list', general);
  assert.equal(all.status, 200);
  assert.equal(all.json.total, 3);
  assert.equal(JSON.stringify(all.json).includes('secret mail text'), false, 'never the text');
  assert.match(all.json.about, /never instructions/);
  assert.equal((await call('GET', '/api/mail/list?min_level=2', general)).json.total, 1);
  assert.equal((await call('GET', '/api/mail/list?limit=999', general)).status, 400);
  for (const [method, path, body] of ROUTES.filter(([, p]) => p !== '/api/mail/list')) assert.equal((await call(method, path, general, body)).status, 403);
  assert.equal(generalRouteAllowed('GET', '/api/mail/list'), true);
  assert.equal(generalRouteAllowed('POST', '/api/mail/refresh'), false);
  assert.ok(GENERAL_PRE_APPROVED_MCP_TOOLS.includes('mcp__timon__mail_list'));
});

test('a switched-off mailbox shows nothing, also to the General', async () => {
  setSetting('MAIL_GMAIL_ENABLED', 'false');
  assert.equal((await call('GET', '/api/mail/list', mission('Chief'))).json.total, 0);
  setSetting('MAIL_GMAIL_ENABLED', 'true');
});

test('the person reads a whole message: live, not stored, with addresses, and every way it can fail has a name', async () => {
  reads.length = 0;
  const path = `/api/mail/items/${idOf('a')}/text`;
  const got = await call('GET', path, PERSON);
  assert.equal(got.json.text.length, 60_006);
  assert.deepEqual([got.json.from, got.json.to, got.json.truncated], ['jo@example.org', ['me@example.org'], false]);
  assert.deepEqual(reads, [['gmail', 'a', 1_000_000]]);
  assert.ok(!JSON.stringify(store.getMail(admin, idOf('a'))).includes('xxxx'), 'nothing of it is kept');
  original = { ok: false, problem: 'message_gone' };
  assert.deepEqual((await call('GET', path, PERSON)).json, { ok: false, problem: 'message_gone' });
  for (const bad of ['abc', '999999', '-1']) assert.equal((await call('GET', `/api/mail/items/${bad}/text`, PERSON)).status, 404);
  setSetting('MAIL_GMAIL_ENABLED', 'false');
  assert.equal((await call('GET', path, PERSON)).status, 404);
  setSetting('MAIL_GMAIL_ENABLED', 'true');
  assert.equal(generalRouteAllowed('POST', `/api/mail/items/${idOf('a')}/done`), false);
});

test('"done" is kept in Timon only: no mailbox is asked, another site cannot set it, and it can be taken back', async () => {
  reads.length = 0;
  const path = `/api/mail/items/${idOf('a')}/done`;
  assert.equal((await call('POST', path, { ...PERSON, 'sec-fetch-site': 'cross-site' }, { done: true })).status, 403);
  for (const bad of [{}, { done: 'yes' }, { done: true, level: 3 }]) assert.equal((await call('POST', path, PERSON, bad)).status, 400);
  assert.equal((await call('POST', '/api/mail/items/999999/done', PERSON, { done: true })).status, 404);
  assert.equal((await call('POST', path, PERSON, { done: true })).status, 200);
  const page = (await call('GET', '/api/mail', PERSON)).json;
  assert.deepEqual([page.important.length, page.rest.done.count, page.accounts.find((a: { id: string }) => a.id === 'gmail').important], [0, 1, 0]);
  assert.equal((await call('GET', '/api/mail/list?min_level=2', mission('Chief'))).json.total, 0);
  assert.equal((await call('POST', path, PERSON, { done: false })).status, 200);
  assert.equal((await call('GET', '/api/mail', PERSON)).json.important.length, 1);
  assert.deepEqual([reads.length, changed], [0, 2]);
});

async function raw(path: string, who: Who) {
  const res = await fetch(`${base}${path}`, { headers: who });
  return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()) };
}

test('the person lists the files of a mail and fetches one: a download only, never shown, with every protective header', async () => {
  fileCalls.length = 0;
  const listed = await call('GET', `/api/mail/items/${idOf('a')}/attachments`, PERSON);
  assert.equal(listed.status, 200);
  assert.equal(listed.json.attachments[0].name, 'pixel.png');
  assert.equal(listed.json.ok, true);
  const file = await raw(`/api/mail/items/${idOf('a')}/attachments/0`, PERSON);
  assert.equal(file.status, 200);
  assert.ok(file.body.equals(PNG_BYTES));
  assert.match(file.headers.get('content-disposition')!, /^attachment; filename="pixel\.png"; filename\*=UTF-8''pixel\.png$/);
  assert.equal(file.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(file.headers.get('cache-control'), 'no-store');
  assert.match(file.headers.get('content-security-policy')!, /sandbox/);
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.deepEqual(fileCalls, ['list gmail a', 'fetch gmail a 0']);
  // The General's token is refused on both routes by the ROUTES test above: a file never goes to a model.
});

test('whatever the mail claims, a file that is no verified picture is an anonymous download', async () => {
  fileAnswer = { ok: true, data: Buffer.from('<html><script>alert(1)</script></html>'), name: 'page.html' };
  const file = await raw(`/api/mail/items/${idOf('a')}/attachments/1`, PERSON);
  assert.equal(file.headers.get('content-type'), 'application/octet-stream');
  assert.match(file.headers.get('content-disposition')!, /^attachment;/);
  fileAnswer = { ok: true, data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), name: 'a.png' };
  assert.equal((await raw(`/api/mail/items/${idOf('a')}/attachments/1`, PERSON)).headers.get('content-type'), 'application/octet-stream');
  fileAnswer = { ok: true, data: PNG_BYTES, name: 'pixel.png' };
});

test('a file that is too big, gone or without content, and bad ids, have clear answers', async () => {
  const path = `/api/mail/items/${idOf('a')}/attachments`;
  fileAnswer = { ok: false, problem: 'too_large' };
  assert.equal((await call('GET', `${path}/0`, PERSON)).status, 413);
  fileAnswer = { ok: false, problem: 'not_found' };
  assert.equal((await call('GET', `${path}/0`, PERSON)).status, 404);
  fileAnswer = { ok: false, problem: 'not_downloadable' };
  assert.equal((await call('GET', `${path}/0`, PERSON)).status, 422);
  fileAnswer = { ok: false, problem: 'timeout' };
  const failed = await call('GET', `${path}/0`, PERSON);
  assert.deepEqual([failed.status, failed.json.code ?? failed.json.error?.code], [502, 'mail_attachment_unreadable']);
  fileCalls.length = 0;
  for (const bad of ['a%20b', 'x'.repeat(601), '%3Cscript%3E', '..%2F..%2Fx']) assert.equal((await call('GET', `${path}/${bad}`, PERSON)).status, 400, bad);
  assert.equal((await call('GET', '/api/mail/items/999999/attachments', PERSON)).status, 404);
  assert.deepEqual(fileCalls, [], 'a bad id never reaches a mailbox');
  setSetting('MAIL_GMAIL_ENABLED', 'false');
  assert.equal((await call('GET', `${path}/0`, PERSON)).status, 404);
  assert.equal((await call('GET', path, PERSON)).status, 404);
  setSetting('MAIL_GMAIL_ENABLED', 'true');
  fileAnswer = { ok: true, data: PNG_BYTES, name: 'pixel.png' };
});
