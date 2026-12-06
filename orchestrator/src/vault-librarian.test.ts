/**
 * B7 (App-Test 8): the librarian's doc task runs in a worker slot that reaches no vault folder, so it
 * reads the vault through Timon and writes through proposals. Only the mission of a `doc` task held
 * by an agent with the librarian role qualifies, and only with a vault configured; every other
 * worker stays refused. Each assertion names the wrong variant it catches.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import express from 'express';

import '../tests/helpers/all-backends.js';
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-vault-librarian-home-'));
await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/claude-provider.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');
const { dbApi } = await import('./db.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { createBodyParser } = await import('./kernel/body-parser.js');
const { registerRoutes: memory } = await import('./plugins-bundled/memory/routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { upsertAgent } = await import('./agent.js');
const { isVaultLibrarianMission } = await import('./vault-librarian.js');
const { profileToolNames, toolOffered } = await import('../bin/timon-mcp-catalog.mjs') as {
  profileToolNames: (profile: string | undefined) => Set<string> | null;
  toolOffered: (names: Set<string> | null, name: string) => boolean;
};

const WS = mkdtempSync(join(tmpdir(), 'timon-vault-librarian-ws-'));
const VAULT = join(WS, 'vault');
mkdirSync(VAULT);
setSetting('TIMON_VAULT_PATH', VAULT);
invalidateSettingsCache();

upsertAgent({ name: 'acme.librarian', system_prompt: 'x', config: { backend: 'claude', role: 'librarian', cwd: WS } });
upsertAgent({ name: 'acme.coder', system_prompt: 'x', config: { backend: 'claude', role: 'coder', cwd: WS } });

const person = createTestAccount(dbApi, { email: 'vault-librarian@example.test', name: 'Person', passwordHash: 'x' });
grantTestPermissions(dbApi, person.id, ['memory:write', 'agents:read', 'missions:read']);

/** A mission of `agent` on a fresh task of `type` held by `holder`. */
function taskMission(agent: string, type: string, holder = agent): string {
  const taskId = randomUUID();
  dbApi.createTask(taskId, `${type}: something`, holder, { type, description: 'x' });
  const id = randomUUID();
  dbApi.createMission(id, agent, 'hello', undefined, person.id);
  dbApi.setMissionLineage(id, { taskId });
  return id;
}

const librarianDoc = taskMission('acme.librarian', 'doc');
const librarianCode = taskMission('acme.librarian', 'code');
const coderDoc = taskMission('acme.coder', 'doc');
const strangerOnDoc = taskMission('acme.coder', 'doc', 'acme.librarian');
const librarianChat = randomUUID();
dbApi.createMission(librarianChat, 'acme.librarian', 'hello', { channel: 'chat' }, person.id);

const OPERATOR = ensureDaemonToken();
const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(createBodyParser());
memory(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

async function call(method: string, path: string, token: string | null, body?: unknown): Promise<number> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  await res.arrayBuffer();
  return res.status;
}

test('the rule: the librarian\'s own doc-task mission, nothing else', () => {
  assert.equal(isVaultLibrarianMission(librarianDoc), true, 'wrong variant: the librarian has no way to the vault');
  assert.equal(isVaultLibrarianMission(librarianCode), false, 'wrong variant: every task of the librarian counts');
  assert.equal(isVaultLibrarianMission(coderDoc), false, 'wrong variant: a doc task of any role counts');
  assert.equal(isVaultLibrarianMission(strangerOnDoc), false, 'wrong variant: another agent\'s mission on the librarian\'s task counts');
  assert.equal(isVaultLibrarianMission(librarianChat), false, 'wrong variant: the librarian\'s chat without a task counts');
  assert.equal(isVaultLibrarianMission(randomUUID()), false, 'an unknown mission is nobody');
  assert.equal(isVaultLibrarianMission(null), false);
});

test('without a vault configured the librarian\'s doc mission is nobody', () => {
  setSetting('TIMON_VAULT_PATH', null);
  invalidateSettingsCache();
  try {
    assert.equal(isVaultLibrarianMission(librarianDoc), false, 'wrong variant: a vault that is off still counts');
  } finally {
    setSetting('TIMON_VAULT_PATH', VAULT);
    invalidateSettingsCache();
  }
});

test('the vault routes let the librarian\'s doc mission read and propose, never write at once', async () => {
  const token = issueMissionApiToken(librarianDoc);
  assert.equal(await call('GET', '/api/vault/search?q=lesson', token), 200, 'wrong variant: the librarian cannot search');
  assert.equal(await call('GET', '/api/vault/map', token), 200, 'wrong variant: the librarian cannot map the vault');
  const proposal = { path: 'Lessons/one.md', content: '# One lesson\n', rationale: 'A verified lesson.' };
  assert.equal(await call('POST', '/api/vault/proposals', token, proposal), 201, 'wrong variant: the librarian cannot propose');
  const note = { title: 'Librarian note', text: 'written at once' };
  assert.equal(await call('POST', '/api/vault/remember', token, note), 403, 'wrong variant: the librarian writes the vault at once');
  for (const [name, id] of Object.entries({ librarianCode, coderDoc, strangerOnDoc, librarianChat })) {
    const other = issueMissionApiToken(id);
    assert.equal(await call('GET', '/api/vault/search?q=lesson', other), 403, `wrong variant: a ${name} mission searches the vault`);
    assert.equal(await call('GET', '/api/vault/map', other), 403, `wrong variant: a ${name} mission maps the vault`);
  }
  assert.equal(await call('GET', '/api/vault/search?q=lesson', null), 401, 'an anonymous search is refused');
});

test('profile librarian: the ordinary catalog plus the vault reads, never vault_remember', () => {
  const librarian = profileToolNames('librarian');
  const plain = profileToolNames(undefined);
  assert.ok(librarian, 'the profile librarian is known');
  for (const name of ['vault_map', 'vault_search']) {
    assert.equal(toolOffered(librarian, name), true, `wrong variant: the librarian lacks ${name}`);
  }
  for (const name of ['vault_remember', 'mission_export']) {
    assert.equal(toolOffered(librarian, name), false, `wrong variant: the librarian gets ${name}`);
  }
  for (const name of ['agent_list', 'kanban_list', 'vault_propose']) {
    assert.equal(toolOffered(librarian, name), toolOffered(plain, name), `wrong variant: the librarian lost or gained ${name}`);
  }
});
