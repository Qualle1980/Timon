/**
 * P17 - Obsidian vault adapter: search with limit and trust, proposal with
 * diff, secret reject, approval by a person only, snapshot before write,
 * atomic write, delete blocked, path escape refused, off when unconfigured.
 *
 * The corpus is a throw-away folder; no real vault is touched.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';

import '../tests/helpers/all-backends.js';
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-p17-home-'));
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
const { loadMcpCatalog } = await import('./remote-mcp/catalog.js');
const vault = await import('./vault.js');

/* -- corpus ---------------------------------------------------------------- */
const CORPUS: Record<string, string> = {
  'Projects/timon-build.md': '# TIMON build\nThe orchestrator daemon runs missions and the librarian documents them.\n',
  'Projects/jarvis-voice.md': '# Jarvis voice\nRealtime voice call with a memory tool loop and boot optimisation.\n',
  'People/ahmad-preferences.md': '# Preferences\nAhmad prefers German answers, short reports and evidence before claims.\n',
  'Ops/backup-routine.md': '# Backup routine\nNightly snapshot of the database, restore drill every quarter.\n',
  'Ops/git-workflow.md': '# Git workflow\nBranch per package, pull request, squash merge, never force the main branch.\n',
  'Recipes/lentil-soup.md': '# Lentil soup\nOnions, red lentils, cumin and lemon.\n',
  'Daily/2026-11-27.md': '# Friday\nWorked on the Obsidian adapter package P17.\n',
  '.obsidian/workspace.md': 'internal obsidian state about timon\n',
};
const VAULT = mkdtempSync(join(tmpdir(), 'timon-p17-vault-'));
for (const [rel, text] of Object.entries(CORPUS)) {
  mkdirSync(join(VAULT, rel, '..'), { recursive: true });
  writeFileSync(join(VAULT, rel), text);
}
const realVault = realpathSync(VAULT);

setSetting('TIMON_VAULT_PATH', VAULT);
invalidateSettingsCache();

/* -- HTTP witness ---------------------------------------------------------- */
const OPERATOR = ensureDaemonToken();
mkdirSync(agentDir('p17.coder'), { recursive: true });
writeFileSync(join(agentDir('p17.coder'), 'system-prompt.md'), 'test');
writeFileSync(join(agentDir('p17.coder'), 'config.json'), JSON.stringify({ cwd: process.env.TIMON_HOME, role: 'coder', backend: 'claude' }));
const person = createTestAccount(dbApi, { email: 'p17-person@example.test', name: 'P17 Person', passwordHash: 'x' });
grantTestPermissions(dbApi, person.id, ['memory:write', 'agents:read', 'missions:read']);
const noWrite = createTestAccount(dbApi, { email: 'p17-nowrite@example.test', name: 'P17 NoWrite', passwordHash: 'x' });
grantTestPermissions(dbApi, noWrite.id, ['agents:read', 'missions:read']);
function sessionFor(userId: string): string {
  const token = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(token), userId, expiresAt: Date.now() + 3_600_000, userAgent: null, createdAt: Date.now() });
  return token;
}
const personSession = sessionFor(person.id);
const noWriteSession = sessionFor(noWrite.id);
const missionId = 'b7f7c0de-0000-4000-8000-000000000017';
dbApi.createMission(missionId, 'p17.coder', 'p17', undefined, person.id);
const missionToken = issueMissionApiToken(missionId);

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
const asMission: Auth = { kind: 'bearer', token: missionToken };
const asPerson: Auth = { kind: 'cookie', token: personSession };
const snapshot = () => JSON.stringify(Object.fromEntries(Object.keys(CORPUS).map((k) => [k, readFileSync(join(VAULT, k), 'utf8')])));

/* -- search ---------------------------------------------------------------- */
test('search finds the note, skips the .obsidian folder, names the trust per hit', () => {
  const r = vault.searchVault(realVault, 'orchestrator librarian');
  assert.equal(r.hits[0]!.path, 'Projects/timon-build.md');
  assert.equal(r.hits[0]!.trust, 'person');
  assert.equal(vault.searchVault(realVault, 'timon').hits.some((h) => h.path.startsWith('.obsidian')), false);
});

