/**
 * Immediate vault inbox write (`rememberNote` + POST /api/vault/remember):
 * new file under 90-Inbox/TIMON, clash suffix, no overwrite, path escape via
 * slug only, secrets refused, validation, General/person 201, worker 403,
 * vault off.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';

import '../tests/helpers/all-backends.js';
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-remember-home-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { createBodyParser } = await import('./kernel/body-parser.js');
const { registerRoutes: memory } = await import('./plugins-bundled/memory/routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('./users/session.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { agentDir } = await import('./paths.js');
const { VaultError } = await import('./vault.js');
const { REMEMBER_DIR, rememberNote } = await import('./vault-remember.js');

const WS = mkdtempSync(join(tmpdir(), 'timon-remember-ws-'));
const VAULT = join(WS, 'vault');
mkdirSync(VAULT);
const realVault = realpathSync(VAULT);
setSetting('TIMON_VAULT_PATH', VAULT);
invalidateSettingsCache();

const OPERATOR = ensureDaemonToken();
mkdirSync(agentDir('remember.coder'), { recursive: true });
writeFileSync(join(agentDir('remember.coder'), 'system-prompt.md'), 'test');
writeFileSync(join(agentDir('remember.coder'), 'config.json'), JSON.stringify({ cwd: process.env.TIMON_HOME, role: 'coder', backend: 'claude' }));
const person = createTestAccount(dbApi, { email: 'remember-person@example.test', name: 'Remember Person', passwordHash: 'x' });
grantTestPermissions(dbApi, person.id, ['memory:write', 'agents:read', 'missions:read']);
function sessionFor(userId: string): string {
  const token = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(token), userId, expiresAt: Date.now() + 3_600_000, userAgent: null, createdAt: Date.now() });
  return token;
}
const personSession = sessionFor(person.id);

const workerMission = 'c7f7c0de-0000-4000-8000-000000000021';
dbApi.createMission(workerMission, 'remember.coder', 'remember worker', undefined, person.id);
const workerToken = issueMissionApiToken(workerMission);
const generalMission = 'c7f7c0de-0000-4000-8000-000000000022';
dbApi.createMission(generalMission, 'remember.coder', 'remember general', undefined, person.id);
db.prepare(`INSERT INTO general_missions (mission_id, general_id, created_at) VALUES (?, ?, ?)`).run(generalMission, `general-${person.id}`, Date.now());
const generalToken = issueMissionApiToken(generalMission);

const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(createBodyParser());
memory(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

type Auth = { kind: 'bearer'; token: string } | { kind: 'cookie'; token: string } | { kind: 'none' };
async function call(method: string, path: string, auth: Auth, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth.kind === 'bearer') headers.authorization = `Bearer ${auth.token}`;
  if (auth.kind === 'cookie') headers.cookie = `${SESSION_COOKIE}=${auth.token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json: any = {};
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}

const FIXED = new Date('2026-12-02T15:04:00.000Z');

test('rememberNote creates a file in 90-Inbox/TIMON with YAML front matter', () => {
  const note = rememberNote(realVault, {
    title: 'Ship the remember path',
    text: 'The General may write one inbox note at once.',
    kind: 'decision',
    tags: ['vault', 'general'],
  }, 'general-agent', FIXED);
  assert.equal(note.path, `${REMEMBER_DIR}/2026-12-02-1504-ship-the-remember-path.md`);
  assert.equal(note.created, FIXED.toISOString());
  assert.equal(note.kind, 'decision');
  const abs = join(realVault, ...note.path.split('/'));
  assert.ok(existsSync(abs));
  const body = readFileSync(abs, 'utf8');
  assert.match(body, /^---\n/);
  assert.match(body, /^created: 2026-12-02T15:04:00\.000Z$/m);
  assert.match(body, /^kind: decision$/m);
  assert.match(body, /^source: timon-general$/m);
  assert.match(body, /^by: general-agent$/m);
  assert.match(body, /^tags:\n {2}- vault\n {2}- general$/m);
  assert.match(body, /^# Ship the remember path$/m);
  assert.match(body, /The General may write one inbox note at once\./);
});

test('a name clash appends -2 and never overwrites the first file', () => {
  const first = rememberNote(realVault, { title: 'Same Title', text: 'first body' }, null, FIXED);
  const second = rememberNote(realVault, { title: 'Same Title', text: 'second body' }, null, FIXED);
  assert.equal(first.path, `${REMEMBER_DIR}/2026-12-02-1504-same-title.md`);
  assert.equal(second.path, `${REMEMBER_DIR}/2026-12-02-1504-same-title-2.md`);
  assert.equal(readFileSync(join(realVault, ...first.path.split('/')), 'utf8').includes('first body'), true);
  assert.equal(readFileSync(join(realVault, ...second.path.split('/')), 'utf8').includes('second body'), true);
  assert.equal(readFileSync(join(realVault, ...first.path.split('/')), 'utf8').includes('second body'), false);
});

test('title path tricks become a slug only; nothing escapes the inbox', () => {
  const note = rememberNote(realVault, {
    title: '../../../etc/passwd',
    text: 'escaped title stays a slug',
  }, null, FIXED);
  assert.equal(note.path, `${REMEMBER_DIR}/2026-12-02-1504-etc-passwd.md`);
  assert.ok(note.path.startsWith(`${REMEMBER_DIR}/`));
  assert.ok(existsSync(join(realVault, ...note.path.split('/'))));
  assert.equal(existsSync(join(realVault, '..', 'etc')), false);

  const absTitle = rememberNote(realVault, {
    title: 'C:\\Windows\\System32\\config',
    text: 'absolute-looking title',
  }, null, FIXED);
  assert.match(absTitle.path, new RegExp(`^${REMEMBER_DIR}/2026-12-02-1504-c-windows-system32-config\\.md$`));
  assert.ok(absTitle.path.startsWith(`${REMEMBER_DIR}/`));
});

test('secret-looking text is refused and nothing is written', () => {
  const before = new Set(readdirSync(join(realVault, REMEMBER_DIR), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name));
  assert.throws(
    () => rememberNote(realVault, {
      title: 'Leak',
      text: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    }, null, FIXED),
    (err: unknown) => err instanceof VaultError && err.code === 'secret',
  );
  const after = new Set(readdirSync(join(realVault, REMEMBER_DIR), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name));
  assert.deepEqual([...after].sort(), [...before].sort());
});

test('validation errors: title, text, tags, kind', () => {
  assert.throws(() => rememberNote(realVault, { title: '  ', text: 'x' }, null), (e: unknown) => e instanceof VaultError && e.code === 'title_invalid');
  assert.throws(() => rememberNote(realVault, { title: 'a'.repeat(121), text: 'x' }, null), (e: unknown) => e instanceof VaultError && e.code === 'title_invalid');
  assert.throws(() => rememberNote(realVault, { title: 'ok', text: '' }, null), (e: unknown) => e instanceof VaultError && e.code === 'text_invalid');
  assert.throws(() => rememberNote(realVault, { title: 'ok', text: 'x', kind: 'rumour' }, null), (e: unknown) => e instanceof VaultError && e.code === 'kind_invalid');
  assert.throws(() => rememberNote(realVault, { title: 'ok', text: 'x', tags: ['bad tag'] }, null), (e: unknown) => e instanceof VaultError && e.code === 'tags_invalid');
  assert.throws(() => rememberNote(realVault, { title: 'ok', text: 'x', tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }, null), (e: unknown) => e instanceof VaultError && e.code === 'tags_invalid');
  const def = rememberNote(realVault, { title: 'Default kind', text: 'body' }, null, new Date('2026-12-02T16:00:00.000Z'));
  assert.equal(def.kind, 'fact');
});

test('HTTP: General mission and person get 201; worker mission gets 403', async () => {
  const payload = { title: 'Route note', text: 'written through the route', kind: 'lesson', tags: ['route'] };
  const g = await call('POST', '/api/vault/remember', { kind: 'bearer', token: generalToken }, payload);
  assert.equal(g.status, 201, JSON.stringify(g.json));
  assert.equal(g.json.note.kind, 'lesson');
  assert.match(g.json.note.path, new RegExp(`^${REMEMBER_DIR}/`));
  assert.ok(existsSync(join(realVault, ...String(g.json.note.path).split('/'))));

  const p = await call('POST', '/api/vault/remember', { kind: 'cookie', token: personSession }, { title: 'Person note', text: 'from a signed-in person' });
  assert.equal(p.status, 201, JSON.stringify(p.json));
  assert.ok(existsSync(join(realVault, ...String(p.json.note.path).split('/'))));

  const beforeWorker = readdirSync(join(realVault, REMEMBER_DIR)).length;
  const w = await call('POST', '/api/vault/remember', { kind: 'bearer', token: workerToken }, payload);
  assert.equal(w.status, 403);
  assert.equal(readdirSync(join(realVault, REMEMBER_DIR)).length, beforeWorker);
  assert.equal((await call('POST', '/api/vault/remember', { kind: 'none' }, payload)).status, 401);
});

test('HTTP: vault off returns the same vault_off error', async () => {
  setSetting('TIMON_VAULT_PATH', null);
  invalidateSettingsCache();
  try {
    const r = await call('POST', '/api/vault/remember', { kind: 'bearer', token: generalToken }, { title: 'Off', text: 'no vault' });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'vault_off');
  } finally {
    setSetting('TIMON_VAULT_PATH', VAULT);
    invalidateSettingsCache();
  }
});
