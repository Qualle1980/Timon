/**
 * The person's conversation with the main agent IS the General for its memory: it searches the vault
 * and keeps a note at once, like a P13 General mission. Its delegated work, a task, a routine and
 * any other agent's mission stay refused. Each assertion names the wrong variant it catches.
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
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-general-conversation-home-'));
await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/claude-provider.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { createBodyParser } = await import('./kernel/body-parser.js');
const { registerRoutes: memory } = await import('./plugins-bundled/memory/routes.js');
const { registerPreviewRoutes } = await import('./plugins-bundled/general/preview-routes.js');
const { missionMediaRoots } = await import('./plugins-bundled/missions/routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { upsertAgent } = await import('./agent.js');
const { MAIN_AGENT_KEY } = await import('./main-agent.js');
const { isGeneralConversation, isMainConversationOnly } = await import('./general-conversation.js');
const { profileToolNames, toolOffered } = await import('../bin/timon-mcp-catalog.mjs') as {
  profileToolNames: (profile: string | undefined) => Set<string> | null;
  toolOffered: (names: Set<string> | null, name: string) => boolean;
};

const WS = mkdtempSync(join(tmpdir(), 'timon-general-conversation-ws-'));
const VAULT = join(WS, 'vault');
mkdirSync(VAULT);
setSetting('TIMON_VAULT_PATH', VAULT);
invalidateSettingsCache();

upsertAgent({ name: 'Jarvis', system_prompt: 'x', config: { backend: 'claude', role: 'orchestrator', cwd: WS } });
upsertAgent({ name: 'coder', system_prompt: 'x', config: { backend: 'claude', role: 'coder', cwd: WS } });
dbApi.setSetting(MAIN_AGENT_KEY, 'Jarvis');

const person = createTestAccount(dbApi, { email: 'general-conversation@example.test', name: 'Person', passwordHash: 'x' });
grantTestPermissions(dbApi, person.id, ['memory:write', 'agents:read', 'missions:read']);

function mission(agent: string, channel?: string): string {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'hello', channel ? { channel } : undefined, person.id);
  return id;
}

const chat = mission('Jarvis', 'chat');
const child = mission('Jarvis', 'agent');
dbApi.setMissionLineage(child, { parentMissionId: chat, parentAgent: 'Jarvis' });
const task = mission('Jarvis');
dbApi.setMissionLineage(task, { taskId: 'task-1' });
const routine = mission('Jarvis', 'routine');
const coder = mission('coder', 'chat');
const p13 = mission('coder');
db.prepare(`INSERT INTO general_missions (mission_id, general_id, created_at) VALUES (?, ?, ?)`).run(p13, `general-${person.id}`, Date.now());

const OPERATOR = ensureDaemonToken();
const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(createBodyParser());
memory(app);
registerPreviewRoutes(app);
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

test('the rule: the person\'s conversation with the main agent and a P13 General mission, nothing else', () => {
  assert.equal(isGeneralConversation(chat), true, 'wrong variant: only P13 general_missions count');
  assert.equal(isGeneralConversation(p13), true, 'wrong variant: the P13 General lost its memory');
  for (const [name, id] of Object.entries({ child, task, routine, coder })) {
    assert.equal(isGeneralConversation(id), false, `wrong variant: a ${name} mission counts as the General`);
  }
  assert.equal(isGeneralConversation(randomUUID()), false, 'an unknown mission is nobody');
  assert.equal(isMainConversationOnly(chat), true);
  assert.equal(isMainConversationOnly(p13), false, 'wrong variant: the P13 General would lose its narrow profile');
});

test('the vault routes let the main conversation search and remember, and still refuse its delegated work', async () => {
  const note = { title: 'Main conversation note', text: 'kept by the main agent at once' };
  assert.equal(await call('GET', '/api/vault/search?q=kept', issueMissionApiToken(chat)), 200, 'wrong variant: Jarvis cannot search');
  assert.equal(await call('GET', '/api/vault/map', issueMissionApiToken(chat)), 200, 'wrong variant: Jarvis cannot map the vault');
  assert.equal(await call('POST', '/api/vault/remember', issueMissionApiToken(chat), note), 201, 'wrong variant: Jarvis cannot remember');
  for (const [name, id] of Object.entries({ child, task, routine, coder })) {
    const token = issueMissionApiToken(id);
    assert.equal(await call('GET', '/api/vault/search?q=kept', token), 403, `wrong variant: a ${name} mission searches the vault`);
    assert.equal(await call('GET', '/api/vault/map', token), 403, `wrong variant: a ${name} mission maps the vault`);
    assert.equal(await call('POST', '/api/vault/remember', token, note), 403, `wrong variant: a ${name} mission writes the vault`);
  }
  assert.equal(await call('POST', '/api/vault/remember', null, note), 401, 'an anonymous request is refused');
  assert.equal(await call('GET', '/api/vault/map', null), 401, 'an anonymous map is refused');
});

test('profile main: the whole ordinary catalog plus the memory tools, never mission_export', () => {
  const main = profileToolNames('main');
  const plain = profileToolNames(undefined);
  assert.ok(main, 'the profile main is known');
  for (const name of ['vault_map', 'vault_search', 'vault_remember']) {
    assert.equal(toolOffered(main, name), true, `wrong variant: main lacks ${name}`);
    assert.equal(toolOffered(plain, name), false, `wrong variant: every mission gets ${name}`);
  }
  assert.equal(toolOffered(main, 'mission_export'), false, 'wrong variant: main gets every General-only tool');
  for (const name of ['agent_list', 'memory_rule_add', 'vault_propose']) {
    assert.equal(toolOffered(main, name), toolOffered(plain, name), `wrong variant: main lost or gained ${name}`);
  }
});

test('L13-7: the main conversation announces a preview of any project, a coder only of its own', async () => {
  const body = { project: 'essen', url: 'http://127.0.0.1:4173/', label: 'Vorschau' };
  assert.equal(await call('POST', '/api/previews', issueMissionApiToken(chat), body), 200,
    'wrong variant: the General without a general_missions row gets 403 preview_project_denied (13/12/2026)');
  assert.equal(await call('POST', '/api/previews', issueMissionApiToken(coder), body), 403,
    'wrong variant: any mission announces for a project not its own');
});

test('L13-7: chat_show_media reads every project root for the main conversation, not for a coder', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'timon-general-conversation-project-'));
  dbApi.upsertProject('essen-media', { name: 'Essen', cwd: projectRoot });
  const rootsOf = (id: string) => missionMediaRoots(dbApi.getMission(id)!);
  assert.ok(rootsOf(chat).includes(projectRoot), 'wrong variant: the General cannot show a screenshot from a project folder');
  assert.ok(!rootsOf(coder).includes(projectRoot), 'wrong variant: a coder reads every project folder');
});
