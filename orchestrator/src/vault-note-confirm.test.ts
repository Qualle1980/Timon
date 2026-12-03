/**
 * Confirming a note as the person's rule: only a signed-in person with `memory:write`; anonymous is
 * refused, a mission token and the daemon token are refused, a path outside the vault is refused.
 * Taking a confirmation back leaves a `verified` entry Timon recorded itself.
 *
 * The vault and the Timon home are throw-away folders; no real vault is touched.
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
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-note-confirm-home-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');
const { dbApi } = await import('./db.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { createBodyParser } = await import('./kernel/body-parser.js');
const { registerRoutes: memory } = await import('./plugins-bundled/memory/routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('./users/session.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { agentDir } = await import('./paths.js');
const { confirmedNoteEntries, recordNoteTier, vaultTierResolver, noteTextHash } = await import('./vault.js');
const { coreCardBlock, forgetCoreCard } = await import('./core-card.js');

const VAULT = mkdtempSync(join(tmpdir(), 'timon-note-confirm-vault-'));
mkdirSync(join(VAULT, 'General', 'Regeln'), { recursive: true });
const RULE = '---\ntyp: regel\n---\n# Small branches\n\n## Regel\nBranch small from a fresh main.\n';
writeFileSync(join(VAULT, 'General', 'Regeln', 'small.md'), RULE);
const CHECKED = '# Checked\n\nTimon checked this itself.\n';
writeFileSync(join(VAULT, 'General', 'Regeln', 'checked.md'), CHECKED);
setSetting('TIMON_VAULT_PATH', VAULT);
invalidateSettingsCache();

const OPERATOR = ensureDaemonToken();
mkdirSync(agentDir('confirm.coder'), { recursive: true });
writeFileSync(join(agentDir('confirm.coder'), 'system-prompt.md'), 'test');
writeFileSync(join(agentDir('confirm.coder'), 'config.json'), JSON.stringify({ cwd: process.env.TIMON_HOME, role: 'coder', backend: 'claude' }));
const person = createTestAccount(dbApi, { email: 'confirm-person@example.test', name: 'Confirm Person', passwordHash: 'x' });
grantTestPermissions(dbApi, person.id, ['memory:write', 'agents:read', 'missions:read']);
const reader = createTestAccount(dbApi, { email: 'confirm-reader@example.test', name: 'Reader', passwordHash: 'x' });
grantTestPermissions(dbApi, reader.id, ['agents:read', 'missions:read']);
function session(userId: string): string {
  const token = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(token), userId, expiresAt: Date.now() + 3_600_000, userAgent: null, createdAt: Date.now() });
  return token;
}
const personSession = session(person.id);
const readerSession = session(reader.id);
const missionId = 'b7f7c0de-0000-4000-8000-0000000000c1';
dbApi.createMission(missionId, 'confirm.coder', 'confirm', undefined, person.id);
const missionToken = issueMissionApiToken(missionId);

const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(createBodyParser());
memory(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

type Auth = { bearer: string } | { cookie: string } | null;
async function call(method: string, path: string, auth: Auth, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth && 'bearer' in auth) headers.authorization = `Bearer ${auth.bearer}`;
  else if (auth) headers.cookie = `${SESSION_COOKIE}=${auth.cookie}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, unknown> };
}
const target = { path: 'General/Regeln/small.md' };

test('anonymous is refused, and nothing is recorded', async () => {
  assert.equal((await call('POST', '/api/vault/notes/confirm', null, target)).status, 401);
  assert.equal((await call('GET', '/api/vault/notes/confirmed', null)).status, 401);
  assert.deepEqual(confirmedNoteEntries(), []);
});

test('a mission token and the daemon token are refused: only a person confirms', async () => {
  assert.equal((await call('POST', '/api/vault/notes/confirm', { bearer: missionToken }, target)).status, 403);
  assert.equal((await call('POST', '/api/vault/notes/confirm', { bearer: OPERATOR }, target)).status, 403);
  assert.equal((await call('GET', '/api/vault/notes/confirmed', { bearer: missionToken })).status, 403);
  assert.deepEqual(confirmedNoteEntries(), []);
});

test('a person without memory:write is refused', async () => {
  assert.equal((await call('POST', '/api/vault/notes/confirm', { cookie: readerSession }, target)).status, 403);
  assert.deepEqual(confirmedNoteEntries(), []);
});

test('a bad body, a path outside the vault and a missing note are refused', async () => {
  const asPerson = { cookie: personSession };
  assert.equal((await call('POST', '/api/vault/notes/confirm', asPerson, {})).status, 400);
  assert.equal((await call('POST', '/api/vault/notes/confirm', asPerson, { path: '../outside.md' })).status, 403);
  assert.equal((await call('POST', '/api/vault/notes/confirm', asPerson, { path: 'General/Regeln/none.md' })).status, 404);
  assert.deepEqual(confirmedNoteEntries(), []);
});

test('the person confirms a note: it is recorded with its text hash and reaches the core card at once', async () => {
  forgetCoreCard();
  assert.equal(coreCardBlock(), '');
  const r = await call('POST', '/api/vault/notes/confirm', { cookie: personSession }, target);
  assert.equal(r.status, 200);
  assert.deepEqual(confirmedNoteEntries(), [{ rel: 'General/Regeln/small.md', sha256: noteTextHash(RULE) }]);
  assert.match(coreCardBlock(), /- Small branches: Branch small from a fresh main\./, 'the confirmation forgets the day\'s card');
  const list = await call('GET', '/api/vault/notes/confirmed', { cookie: personSession });
  assert.deepEqual(list.json.notes, ['General/Regeln/small.md']);
  assert.deepEqual(list.json.changed, [], 'the text is still the one confirmed');
});

test('a note edited since its confirmation is listed as changed, and a new confirmation clears it', async () => {
  const asPerson = { cookie: personSession };
  const file = join(VAULT, 'General', 'Regeln', 'small.md');
  writeFileSync(file, `${RULE}\nEdited later.\n`);
  const after = await call('GET', '/api/vault/notes/confirmed', asPerson);
  assert.deepEqual(after.json.notes, ['General/Regeln/small.md']);
  assert.deepEqual(after.json.changed, ['General/Regeln/small.md']);
  assert.equal((await call('POST', '/api/vault/notes/confirm', asPerson, target)).status, 200);
  assert.deepEqual((await call('GET', '/api/vault/notes/confirmed', asPerson)).json.changed, []);
  writeFileSync(file, RULE);
  assert.equal((await call('POST', '/api/vault/notes/confirm', asPerson, target)).status, 200);
});

test('taking it back removes the confirmation, and leaves a verified entry alone', async () => {
  recordNoteTier('General/Regeln/checked.md', CHECKED, 'verified');
  const asPerson = { cookie: personSession };
  const back = await call('POST', '/api/vault/notes/unconfirm', asPerson, target);
  assert.equal(back.status, 200);
  assert.equal(back.json.changed, true);
  assert.deepEqual(confirmedNoteEntries(), []);
  assert.equal(coreCardBlock(), '');
  const untouched = await call('POST', '/api/vault/notes/unconfirm', asPerson, { path: 'General/Regeln/checked.md' });
  assert.equal(untouched.json.changed, false);
  assert.equal(vaultTierResolver()('General/Regeln/checked.md', noteTextHash(CHECKED)), 'verified');
});
