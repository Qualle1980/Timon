/**
 * P13 S2-2a — the General's routes (design Kap. 2 "HTTP", 2.1, 2.3): person and owner only,
 * 404 while off, 409 on the old send/steer routes of a General mission, the reserved source
 * channel and the settings guard. `host.spawn` is a fake child: no provider CLI runs.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { getHost } = await import('./host/index.js');
const { upsertAgent, killAgent } = await import('./agent.js');
const { dbApi, generalStore } = await import('./db.js');
const { setSetting, invalidateSettingsCache, settingStr } = await import('./settings.js');
const { registerGeneralRoutes } = await import('./plugins-bundled/general/routes.js');
const { registerRoutes: registerMissionRoutes } = await import('./plugins-bundled/missions/routes.js');
const { startGeneralQueue } = await import('./general-port.js');
const { handleSpawn } = await import('./http-helpers.js');

const host = getHost();
host.spawn = (() => {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 8100; child.exitCode = null; child.signalCode = null;
  child.stdin.resume();
  child.kill = (() => { setImmediate(() => { child.exitCode = 143; child.emit('exit', 143); child.emit('close', 143); }); return true; }) as typeof child.kill;
  return child;
}) as typeof host.spawn;

{
  const { mountOfficialProviders, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
  await mountOfficialProviders();
  await stubCodexSignIn();
}

const AGENT = 's22-general';
upsertAgent({
  name: AGENT, system_prompt: 'witness — does nothing.',
  config: { cwd: tmpdir(), backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
});
const missions: string[] = [];
const stop = startGeneralQueue();
after(() => { stop(); for (const id of missions) killAgent(id, { source: 'test' }); });

function mode(v: string): void { setSetting('TIMON_GENERAL', v); invalidateSettingsCache(); }

type Who = { kind: 'session' | 'device' | 'api-token' | 'daemon-token'; userId: string; superadmin?: boolean };

async function call(who: Who, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { auth: unknown }).auth = {
      kind: who.kind, user: { id: who.userId, email: `${who.userId}@x`, role: 'admin' }, isSuperadmin: who.superadmin === true,
    };
    next();
  });
  registerGeneralRoutes(app);
  registerMissionRoutes(app);
  app.post('/api/agents/spawn', handleSpawn);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  } finally {
    server.close();
  }
}

function person(): { userId: string; generalId: string } {
  const userId = `u-${randomUUID().slice(0, 8)}`;
  const generalId = `g-${randomUUID().slice(0, 8)}`;
  generalStore.ensureInstance({ id: generalId, ownerUserId: userId, agentName: AGENT, now: Date.now() });
  return { userId, generalId };
}
const msg = (text: string) => ({ text, idempotencyKey: randomUUID(), surface: 'desktop' });

test('off: every General route answers 404 general_off', async () => {
  mode('off');
  const { userId } = person();
  const me: Who = { kind: 'session', userId };
  assert.equal((await call(me, 'POST', '/api/general/submit', msg('hi'))).body.code, 'general_off');
  assert.equal((await call(me, 'GET', '/api/general/state')).status, 404);
  assert.equal((await call(me, 'GET', `/api/general/turns/${randomUUID()}`)).status, 404);
});

test('a mission or daemon token with the owner identity is refused (wrong: identity alone opens the General)', async () => {
  mode('on');
  const { userId, generalId } = person();
  for (const kind of ['api-token', 'daemon-token'] as const) {
    const r = await call({ kind, userId }, 'POST', '/api/general/submit', msg('hi'));
    assert.equal(r.status, 403, kind);
    assert.equal(r.body.code, 'general_not_person');
  }
  assert.equal(generalStore.listInbox(generalId).length, 0, 'nothing stored');
});

test('submit, then read the turn and the state as the owner; another person sees 404', async () => {
  mode('on');
  const { userId, generalId } = person();
  const me: Who = { kind: 'session', userId };
  const r = await call(me, 'POST', '/api/general/submit', msg('first question'));
  assert.equal(r.status, 202);
  const turn = r.body.turn as { id: string; missionId: string };
  missions.push(turn.missionId);
  const read = await call(me, 'GET', `/api/general/turns/${turn.id}`);
  assert.equal(read.status, 200);
  assert.equal((read.body.turn as { id: string }).id, turn.id);
  assert.ok(!('fingerprint' in (read.body.turn as object)), 'no fingerprint in the view');
  const st = await call({ kind: 'device', userId }, 'GET', '/api/general/state');
  assert.equal((st.body.instance as { id: string }).id, generalId);
  assert.equal(st.body.personId, userId, 'the app keys this browser chat history by the verified person (p13s7codex1 H1)');
  const other = person();
  assert.equal((await call({ kind: 'session', userId: other.userId }, 'GET', `/api/general/turns/${turn.id}`)).status, 404);
});

test('submit validates the body: unknown surface, missing key, bad replyTo, unknown mode are 400', async () => {
  mode('on');
  const { userId } = person();
  const me: Who = { kind: 'session', userId };
  for (const body of [{ text: 'x', idempotencyKey: 'k', surface: 'fax' }, { text: 'x', surface: 'desktop' }, { ...msg('x'), replyTo: -1 }, { ...msg('x'), replyTo: { valueOf: null, toString: null } }, { ...msg('x'), replyTo: true }, { ...msg('x'), replyTo: [5] }, { ...msg('x'), mode: 'redirect' }, { ...msg('x'), mode: 1 }, { ...msg('x'), attachments: 'file' }]) {
    const r = await call(me, 'POST', '/api/general/submit', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.code, 'general_input_invalid');
  }
});

test('the old send/steer/model routes on a General mission are 409 general_use_submit; a plain mission is untouched', async () => {
  // Wrong variant: the old chat route opens a turn on the General past its queue.
  mode('on');
  const { userId, generalId } = person();
  const missionId = randomUUID();
  dbApi.createMission(missionId, AGENT, 'the General', { channel: 'general' });
  generalStore.linkGeneralMission({ generalId, missionId, now: Date.now() });
  const me: Who = { kind: 'session', userId };
  for (const path of [`/api/agents/${missionId}/send`, `/api/missions/${missionId}/steer`, `/api/missions/${missionId}/model`, `/api/missions/${missionId}/compact`]) {
    const r = await call(me, 'POST', path, { input: 'go' });
    assert.equal(r.status, 409, path);
    assert.equal(r.body.code, 'general_use_submit', path);
  }
  const plain = randomUUID();
  dbApi.createMission(plain, AGENT, 'a plain chat');
  const r = await call(me, 'POST', `/api/missions/${plain}/steer`, { input: 'go' });
  assert.notEqual(r.body.code, 'general_use_submit');
});

test('source_channel general is reserved on a spawn (wrong: a caller labels its own mission as the General)', async () => {
  mode('on');
  const { userId } = person();
  const r = await call({ kind: 'session', userId, superadmin: true }, 'POST', '/api/agents/spawn', { agent: AGENT, mission: 'hi', source_channel: 'general' });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'source_channel_reserved');
});

test('settings guard: only a person changes TIMON_GENERAL (wrong: the General switches itself on)', async () => {
  const { registerRoutes: registerSettingsRoutes } = await import('./plugins-bundled/settings/routes.js');
  mode('off');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { auth: unknown }).auth = { kind: 'api-token', user: { id: 'u-x', email: 'x@x', role: 'admin' }, isSuperadmin: true };
    next();
  });
  registerSettingsRoutes(app as never);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/settings/TIMON_GENERAL`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'on' }),
    });
    assert.equal(r.status, 403);
  } finally { server.close(); }
  invalidateSettingsCache();
  assert.equal(settingStr('TIMON_GENERAL'), 'off');
});

test('p13s7codex3 H2: submit names the person; a submit for another expected person is 409 general_person_changed, nothing stored', async () => {
  mode('on');
  const { userId, generalId } = person();
  const me: Who = { kind: 'session', userId };
  const refused = await call(me, 'POST', '/api/general/submit', { ...msg('written by the previous account'), expectedPersonId: 'u-previous' });
  assert.equal(refused.status, 409, 'wrong: a tab of the previous account sends under the new session');
  assert.equal(refused.body.code, 'general_person_changed');
  assert.equal(generalStore.listInbox(generalId).length, 0, 'nothing stored');
  for (const bad of [5, { id: userId }, '']) {
    const r = await call(me, 'POST', '/api/general/submit', { ...msg('x'), expectedPersonId: bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  const ok = await call(me, 'POST', '/api/general/submit', { ...msg('mine'), expectedPersonId: userId });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.personId, userId, 'the receipt names the verified person');
  missions.push((ok.body.turn as { missionId: string }).missionId);
});

test('p13s7codex4 H1/M3: state and turn reads are bound to the expected person (409) and name the verified one', async () => {
  mode('on');
  const { userId, generalId } = person();
  const me: Who = { kind: 'session', userId };
  const id = randomUUID();
  const reserved = generalStore.reserveTurn({
    id, generalId, ownerUserId: userId, kind: 'person', idemKey: randomUUID(), fingerprint: 'f',
    surface: 'desktop', mode: null, inputText: 'bound', now: Date.now(),
  });
  assert.equal(reserved.kind, 'reserved');
  for (const path of ['/api/general/state', `/api/general/turns/${id}`]) {
    const foreign = await call(me, 'GET', `${path}?person=u-previous`);
    assert.equal(foreign.status, 409, `wrong: ${path} answers for the new session to a page of the previous account`);
    assert.equal(foreign.body.code, 'general_person_changed');
    const own = await call(me, 'GET', `${path}?person=${encodeURIComponent(userId)}`);
    assert.equal(own.status, 200, path);
    assert.equal(own.body.personId, userId, `${path} names the verified person`);
  }
});

test('p13s7codex5 M3: the answer read of a mission is bound to the expected person when the page names one', async () => {
  mode('on');
  const { userId } = person();
  // A superadmin reads any mission: mission scoping alone lets the new session read the old page's answer.
  const me: Who = { kind: 'session', userId, superadmin: true };
  const missionId = randomUUID();
  dbApi.createMission(missionId, AGENT, 'a conversation');
  const foreign = await call(me, 'GET', `/api/missions/${missionId}?after=1&person=u-previous`);
  assert.equal(foreign.status, 409, "wrong: a page of the previous account reads an answer under the new session");
  assert.equal(foreign.body.code, 'general_person_changed');
  assert.equal((await call(me, 'GET', `/api/missions/${missionId}?after=1&person=${encodeURIComponent(userId)}`)).status, 200);
  assert.equal((await call(me, 'GET', `/api/missions/${missionId}?after=1`)).status, 200, 'without ?person= no check');
});
