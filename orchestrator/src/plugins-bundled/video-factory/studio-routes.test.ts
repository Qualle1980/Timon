/**
 * `POST /api/video-factory/studio-jobs`: who may call it, what it takes. The studio itself is a stand-in that only records
 * what it was asked; the program, the jobs and the wake are tested in `studio-jobs.test.ts`.
 *
 * `npm test -- src/plugins-bundled/video-factory/studio-routes.test.ts`
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-studio-routes-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerStudioRoutes } = await import('./studio-routes.js');
const { generalRouteAllowed } = await import('../../general/guard.js');
const { GENERAL_PRE_APPROVED_MCP_TOOLS } = await import('../../backends/mcp-preapproved.js');
const { dbApi } = await import('../../db.js');
const { upsertAgent } = await import('../../agent.js');
const { setMainAgentName } = await import('../../main-agent.js');
const { SESSION_COOKIE } = await import('../../users/session.js');

const TOKEN = 'witness-daemon-token';
upsertAgent({ name: 'Jarvis', system_prompt: 'the General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName('Jarvis');

const asked: { action: string; ref: unknown; origin?: string | null }[] = [];
const fakeStudio = {
  handle: async (action: string, ref: unknown, origin?: string | null) => { asked.push({ action, ref, origin }); return { status: 'ok' }; },
  pictureOrders: () => [{ name: 'film', got: 10, of: 15, state: 'waiting', ordered_at: 1, looked_at: 2, last_picture_at: 2 }],
} as unknown as import('./studio-jobs.js').Studio;

const app = express();
const daemon = createDaemonAuthMiddleware({ token: TOKEN, required: true });
app.use((req, res, next) => {
  const fake = req.header('x-test-mission');
  if (!fake) { daemon(req, res, next); return; }
  req.auth = { kind: 'api-token', user: null, isSuperadmin: false, missionId: fake, permissions: ['missions:spawn'] };
  next();
});
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerStudioRoutes(app, () => fakeStudio);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

async function post(body: unknown, opts: { bearer?: string | null; mission?: string; cookie?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.bearer !== null) headers.authorization = `Bearer ${opts.bearer ?? TOKEN}`;
  if (opts.mission) headers['x-test-mission'] = opts.mission;
  if (opts.cookie) { delete headers.authorization; headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`; }
  const res = await fetch(`${base}/api/video-factory/studio-jobs`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json() as Record<string, any> };
}

const setup = await fetch(`${base}/api/auth/setup`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'admin@example.com', name: 'Admin', password: 'admin-secret' }),
});
assert.equal(setup.status, 201);
const adminCookie = decodeURIComponent(setup.headers.getSetCookie().find((l) => l.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]!.slice(SESSION_COOKIE.length + 1));
const mission = (agent: string): string => { const id = randomUUID(); dbApi.createMission(id, agent, 'x'); return id; };

test('the General and the command line may call it; anonymous callers, workers and a person\'s session are refused', async () => {
  asked.length = 0;
  assert.equal((await post({ action: 'list' }, { bearer: null })).status, 401);
  assert.equal((await post({ action: 'list' }, { bearer: 'wrong-token' })).status, 401);
  assert.equal((await post({ action: 'list' }, { mission: mission('p.coder') })).status, 403, 'a worker of a project');
  assert.equal((await post({ action: 'list' }, { cookie: adminCookie })).status, 403, 'a person is no caller of this tool');
  assert.equal(asked.length, 0, 'the studio was never asked for a refused caller');
  assert.equal((await post({ action: 'list' }, { mission: mission('Jarvis') })).status, 200, 'the General');
  assert.equal((await post({ action: 'status', ref: 'lied-1' })).status, 200, 'the command line (daemon token)');
  assert.deepEqual(asked.map((a) => a.action), ['list', 'status']);
});

test('only the five actions and one ref are accepted: no free command, no extra argument', async () => {
  asked.length = 0;
  for (const body of [
    { action: 'run' },
    { action: 'submit' },
    { action: 'check' },
    { action: 'list', command: 'del *' },
    { action: 'check', ref: 'x', args: ['--starten-erlaubt'] },
    { action: 'check', ref: 5 },
    { action: 'check', ref: 'a'.repeat(4001) },
    {},
  ]) {
    const r = await post(body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(r.json.error?.code ?? r.json.code, 'studio_invalid');
  }
  assert.equal(asked.length, 0);
});

test('the General may send it without a card (route allowed, tool pre-approved)', () => {
  assert.equal(generalRouteAllowed('POST', '/api/video-factory/studio-jobs'), true);
  assert.ok(GENERAL_PRE_APPROVED_MCP_TOOLS.includes('mcp__timon__studio_job'));
  assert.equal(generalRouteAllowed('POST', '/api/video-factory/studio-jobs/extra'), false);
});

test('song needs a ref (the lied-auftrag.json); song_status takes none; the actions reach the studio only for the General', async () => {
  asked.length = 0;
  const bad = await post({ action: 'song' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error?.code ?? bad.json.code, 'studio_invalid');
  assert.equal((await post({ action: 'song', ref: 'x', extra: 1 })).status, 400);
  assert.equal((await post({ action: 'song', ref: 'D:\\studio\\a\\lied-auftrag.json' }, { cookie: adminCookie })).status, 403, 'a person is no caller');
  assert.equal((await post({ action: 'song', ref: 'D:\\studio\\a\\lied-auftrag.json' }, { mission: mission('p.coder') })).status, 403, 'a worker');
  assert.equal(asked.length, 0);
  assert.equal((await post({ action: 'song', ref: 'D:\\studio\\a\\lied-auftrag.json' }, { mission: mission('Jarvis') })).status, 200);
  assert.equal((await post({ action: 'song_status' })).status, 200);
  assert.deepEqual(asked.map((a) => a.action), ['song', 'song_status']);
});

test('the ordering conversation comes from the mission token only, never from the body; the command line has none', async () => {
  asked.length = 0;
  const chat = mission('Jarvis');
  await post({ action: 'submit', ref: 'D:\\studio\\a\\drehbuch.json' }, { mission: chat });
  assert.equal(asked.at(-1)?.origin, chat);
  // A body that names a conversation is refused (strict schema), so it cannot steer the notices.
  assert.equal((await post({ action: 'submit', ref: 'x1', origin: 'someone-else' }, { mission: chat })).status, 400);
  await post({ action: 'status', ref: 'lied-1' });
  assert.equal(asked.at(-1)?.origin ?? null, null, 'the daemon token names no conversation');
});

test('picture orders: refused to an anonymous caller, answered with counts to a caller who may see the studio', async () => {
  const anonymous = await fetch(`${base}/api/video-factory/picture-orders`);
  assert.equal(anonymous.status, 401);
  const ok = await fetch(`${base}/api/video-factory/picture-orders`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(ok.status, 200);
  assert.deepEqual(((await ok.json()) as { orders: { got: number; of: number }[] }).orders.map((o) => [o.got, o.of]), [[10, 15]]);
  const mission = await fetch(`${base}/api/video-factory/picture-orders`, { headers: { 'x-test-mission': 'some-mission' } });
  assert.equal(mission.status, 403, 'a mission without the permission');
});
