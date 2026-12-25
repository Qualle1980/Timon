/**
 * The morning line of the night shift: only the signed-in owner sees it, answers it and opens its
 * files; a yes notes an open item and publishes nothing.
 *
 * `npm test -- src/plugins-bundled/http/night-shift-routes.test.ts`
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-night-routes-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const TOKEN = 'witness-daemon-token-night-shift';
writeFileSync(join(process.env.TIMON_HOME, 'daemon-token'), TOKEN, { encoding: 'utf8', mode: 0o600 });

const { createDaemonAuthMiddleware } = await import('./auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerNightShiftRoutes } = await import('./night-shift-routes.js');
const { SESSION_COOKIE } = await import('../../users/session.js');
const { dbApi } = await import('../../db.js');
const store = await import('../../night-shift-store.js');

const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerNightShiftRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.close(); });

const setup = await fetch(`${base}/api/auth/setup`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'owner-night@example.com', name: 'Owner', password: 'owner-secret-1' }),
});
const cookie = setup.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]!;
const owner = { cookie, origin: base };

beforeEach(() => { store.resetNightShiftForTest(); });

function night(state: 'done' | 'partial' = 'done') {
  const folder = mkdtempSync(join(tmpdir(), 'timon-night-folder-'));
  writeFileSync(join(folder, 'film.mp4'), 'film bytes');
  const run = store.createNightRun({ runId: 'r', missionId: `m-${Math.random()}`, kind: 'video_idea', mode: 'on', folder, continuedFrom: null, startedAt: Date.now() });
  store.updateNightRun(run.id, { state, title: 'A film', summary: 'About it.', files: [join(folder, 'film.mp4')], started: true, advanced: true, endedAt: Date.now() });
  return { id: run.id, folder };
}

async function call(method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const bytes = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(bytes) as Record<string, unknown>; } catch { /* a file */ }
  return { status: res.status, json, text: bytes, headers: res.headers };
}

test('anonymous and the daemon token are refused on all three routes', async () => {
  const { id } = night();
  for (const [method, path, body] of [
    ['GET', '/api/night-shift', undefined],
    ['GET', `/api/night-shift/file/${id}/0`, undefined],
    ['POST', '/api/night-shift/decide', { id, decision: 'yes' }],
  ] as const) {
    const anonymous = await call(method, path, {}, body);
    assert.ok(anonymous.status === 401 || anonymous.status === 403, `${path}: ${anonymous.status}`);
    assert.equal((await call(method, path, { authorization: `Bearer ${TOKEN}` }, body)).status, 403, path);
  }
  assert.equal(store.getNightRun(id)!.decision, null);
});

test('the owner sees one line, with the files by number and name', async () => {
  assert.deepEqual((await call('GET', '/api/night-shift', owner)).json, { item: null });
  const { id } = night();
  const item = (await call('GET', '/api/night-shift', owner)).json.item as Record<string, unknown>;
  assert.equal(item.id, id);
  assert.equal(item.title, 'A film');
  assert.equal(item.canDecide, true);
  assert.deepEqual(item.files, [{ index: 0, name: 'film.mp4', media: 'video' }]);
  assert.equal(JSON.stringify(item).includes(tmpdir()), false, 'no path leaves');
});

test('an unfinished video offers no yes', async () => {
  const { id } = night('partial');
  const item = (await call('GET', '/api/night-shift', owner)).json.item as { canDecide: boolean; state: string };
  assert.deepEqual([item.state, item.canDecide], ['partial', false]);
  assert.equal((await call('POST', '/api/night-shift/decide', owner, { id, decision: 'yes' })).status, 409);
});

test('a file is served to the owner, and not once it became a link or has another number', async () => {
  const { id, folder } = night();
  const file = await call('GET', `/api/night-shift/file/${id}/0`, owner);
  assert.equal(file.status, 200);
  assert.equal(file.text, 'film bytes');
  assert.match(file.headers.get('content-type') ?? '', /^video\/mp4/);
  assert.equal(file.headers.get('content-disposition'), 'inline; filename="film.mp4"');
  assert.equal((await call('GET', `/api/night-shift/file/${id}/1`, owner)).status, 404);
  const outside = mkdtempSync(join(tmpdir(), 'timon-night-outside-'));
  mkdirSync(join(outside, 'film.mp4'));
  store.updateNightRun(id, { files: [join(outside, 'film.mp4')] });
  assert.equal((await call('GET', `/api/night-shift/file/${id}/0`, owner)).status, 404);
  assert.ok(folder);
});

test('yes notes one open item for the General; no stores the refusal; a second answer is refused', async () => {
  const open = () => dbApi.listProjectTodo({ status: 'open', limit: 100 });
  const before = open().length;
  const yes = night();
  assert.equal((await call('POST', '/api/night-shift/decide', owner, { id: yes.id, decision: 'yes', label: 'Night shift: prepare the publishing package' })).status, 200);
  assert.equal(open().length, before + 1);
  const todo = open().find((t) => t.text.includes('A film'))!;
  assert.match(todo.text, /prepare the publishing package: A film/);
  assert.ok(todo.notes?.includes(yes.folder));
  assert.equal((await call('POST', '/api/night-shift/decide', owner, { id: yes.id, decision: 'no' })).status, 409);
  const no = night();
  assert.equal((await call('POST', '/api/night-shift/decide', owner, { id: no.id, decision: 'no' })).status, 200);
  assert.equal(store.getNightRun(no.id)!.decision, 'no');
  assert.equal(open().length, before + 1);
});

test('a cross-site answer is refused', async () => {
  const { id } = night();
  const res = await call('POST', '/api/night-shift/decide', { cookie, origin: 'https://elsewhere.example' }, { id, decision: 'yes' });
  assert.equal(res.status, 403);
});
