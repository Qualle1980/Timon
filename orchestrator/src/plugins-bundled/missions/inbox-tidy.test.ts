/**
 * "Tidy up read" on the Inbox page: what it hides, that nothing is deleted or hidden from the
 * agents, and that only a signed-in person does it. Temporary TIMON_HOME, the real auth.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-inbox-tidy-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
await import('../../../tests/helpers/paid-license.js');
const { createTestAccount } = await import('../../../tests/helpers/accounts.js');
const { db, dbApi } = await import('../../db.js');
const { issueMissionApiToken } = await import('../../users/api-tokens.js');
const { hashSessionToken, issueSessionToken, SESSION_COOKIE } = await import('../../users/session.js');
const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes } = await import('./routes.js');

const account = (name: string, isSuperadmin: boolean): { id: string; headers: Record<string, string> } => {
  const { id } = createTestAccount(dbApi, { email: `${name}@example.test`, name, passwordHash: 'x', isSuperadmin });
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: id, expiresAt: Date.now() + 600_000 });
  return { id, headers: { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' } };
};
const owner = account('owner', true);

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'operator-test-token', required: true }));
app.use(express.json());
registerRoutes(app, async (_req, res) => { res.status(500).end(); });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

const mission = randomUUID();
dbApi.createMission(mission, 'sender', 'x', undefined, owner.id);
function message(to: string, status: string): string {
  const id = randomUUID();
  dbApi.enqueueMessage({
    id, fromMission: mission, fromAgent: 'sender', toAgent: to, toMission: null, kind: 'msg', payload: `${to} ${status}`, ownerUserId: owner.id,
  });
  db.prepare(`UPDATE agent_messages SET status = ? WHERE id = ?`).run(status, id);
  return id;
}

const tidy = (headers: Record<string, string>, body: unknown): Promise<Response> =>
  fetch(`${base}/api/messages/tidy`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
async function listed(query: string, headers = owner.headers): Promise<string[]> {
  const res = await fetch(`${base}/api/messages?${query}`, { headers });
  assert.equal(res.status, 200);
  return ((await res.json()) as { messages: { payload: string }[] }).messages.map((m) => m.payload).sort();
}

test('read and expired messages leave the page, waiting and held ones stay, nothing is deleted', async () => {
  for (const to of ['a', 'b']) for (const status of ['picked', 'expired', 'pending', 'held']) message(to, status);
  const all = await listed('to=*');
  assert.equal(all.length, 8);

  const token = { authorization: `Bearer ${issueMissionApiToken(mission)}` };
  assert.equal((await tidy({}, { to: '*' })).status, 401);
  assert.equal((await tidy(token, { to: '*' })).status, 403, 'an agent');
  assert.equal((await tidy({ authorization: 'Bearer operator-test-token' }, { to: '*' })).status, 403, 'the daemon token');
  assert.equal((await tidy(owner.headers, {})).status, 400);
  assert.deepEqual(await listed('to=*&untidied=1'), all);

  assert.deepEqual(await (await tidy(owner.headers, { to: 'a' })).json(), { tidied: 2 });
  assert.deepEqual(await listed('to=*&untidied=1'), ['a held', 'a pending', 'b expired', 'b held', 'b pending', 'b picked']);
  assert.deepEqual(await (await tidy(owner.headers, { to: '*' })).json(), { tidied: 2 });
  assert.deepEqual(await (await tidy(owner.headers, { to: '*' })).json(), { tidied: 0 });
  assert.deepEqual(await listed('to=b&untidied=1'), ['b held', 'b pending']);
  assert.deepEqual(await listed('to=*'), all, 'still there for the agents and for "Show tidied"');
});