test('search hit rate on the corpus: the expected note is the first hit for every probe', () => {
  const probes: [string, string][] = [
    ['voice call memory', 'Projects/jarvis-voice.md'], ['german answers', 'People/ahmad-preferences.md'],
    ['restore drill', 'Ops/backup-routine.md'], ['squash merge', 'Ops/git-workflow.md'],
    ['red lentils cumin', 'Recipes/lentil-soup.md'], ['obsidian adapter', 'Daily/2026-11-27.md'],
  ];
  const hit = probes.filter(([q, want]) => vault.searchVault(realVault, q).hits[0]?.path === want).length;
  assert.equal(hit, probes.length);
  // an unrelated query is a clean miss, not a wrong note
  assert.equal(vault.searchVault(realVault, 'kubernetes helm chart').count, 0);
});

test('search limit caps the hits and says so', () => {
  const r = vault.searchVault(realVault, 'the', { limit: 2 });
  assert.equal(r.hits.length, 2);
  assert.equal(r.truncated, true);
  assert.ok(vault.searchVault(realVault, 'the', { limit: 9999 }).hits.length <= vault.VAULT_SEARCH_MAX_LIMIT);
});

test('empty query returns nothing', () => {
  assert.deepEqual(vault.searchVault(realVault, '   ').hits, []);
});

/* -- propose + approve (core) ---------------------------------------------- */
test('a proposal carries a diff, writes nothing and approval writes atomically after a snapshot', () => {
  const before = snapshot();
  const p = vault.proposeVaultChange(realVault, {
    path: 'Ops/git-workflow.md', content: `${CORPUS['Ops/git-workflow.md']}Rebase before review.\n`,
    rationale: 'add the rebase rule',
  }, 'p17.coder');
  assert.match(p.diff, /^\+Rebase before review\.$/m);
  assert.equal(snapshot(), before, 'proposing writes nothing');
  const done = vault.approveVaultProposal(realVault, p.id, 'person-1');
  assert.equal(done.status, 'approved');
  assert.match(readFileSync(join(VAULT, 'Ops/git-workflow.md'), 'utf8'), /Rebase before review/);
  assert.ok(done.backup && existsSync(done.backup), 'snapshot exists');
  assert.equal(readFileSync(done.backup!, 'utf8'), CORPUS['Ops/git-workflow.md'], 'snapshot holds the OLD text');
  assert.deepEqual(readdirSync(join(VAULT, 'Ops')).filter((n) => n.endsWith('.tmp')), [], 'no temp file left behind');
  assert.equal(vault.searchVault(realVault, 'rebase review').hits[0]!.trust, 'agent-approved');
  assert.throws(() => vault.approveVaultProposal(realVault, p.id, 'x'), /already approved/);
  // restore the corpus note for the later tests
  writeFileSync(join(VAULT, 'Ops/git-workflow.md'), CORPUS['Ops/git-workflow.md']);
});

test('a new note is created, no snapshot is needed', () => {
  const p = vault.proposeVaultChange(realVault, { path: 'Ideas/new-idea.md', content: '# Idea\nA fresh note.\n', rationale: 'new idea' }, null);
  const done = vault.approveVaultProposal(realVault, p.id, null);
  assert.equal(done.backup, null);
  assert.equal(readFileSync(join(VAULT, 'Ideas/new-idea.md'), 'utf8'), '# Idea\nA fresh note.\n');
});

test('a note edited by a person after the proposal makes the approval stale', () => {
  const p = vault.proposeVaultChange(realVault, { path: 'Ops/backup-routine.md', content: 'x\n', rationale: 'r' }, null);
  writeFileSync(join(VAULT, 'Ops/backup-routine.md'), `${CORPUS['Ops/backup-routine.md']}person edit\n`);
  assert.throws(() => vault.approveVaultProposal(realVault, p.id, null), (e: any) => e.code === 'proposal_stale');
  writeFileSync(join(VAULT, 'Ops/backup-routine.md'), CORPUS['Ops/backup-routine.md']);
});

