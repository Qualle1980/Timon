/**
 * Pin / hold: a pinned or General mission stays live for purge, and only a
 * person may change the pin. `npm test -- src/mission-pin.test.ts`
 */
import { createTestAccount } from '../tests/helpers/accounts.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-pin-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { db, dbApi, generalStore } = await import('./db.js');
const { missionLifetime } = await import('./plugins-bundled/missions/index.js');
const { purgeProviderScratch, missionScratchPath } = await import('./backends/provider-scratch.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('./users/session.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');

const DAY = 86_400_000;
const owner = createTestAccount(dbApi, { email: 'owner@example.test', name: 'Owner', passwordHash: 'x' });

function endLongAgo(id: string, now: number): void {
  dbApi.finishMission(id, 'completed', 0);
  db.prepare(`UPDATE missions SET ended_at = ? WHERE id = ?`).run(now - 40 * DAY, id);
}

function scratchFolder(missionId: string, mtime: number): string {
  const path = missionScratchPath('provider-codex', missionId);
  mkdirSync(join(path, 'sessions'), { recursive: true });
  writeFileSync(join(path, 'sessions', 'rollout.jsonl'), '{}\n');
  utimesSync(path, new Date(mtime), new Date(mtime));
  return path;
}

test('purge keeps a pinned mission past the TTL; unpinned it is removed', () => {
  const now = Date.now();
  const id = randomUUID();
  dbApi.createMission(id, 'timon.main', 'long project', undefined, owner.id);
  endLongAgo(id, now);
  const folder = scratchFolder(id, now - 40 * DAY);

  assert.equal(dbApi.setMissionPinned(id, true), true);
  assert.equal(missionLifetime(id)?.live, true);
  let outcome = purgeProviderScratch(missionLifetime, 30 * DAY, now);
  assert.equal(existsSync(join(folder, 'sessions', 'rollout.jsonl')), true, 'pinned folder kept');
  assert.ok(!outcome.removed.includes(id));

  assert.equal(dbApi.setMissionPinned(id, false), true);
  assert.equal(missionLifetime(id)?.live, false);
  outcome = purgeProviderScratch(missionLifetime, 30 * DAY, now);
  assert.equal(existsSync(folder), false, 'unpinned folder purged');
  assert.ok(outcome.removed.includes(id));
});

test('a General mission ended long ago is kept by purge', () => {
  const now = Date.now();
  const id = randomUUID();
  const generalId = randomUUID();
  dbApi.createMission(id, 'timon.main', 'general chat', undefined, owner.id);
  generalStore.ensureInstance({ id: generalId, ownerUserId: owner.id, agentName: 'timon.main', now });
  generalStore.linkGeneralMission({ generalId, missionId: id, now });
  assert.equal(generalStore.isGeneralMission(id), true);
  endLongAgo(id, now);
  const folder = scratchFolder(id, now - 40 * DAY);

  assert.equal(missionLifetime(id)?.live, true);
  const outcome = purgeProviderScratch(missionLifetime, 30 * DAY, now);
  assert.equal(existsSync(join(folder, 'sessions', 'rollout.jsonl')), true, 'General folder kept');
  assert.ok(!outcome.removed.includes(id));
});

const sessionToken = issueSessionToken();
dbApi.createSession({
  tokenHash: hashSessionToken(sessionToken),
  userId: owner.id,
  expiresAt: Date.now() + 3_600_000,
  userAgent: null,
  createdAt: Date.now(),
});
const ownedMission = randomUUID();
dbApi.createMission(ownedMission, 'timon.main', 'pin me', undefined, owner.id);
const missionToken = issueMissionApiToken(ownedMission);

const app = express();
app.use(createDaemonAuthMiddleware({ token: ensureDaemonToken(), required: false }));
app.use(express.json());
registerRoutes(app);
const server = createServer(app);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
test.after(() => { server.closeAllConnections(); server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type Caller = { bearer: string } | { cookie: string } | null;

async function pin(id: string, body: unknown, caller: Caller): Promise<{ status: number; json: Record<string, unknown> }> {
  const auth = caller === null ? {}
    : 'bearer' in caller ? { authorization: `Bearer ${caller.bearer}` }
      : { cookie: caller.cookie };
  const res = await fetch(`${base}/api/missions/${id}/pin`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...auth },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

test('route: anonymous → 401', async () => {
  assert.equal((await pin(ownedMission, { pinned: true }, null)).status, 401);
});

test('route: mission api-token → 403', async () => {
  const r = await pin(ownedMission, { pinned: true }, { bearer: missionToken });
  assert.equal(r.status, 403);
  assert.equal(dbApi.getMission(ownedMission)?.pinned, 0);
});

test('route: person owner → 200 and the row is pinned', async () => {
  const r = await pin(ownedMission, { pinned: true }, { cookie: `${SESSION_COOKIE}=${sessionToken}` });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { id: ownedMission, pinned: true });
  assert.equal(dbApi.getMission(ownedMission)?.pinned, 1);

  const get = await fetch(`${base}/api/missions/${ownedMission}?view=status`, {
    headers: { cookie: `${SESSION_COOKIE}=${sessionToken}` },
  });
  assert.equal(get.status, 200);
  assert.equal((await get.json() as { pinned: boolean }).pinned, true);
});

test('route: unknown id → 404', async () => {
  const r = await pin(randomUUID(), { pinned: true }, { cookie: `${SESSION_COOKIE}=${sessionToken}` });
  assert.equal(r.status, 404);
});

test('route: invalid body → 400', async () => {
  assert.equal((await pin(ownedMission, {}, { cookie: `${SESSION_COOKIE}=${sessionToken}` })).status, 400);
  assert.equal((await pin(ownedMission, { pinned: 'yes' }, { cookie: `${SESSION_COOKIE}=${sessionToken}` })).status, 400);
  assert.equal((await pin(ownedMission, { pinned: true, extra: 1 }, { cookie: `${SESSION_COOKIE}=${sessionToken}` })).status, 400);
});
