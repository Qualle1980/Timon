/**
 * A person archives a mission for themselves: it leaves their lists and
 * nobody else's, comes back with `archived=only`, and nothing else moves
 * (status, pin, search index). A session or a paired device may archive.
 * Agents, plugin jobs and the daemon token have no archive: they keep
 * listing every mission and cannot archive one. An anonymous request is
 * refused.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { postTestAccount } from '../../../tests/helpers/accounts.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-archive-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerRoutes: registerMissionRoutes } = await import('./routes.js');
const { db, dbApi, missionListQuery } = await import('../../db.js');
const { SESSION_COOKIE } = await import('../../users/session.js');
const { hashApiToken, issueMissionApiToken } = await import('../../users/api-tokens.js');
const devices = await import('../../users/devices.js');

const TOKEN = 'witness-daemon-token';

const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerMissionRoutes(app);

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address() as AddressInfo;
const base = `http://127.0.0.1:${port}`;
test.after(() => { server.close(); });

type ListBody = { missions: Array<{ id: string; archived: boolean; archived_at: number | null }> };

function sessionCookie(res: Response): string | undefined {
  for (const line of res.headers.getSetCookie()) {
    const match = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;]+)`).exec(line);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  return undefined;
}

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; cookie?: string; bearer?: string } = {},
): Promise<{ status: number; json: unknown; res: Response }> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  return { status: res.status, json: await res.json(), res };
}

async function login(email: string, password: string): Promise<string> {
  const res = await call('POST', '/api/auth/login', { body: { email, password } });
  const cookie = sessionCookie(res.res);
  assert.ok(cookie, `no session for ${email}`);
  return cookie;
}

async function ids(path: string, opts: { cookie?: string; bearer?: string }): Promise<Map<string, boolean>> {
  const r = await call('GET', path, opts);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return new Map((r.json as ListBody).missions.map((m) => [m.id, m.archived]));
}

const setup = await call('POST', '/api/auth/setup', {
  body: { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' },
});
assert.equal(setup.status, 201);
const adminId = (setup.json as { user: { id: string } }).user.id;
const created = await postTestAccount(dbApi, { email: 'bea@example.com', name: 'Bea', password: 'bea-secret' });
assert.equal(created.status, 201);
const beaId = (created.json as { user: { id: string } }).user.id;

const adminMission = randomUUID();
dbApi.createMission(adminMission, 'admin.agent', 'admin only', undefined, adminId);
const beaMission = randomUUID();
dbApi.createMission(beaMission, 'bea.agent', 'bea only', undefined, beaId);
const admin = await login('admin@example.com', 'admin-secret');
const bea = await login('bea@example.com', 'bea-secret');

const pairing = devices.issuePairingCode(adminId);
const redeemed = devices.redeemPairingCode({ code: pairing.code, name: 'desk', ip: '127.0.0.1', userAgent: 'test' });
assert.equal(redeemed.kind, 'ok');
const deviceToken = redeemed.kind === 'ok' ? redeemed.token : '';

const pluginToken = randomBytes(32).toString('base64url');
dbApi.createApiToken({ tokenHash: hashApiToken(pluginToken), userId: null, scope: 'plugin:archive-probe', label: 'plugin' });
const missionToken = issueMissionApiToken(adminMission);

test('an anonymous request can neither archive, restore nor list', async () => {
  assert.equal((await call('POST', `/api/missions/${adminMission}/archive`, { body: {} })).status, 401);
  assert.equal((await call('POST', `/api/missions/${adminMission}/unarchive`, { body: {} })).status, 401);
  assert.equal((await call('GET', '/api/missions?archived=only')).status, 401);
  assert.equal(dbApi.missionArchivedAt(adminId, adminMission), null);
});

test('the daemon token, a mission token and a plugin token have no archive of their own', async () => {
  for (const bearer of [TOKEN, missionToken, pluginToken]) {
    const r = await call('POST', `/api/missions/${adminMission}/archive`, { body: {}, bearer });
    assert.equal(r.status, 403, bearer.slice(0, 8));
    assert.equal((r.json as { code?: string }).code, 'archive_person_only');
  }
  assert.equal(dbApi.missionArchivedAt(adminId, adminMission), null);
});

test('a malformed archive request is a 400', async () => {
  assert.equal((await call('POST', `/api/missions/${adminMission}/archive`, { body: { at: 1 }, cookie: admin })).status, 400);
  assert.equal((await call('GET', '/api/missions?archived=yes', { cookie: admin })).status, 400);
});

test('a person cannot archive a mission they cannot see', async () => {
  const r = await call('POST', `/api/missions/${adminMission}/archive`, { body: {}, cookie: bea });
  assert.equal(r.status, 404);
  assert.equal(dbApi.missionArchivedAt(beaId, adminMission), null);
});

test('a paired device archives for the same account as its session', async () => {
  const deviceMission = randomUUID();
  dbApi.createMission(deviceMission, 'admin.agent', 'from the device', undefined, adminId);
  const r = await call('POST', `/api/missions/${deviceMission}/archive`, { body: {}, bearer: deviceToken });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((r.json as { archived: boolean }).archived, true);
  assert.equal(typeof (r.json as { archived_at: unknown }).archived_at, 'number');
  assert.ok(!(await ids('/api/missions', { cookie: admin })).has(deviceMission));
  assert.equal((await ids('/api/missions?archived=only', { cookie: admin })).get(deviceMission), true);
});

test('archiving hides the mission from its archiver only, and changes nothing else', async () => {
  const before = dbApi.getMission(beaMission);
  dbApi.setMissionPinned(beaMission, true);
  const searchRows = () => (db.prepare(`SELECT COUNT(*) AS n FROM mission_search WHERE mission_id = ?`).get(beaMission) as { n: number }).n;
  const indexedBefore = searchRows();

  const r = await call('POST', `/api/missions/${beaMission}/archive`, { body: {}, cookie: admin });
  assert.equal(r.status, 200);
  assert.equal((r.json as { archived: boolean }).archived, true);
  assert.equal(typeof (r.json as { archived_at: unknown }).archived_at, 'number');

  const hidden = await ids('/api/missions', { cookie: admin });
  assert.ok(!hidden.has(beaMission));
  assert.ok(hidden.has(adminMission));
  const only = await ids('/api/missions?archived=only', { cookie: admin });
  assert.equal(only.get(beaMission), true);
  const listed = await call('GET', '/api/missions?archived=include', { cookie: admin });
  const row = (listed.json as ListBody).missions.find((m) => m.id === beaMission);
  assert.equal(row?.archived, true);
  assert.equal(typeof row?.archived_at, 'number');
  assert.equal((listed.json as ListBody).missions.find((m) => m.id === adminMission)?.archived, false);

  assert.equal((await ids('/api/missions', { cookie: bea })).get(beaMission), false);
  assert.equal((await ids('/api/missions?archived=only', { cookie: bea })).size, 0);
  assert.ok((await ids('/api/missions', { bearer: TOKEN })).has(beaMission));
  const asDaemon = await call('GET', '/api/missions?archived=include', { bearer: TOKEN });
  assert.equal((asDaemon.json as ListBody).missions.find((m) => m.id === beaMission)?.archived, false);

  const after = dbApi.getMission(beaMission);
  assert.equal(after?.status, before?.status);
  assert.equal(after?.mission, before?.mission);
  assert.equal(after?.pinned, 1);
  assert.equal(searchRows(), indexedBefore);
});

test('restoring brings the mission back into the list', async () => {
  const restored = randomUUID();
  dbApi.createMission(restored, 'admin.agent', 'comes back', undefined, adminId);
  await call('POST', `/api/missions/${restored}/archive`, { body: {}, cookie: admin });
  assert.ok(!(await ids('/api/missions', { cookie: admin })).has(restored));
  const r = await call('POST', `/api/missions/${restored}/unarchive`, { body: {}, cookie: admin });
  assert.equal(r.status, 200);
  assert.equal((r.json as { archived: boolean }).archived, false);
  assert.equal((r.json as { archived_at: unknown }).archived_at, null);
  assert.equal(dbApi.missionArchivedAt(adminId, restored), null);
  assert.ok((await ids('/api/missions', { cookie: admin })).has(restored));
});

test('pinning for retention does not take a mission out of the archive', async () => {
  const pinned = randomUUID();
  dbApi.createMission(pinned, 'admin.agent', 'stays archived when pinned', undefined, adminId);
  await call('POST', `/api/missions/${pinned}/archive`, { body: {}, cookie: admin });
  const pin = await call('PUT', `/api/missions/${pinned}/pin`, { body: { pinned: true }, cookie: admin });
  assert.equal(pin.status, 200, JSON.stringify(pin.json));
  assert.equal(dbApi.getMission(pinned)?.pinned, 1);
  assert.ok(dbApi.missionArchivedAt(adminId, pinned) !== null);
  assert.ok(!(await ids('/api/missions', { cookie: admin })).has(pinned));
});

test('without a person, only is empty and hide filters nothing', () => {
  assert.equal(missionListQuery(undefined, undefined, null, undefined, { archived: 'only' }), 'none');
  assert.equal(missionListQuery(undefined, undefined, null, undefined, { archived: 'hide' }), 'all');
  const scoped = missionListQuery(undefined, undefined, null, undefined, { archived: 'hide', archivedFor: adminId });
  assert.ok(scoped !== 'all' && scoped !== 'none');
  assert.match(scoped.sql, /NOT EXISTS \(SELECT 1 FROM mission_user_state/);
});

test('the archive probe uses the primary key, not a scan', () => {
  const query = missionListQuery(undefined, undefined, null, undefined, { archived: 'hide', archivedFor: adminId });
  assert.ok(query !== 'all' && query !== 'none');
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params, 10) as { detail: string }[])
    .map((row) => row.detail).filter((detail) => detail.includes('mission_user_state'));
  assert.ok(plan.length > 0, 'the archive table is not in the plan');
  for (const detail of plan) assert.match(detail, /USING (COVERING )?(PRIMARY KEY|INDEX sqlite_autoindex_mission_user_state)/, detail);
});

test('deleting a mission drops its archive rows', () => {
  const gone = randomUUID();
  dbApi.createMission(gone, 'admin.agent', 'short-lived', undefined, adminId);
  dbApi.setMissionArchived(adminId, gone, true);
  db.prepare(`DELETE FROM missions WHERE id = ?`).run(gone);
  assert.equal(dbApi.missionArchivedAt(adminId, gone), null);
});

test('the chat default pick skips the person archived missions, not anyone else', async () => {
  const older = randomUUID();
  const newer = randomUUID();
  dbApi.createMission(older, 'pick.agent', 'older', undefined, adminId);
  dbApi.createMission(newer, 'pick.agent', 'newer', undefined, adminId);
  db.prepare(`UPDATE missions SET started_at = ?, status = 'completed' WHERE id = ?`).run(1_000, older);
  db.prepare(`UPDATE missions SET started_at = ?, status = 'completed' WHERE id = ?`).run(2_000, newer);
  const latest = async (opts: { cookie?: string; bearer?: string }) =>
    ((await call('GET', '/api/missions/latest?agent=pick.agent', opts)).json as { mission: { id: string } | null }).mission?.id;
  assert.equal(await latest({ cookie: admin }), newer);
  await call('POST', `/api/missions/${newer}/archive`, { body: {}, cookie: admin });
  assert.equal(await latest({ cookie: admin }), older);
  assert.equal(await latest({ bearer: TOKEN }), newer, 'the CLI has no archive');
  assert.equal((await call('GET', '/api/missions/latest?agent=pick.agent')).status, 401);
});

test('search still finds an archived mission, flagged for its archiver only', async () => {
  const found = randomUUID();
  dbApi.createMission(found, 'admin.agent', 'archiveprobeunique', undefined, adminId);
  await call('POST', `/api/missions/${found}/archive`, { body: {}, cookie: admin });
  const find = async (opts: { cookie?: string; bearer?: string }) => {
    const r = await call('GET', '/api/missions/search?q=archiveprobeunique', opts);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return (r.json as { hits: { mission_id: string; archived: boolean }[] }).hits.find((x) => x.mission_id === found);
  };
  assert.equal((await find({ cookie: admin }))?.archived, true);
  assert.equal((await find({ bearer: TOKEN }))?.archived, false, 'the CLI has no archive');
});
