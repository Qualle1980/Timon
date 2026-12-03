/**
 * A vault proposal reaches the person: its creation raises one "Need you"
 * card that rings and opens the review surface, its decision closes the card.
 * The prompt asks a proposed note to link only notes that already exist.
 *
 * The vault is a throw-away folder; no real vault is touched.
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
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-vault-notice-home-'));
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
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { agentDir } = await import('./paths.js');
const { vaultSection } = await import('./agent.js');
const { vaultProposalAnchor } = await import('./plugins-bundled/memory/vault-routes.js');

const WS = mkdtempSync(join(tmpdir(), 'timon-vault-notice-ws-'));
const VAULT = join(WS, 'vault');
mkdirSync(join(VAULT, 'Projects'), { recursive: true });
writeFileSync(join(VAULT, 'Projects', 'timon.md'), '# TIMON\nThe daemon.\n');
setSetting('TIMON_VAULT_PATH', VAULT);
invalidateSettingsCache();

const OPERATOR = ensureDaemonToken();
mkdirSync(agentDir('notice.coder'), { recursive: true });
writeFileSync(join(agentDir('notice.coder'), 'system-prompt.md'), 'test');
writeFileSync(join(agentDir('notice.coder'), 'config.json'), JSON.stringify({ cwd: process.env.TIMON_HOME, role: 'coder', backend: 'claude' }));
const person = createTestAccount(dbApi, { email: 'notice-person@example.test', name: 'Notice Person', passwordHash: 'x' });
grantTestPermissions(dbApi, person.id, ['memory:write', 'agents:read', 'missions:read']);
const sessionToken = issueSessionToken();
dbApi.createSession({ tokenHash: hashSessionToken(sessionToken), userId: person.id, expiresAt: Date.now() + 3_600_000, userAgent: null, createdAt: Date.now() });
const missionId = 'b7f7c0de-0000-4000-8000-0000000000a1';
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
type Reply = { status: number; json: { proposal?: { id: string } } };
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

const cardsOf = (anchor: string) => dbApi.listActiveNotifications('action_required').filter((n) => n.anchor === anchor);

async function propose(path: string, content: string): Promise<string> {
  const r = await call('POST', '/api/vault/proposals', asMission, { path, content, rationale: 'keep the lesson' });
  assert.equal(r.status, 201);
  return r.json.proposal!.id;
}

test('a proposal raises one ringing Need-you card that opens the review surface', async () => {
  const { pings, stop } = listen();
  const id = await propose('Fehler/new-lesson.md', '# Lesson\nSee [[Projects/timon]].\n');
  stop();

  const anchor = vaultProposalAnchor(id);
  assert.equal(anchor, `/brain?vault-proposal=${id}`, 'a page anchor: the bell and the push open it as is');
  const cards = cardsOf(anchor);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.type, 'action_required');
  assert.match(cards[0]!.title, /vault note waits for your approval/);
  assert.match(cards[0]!.body ?? '', /Fehler\/new-lesson\.md/);
  const ring = pings.find((p) => p.notificationId === cards[0]!.id);
  assert.equal(ring?.sound, 'approval', 'the creation asks the screens for the approval sound');
});

test('approving a proposal closes its card', async () => {
  const id = await propose('Fehler/approved-lesson.md', '# Approved\n');
  assert.equal(cardsOf(vaultProposalAnchor(id)).length, 1);
  const r = await call('POST', `/api/vault/proposals/${id}/approve`, asPerson);
  assert.equal(r.status, 200);
  assert.equal(cardsOf(vaultProposalAnchor(id)).length, 0);
});

test('refusing a proposal closes its card', async () => {
  const id = await propose('Projects/timon.md', '# TIMON\nThe daemon and the app.\n');
  assert.equal(cardsOf(vaultProposalAnchor(id)).length, 1);
  const r = await call('POST', `/api/vault/proposals/${id}/reject`, asPerson);
  assert.equal(r.status, 200);
  assert.equal(cardsOf(vaultProposalAnchor(id)).length, 0);
});

test('a refused proposal raises no card', async () => {
  const before = dbApi.listActiveNotifications('action_required').length;
  const r = await call('POST', '/api/vault/proposals', asMission, { path: 'Fehler/x.md', content: 'x', rationale: '' });
  assert.equal(r.status, 400);
  assert.equal(dbApi.listActiveNotifications('action_required').length, before);
});

test('the prompt asks a proposed note to link its project and topic to existing notes only', () => {
  const section = vaultSection('/vault');
  assert.match(section, /vault_map/, 'the map is where an unsure search starts');
  assert.match(section, /not sure where something lives/);
  assert.match(section, /\[\[/, 'names the wikilink syntax');
  assert.match(section, /project/i);
  assert.match(section, /topic/i);
  assert.match(section, /already exist/i, 'never a link to a note that does not exist');
  assert.match(section, /Symptom, Ursache, Lösung, Geprüft durch/, 'the note headings stay'); // french-ok: the vault's own German note headings
});