test('PROTECTION delete: removal and move are refused', () => {
  for (const operation of ['delete', 'remove', 'rm', 'move']) {
    assert.throws(() => vault.proposeVaultChange(realVault, { path: 'Recipes/lentil-soup.md', operation, rationale: 'r' }, null), (e: any) => e.code === 'delete_blocked');
  }
  assert.ok(existsSync(join(VAULT, 'Recipes/lentil-soup.md')));
});

test('PROTECTION secret: keys, private keys, JWTs, credentials are rejected and nothing is stored', () => {
  const before = vault.listVaultProposals().length;
  const secrets = [
    'key sk-ant-api03-abcdefghijklmnopqrstuvwx', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'AKIAABCDEFGHIJKLMNOP',
    '-----BEGIN RSA PRIVATE KEY-----\nabc', 'password: hunter2hunter2', 'postgres://user:pa55word@db.example/x',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc',
  ];
  for (const s of secrets) {
    assert.throws(() => vault.proposeVaultChange(realVault, { path: 'Ideas/s.md', content: `# n\n${s}\n`, rationale: 'r' }, null), (e: any) => e.code === 'secret_detected', s.slice(0, 12));
  }
  assert.equal(vault.listVaultProposals().length, before);
  // clean prose about passwords is fine
  vault.proposeVaultChange(realVault, { path: 'Ideas/s.md', content: 'Rotate the password every year.\n', rationale: 'r' }, null);
});

test('PROTECTION path escape: absolute, dotdot, drive, non-md, protected folder and link are refused', () => {
  const bad = ['../outside.md', 'a/../../outside.md', '/etc/x.md', 'C:/Windows/x.md', 'C:\\Windows\\x.md', 'notes.txt', '.obsidian/app.md', '.git/x.md', '', '..\\x.md'];
  for (const path of bad) {
    assert.throws(() => vault.proposeVaultChange(realVault, { path, content: 'x', rationale: 'r' }, null), (e: any) => e instanceof vault.VaultError, path);
  }
  const outside = mkdtempSync(join(tmpdir(), 'timon-p17-outside-'));
  let linked = true;
  try { symlinkSync(outside, join(VAULT, 'link'), 'junction'); } catch { linked = false; }
  if (linked) {
    assert.throws(() => vault.proposeVaultChange(realVault, { path: 'link/escape.md', content: 'x', rationale: 'r' }, null), (e: any) => e.code === 'path_outside_vault');
  }
  assert.equal(existsSync(join(outside, 'escape.md')), false);
});

test('a tampered stored proposal cannot write outside the vault on approval', () => {
  const p = vault.proposeVaultChange(realVault, { path: 'Ideas/t.md', content: 'ok\n', rationale: 'r' }, null);
  const file = join(process.env.TIMON_HOME!, 'vault', 'proposals', `${p.id}.json`);
  const j = JSON.parse(readFileSync(file, 'utf8'));
  j.path = '../escaped.md';
  writeFileSync(file, JSON.stringify(j));
  assert.throws(() => vault.approveVaultProposal(realVault, p.id, null), (e: any) => e.code === 'path_outside_vault');
});

test('rationale and content are required, size is capped, an unchanged note is refused', () => {
  assert.throws(() => vault.proposeVaultChange(realVault, { path: 'Ideas/a.md', content: 'x' }, null), (e: any) => e.code === 'rationale_required');
  assert.throws(() => vault.proposeVaultChange(realVault, { path: 'Ideas/a.md', rationale: 'r' }, null), (e: any) => e.code === 'content_invalid');
  assert.throws(() => vault.proposeVaultChange(realVault, { path: 'Ideas/a.md', content: 'x'.repeat(vault.VAULT_NOTE_MAX_BYTES + 1), rationale: 'r' }, null), (e: any) => e.code === 'content_too_large');
  assert.throws(() => vault.proposeVaultChange(realVault, { path: 'Recipes/lentil-soup.md', content: CORPUS['Recipes/lentil-soup.md'], rationale: 'r' }, null), (e: any) => e.code === 'no_change');
});

test('a rejected proposal writes nothing and cannot be approved later', () => {
  const before = snapshot();
  const p = vault.proposeVaultChange(realVault, { path: 'Recipes/lentil-soup.md', content: 'changed\n', rationale: 'r' }, null);
  vault.rejectVaultProposal(p.id, 'person-1');
  assert.throws(() => vault.approveVaultProposal(realVault, p.id, null), /already rejected/);
  assert.equal(snapshot(), before);
});

