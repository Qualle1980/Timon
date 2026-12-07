/**
 * A memory rule proposal reaches the person (C17): its creation raises one
 * "Need you" card that rings, its decision closes the card, wherever it is
 * made. Same contract as the vault proposals (`vault-proposal-notice.test.ts`).
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';

import '../tests/helpers/all-backends.js';
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-memory-notice-home-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');
const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { createBodyParser } = await import('./kernel/body-parser.js');
const { registerRoutes: memory } = await import('./plugins-bundled/memory/routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('./users/session.js');
const { agentDir } = await import('./paths.js');
const { addMemoryProposal } = await import('./memory-queries.js');
const { closeSettledMemoryProposalCards, memoryProposalAnchor } = await import('./memory-proposal-notice.js');

const OPERATOR = ensureDaemonToken();
mkdirSync(agentDir('notice.coder'), { recursive: true });
writeFileSync(join(agentDir('notice.coder'), 'system-prompt.md'), 'test');
writeFileSync(join(agentDir('notice.coder'), 'config.json'), JSON.stringify({ cwd: process.env.TIMON_HOME, role: 'coder', backend: 'claude' }));
const person = createTestAccount(dbApi, { email: 'memory-notice@example.test', name: 'Memory Notice', passwordHash: 'x' });
grantTestPermissions(dbApi, person.id, ['memory:write', 'agents:read', 'missions:read']);
const sessionToken = issueSessionToken();
dbApi.createSession({ tokenHash: hashSessionToken(sessionToken), userId: person.id, expiresAt: Date.now() + 3_600_000, userAgent: null, createdAt: Date.now() });
const missionId = 'b7f7c0de-0000-4000-8000-0000000000c1';
dbApi.createMission(missionId, 'notice.coder', 'notice', undefined, person.id);
const missionToken = issueMissionApiToken(missionId);

const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(createBodyParser());
memory(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

type Auth = { bearer: string } | { cookie: string };
type Reply = { status: number; json: { proposal?: { id: number }; changed?: boolean } };
async function call(method: string, path: string, auth: Auth, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if ('bearer' in auth) headers.authorization = `Bearer ${auth.bearer}`;
  else headers.cookie = `${SESSION_COOKIE}=${auth.cookie}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) as Reply['json'] };
}
const asMission: Auth = { bearer: missionToken };
const asPerson: Auth = { cookie: sessionToken };

type Ping = { kind: string; notificationId?: string; sound?: string };
function listen(): { pings: Ping[]; stop: () => void } {
  const pings: Ping[] = [];
  const onEvent = (ev: Ping) => { if (ev.kind === 'notifications_changed') pings.push(ev); };
  bus.on('event', onEvent);
  return { pings, stop: () => bus.off('event', onEvent) };
}

const cardsOf = (id: number) => dbApi.listActiveNotifications('action_required').filter((n) => n.anchor === memoryProposalAnchor(id));

async function propose(text: string, kind = 'pitfall'): Promise<number> {
  const r = await call('POST', '/api/memory/rules', asMission, { text, kind });
  assert.equal(r.status, 201);
  return r.json.proposal!.id;
}

test('a rule proposal raises one ringing Need-you card that opens the memory page', async () => {
  const { pings, stop } = listen();
  const id = await propose('Run the scaffold tests before handing it to a worker.');
  stop();

  assert.equal(memoryProposalAnchor(id), `/memory?proposal=${id}`, 'a page anchor: the bell and the push open it as is');
  const cards = cardsOf(id);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.type, 'action_required');
  assert.match(cards[0]!.title, /memory rule waits for your approval/);
  assert.match(cards[0]!.body ?? '', /notice\.coder/);
  assert.equal(cards[0]!.owner_user_id, person.id, 'the card is for the person the proposal belongs to');
  const ring = pings.find((p) => p.notificationId === cards[0]!.id);
  assert.equal(ring?.sound, 'approval', 'the creation asks the screens for the approval sound');
});

test('the same proposal sent again raises no second card', async () => {
  const id = await propose('Never merge main into a task branch by hand.');
  const again = await propose('Never merge main into a task branch by hand.');
  assert.equal(again, id);
  assert.equal(cardsOf(id).length, 1);
});

test('accepting a proposal closes its card', async () => {
  const id = await propose('Check the base branch before resolving a conflict.');
  assert.equal(cardsOf(id).length, 1);
  const r = await call('POST', `/api/memory/proposals/${id}`, asPerson, { action: 'accept' });
  assert.equal(r.status, 200);
  assert.equal(cardsOf(id).length, 0);
});

test('rejecting a proposal closes its card', async () => {
  const id = await propose('Prefer small pull requests.', 'preference');
  assert.equal(cardsOf(id).length, 1);
  const r = await call('POST', `/api/memory/proposals/${id}`, asPerson, { action: 'reject' });
  assert.equal(r.status, 200);
  assert.equal(cardsOf(id).length, 0);
});

test('a proposal settled without the route (its project removed) loses its card at the sweep', () => {
  const p = addMemoryProposal({ scope: 'project', project: 'gone-project', kind: 'pitfall', text: 'Gone with its project.', source: 'workflow' });
  assert.equal(cardsOf(p.id).length, 1);
  dbApi.rejectProposalsOfProject('gone-project');
  assert.equal(closeSettledMemoryProposalCards(), 1);
  assert.equal(cardsOf(p.id).length, 0);
});

test('a refused proposal raises no card', async () => {
  const before = dbApi.listActiveNotifications('action_required').length;
  const r = await call('POST', '/api/memory/rules', asMission, { text: '   ' });
  assert.equal(r.status, 400);
  assert.equal(dbApi.listActiveNotifications('action_required').length, before);
});

test('a dated event note is refused as a rule proposal and raises no card', async () => {
  const before = dbApi.listActiveNotifications('action_required').length;
  const r = await call('POST', '/api/memory/rules', asMission, {
    text: 'Am 02.12.2026 lief der erste Livetest des Generals nach dem Cockpit-Umbau.', // french-ok: the German note of the live test
    kind: 'decision',
  });
  assert.equal(r.status, 400);
  assert.equal(dbApi.listActiveNotifications('action_required').length, before);
  assert.equal(dbApi.listPendingProposals().some((p) => p.text.startsWith('Am 02.12.2026')), false);
});