/* -- HTTP + MCP ------------------------------------------------------------ */
test('HTTP: a mission searches and proposes; only a person approves', async () => {
  const s = await call('GET', '/api/vault/search?q=snapshot%20database&limit=3', asMission);
  assert.equal(s.status, 200);
  assert.equal(s.json.hits[0].path, 'Ops/backup-routine.md');

  const before = snapshot();
  const pr = await call('POST', '/api/vault/proposals', asMission, { path: 'Recipes/lentil-soup.md', content: '# Lentil soup\nOnions, lentils, cumin, lemon, parsley.\n', rationale: 'parsley' });
  assert.equal(pr.status, 201);
  assert.equal(snapshot(), before, 'a mission proposal writes nothing');
  const id = pr.json.proposal.id as string;

  assert.equal((await call('POST', `/api/vault/proposals/${id}/approve`, asMission)).status, 403, 'mission');
  assert.equal((await call('POST', `/api/vault/proposals/${id}/approve`, { kind: 'bearer', token: OPERATOR })).status, 403, 'daemon token');
  assert.equal((await call('POST', `/api/vault/proposals/${id}/approve`, { kind: 'cookie', token: noWriteSession })).status, 403, 'person without memory:write');
  assert.equal((await call('POST', `/api/vault/proposals/${id}/approve`, { kind: 'none' })).status, 401);
  assert.equal(snapshot(), before, 'still nothing written');

  const ok = await call('POST', `/api/vault/proposals/${id}/approve`, asPerson);
  assert.equal(ok.status, 200);
  assert.match(readFileSync(join(VAULT, 'Recipes/lentil-soup.md'), 'utf8'), /parsley/);
});

test('HTTP: delete and secrets are refused with a reason; no route removes a note', async () => {
  const d = await call('POST', '/api/vault/proposals', asMission, { path: 'Ops/git-workflow.md', operation: 'delete', rationale: 'r' });
  assert.equal(d.status, 403);
  assert.match(JSON.stringify(d.json), /vault_delete_blocked/);
  const sec = await call('POST', '/api/vault/proposals', asMission, { path: 'Ideas/k.md', content: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789', rationale: 'r' });
  assert.equal(sec.status, 400);
  assert.doesNotMatch(JSON.stringify(sec.json), /ghp_abc/, 'the secret is not echoed');
  assert.notEqual((await call('DELETE', '/api/vault/proposals/x', asPerson)).status, 200);
  assert.ok(existsSync(join(VAULT, 'Ops/git-workflow.md')));
});

test('off when not configured: 503', async () => {
  setSetting('TIMON_VAULT_PATH', null);
  invalidateSettingsCache();
  try {
    assert.equal(vault.configuredVaultRoot(), null);
    assert.equal((await call('GET', '/api/vault/search?q=timon', asMission)).status, 503);
    assert.equal((await call('POST', '/api/vault/proposals', asMission, { path: 'a.md', content: 'x', rationale: 'r' })).status, 503);
  } finally {
    setSetting('TIMON_VAULT_PATH', VAULT);
    invalidateSettingsCache();
  }
});

test('MCP: the tools exist with titles and a CLI worker finds the note through them', async () => {
  const cat = await loadMcpCatalog();
  for (const n of ['vault_search', 'vault_propose']) {
    const t = cat.TOOLS.find((x) => x.name === n);
    assert.ok(t?.title, n);
  }
  const callRest = cat.httpCaller(base, { Authorization: `Bearer ${missionToken}` });
  const ctx = { call: callRest, env: {}, hostFiles: false };
  const found = await cat.runTool('vault_search', { query: 'git workflow squash' }, ctx) as any;
  assert.equal(found.hits[0].path, 'Ops/git-workflow.md');
  const prop = await cat.runTool('vault_propose', { path: 'Ideas/mcp.md', content: 'via mcp\n', rationale: 'r' }, ctx) as any;
  assert.equal(prop.proposal.status, 'pending');
  assert.equal(existsSync(join(VAULT, 'Ideas/mcp.md')), false);
});
