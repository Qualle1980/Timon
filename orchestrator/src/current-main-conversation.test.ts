/**
 * Way B (owner decision 2026-12-08): the person's current General conversation
 * is the one they last started or wrote into. A person's own spawn of a main
 * conversation moves it; an agent's token, a child conversation or another
 * agent does not (`notePersonTurn`, `current_main_conversation`). Where it
 * leads returns: `wake-current-general.test.ts`.
 *
 * `npm test -- src/current-main-conversation.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { MAIN_AGENT_KEY } = await import('./main-agent.js');
const { notePersonTurn } = await import('./general-conversation.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const GENERAL = 'cmc-general';
const OTHER = 'cmc-other';
for (const name of [GENERAL, OTHER]) upsertAgent({ name, system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
dbApi.setSetting(MAIN_AGENT_KEY, GENERAL);

const person = createTestAccount(dbApi, { email: 'cmc-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
const tokenMission = randomUUID();
dbApi.createMission(tokenMission, OTHER, 'an agent that spawns', { channel: 'dispatcher' }, person.id);

// The launch is a stand-in: it only writes the row a real spawn writes first.
/** Whether each launch was asked to take over from a General conversation still running. */
const supersedes = new Map<string, boolean>();
const handler = createSpawnHandler(async (agent, brief, source, opts) => {
  const id = opts!.missionId!;
  supersedes.set(id, opts?.supersedeGeneral === true);
  dbApi.createMission(id, agent, brief, source, opts?.ownerUserId ?? null);
  return id;
});
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const kind = req.header('x-test-auth');
  if (kind === 'person') req.auth = { kind: 'session', user: person, isSuperadmin: true };
  if (kind === 'agent') {
    req.auth = { kind: 'api-token', user: person, isSuperadmin: false, missionId: tokenMission, permissions: ['missions:spawn'] };
  }
  next();
});
app.post('/api/missions', handler);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/missions`;

async function spawn(auth: 'person' | 'agent', body: Record<string, unknown>): Promise<string> {
  const r = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-auth': auth },
    body: JSON.stringify(body),
  });
  const json = await r.json() as { mission_id?: string };
  assert.equal(r.status, 201, JSON.stringify(json));
  return json.mission_id!;
}

test('a person who starts a General conversation makes it the current one; an agent token does not', async () => {
  const a = await spawn('person', { agent: GENERAL, mission: 'first conversation', source_channel: 'web' });
  assert.equal(dbApi.currentMainConversation(person.id), a);
  const b = await spawn('person', { agent: GENERAL, mission: 'a new conversation', source_channel: 'web' });
  assert.equal(dbApi.currentMainConversation(person.id), b, 'the newest start wins');

  await spawn('agent', { agent: GENERAL, mission: 'spawned by an agent', source_channel: 'web' });
  assert.equal(dbApi.currentMainConversation(person.id), b, 'a token is no person');
  await spawn('person', { agent: OTHER, mission: 'another agent', source_channel: 'web' });
  assert.equal(dbApi.currentMainConversation(person.id), b, 'another agent is no General');
  await spawn('person', { agent: GENERAL, mission: 'a child', source_channel: 'web',
    source_meta: { parent_mission_id: b, parent_agent: GENERAL } });
  assert.equal(dbApi.currentMainConversation(person.id), b, 'a child conversation is no General conversation');

  // Writing into the earlier conversation again makes it the current one.
  notePersonTurn(a);
  assert.equal(dbApi.currentMainConversation(person.id), a);
});

test("a person's new chat asks to take over from the running General; an agent's spawn or handed-on work does not", async () => {
  const chat = await spawn('person', { agent: GENERAL, mission: 'a fresh chat', source_channel: 'web' });
  assert.equal(supersedes.get(chat), true, 'the new chat replaces the General instead of failing on its slot');
  const byAgent = await spawn('agent', { agent: GENERAL, mission: 'spawned by an agent', source_channel: 'web' });
  assert.equal(supersedes.get(byAgent), false, 'a token never closes the General');
  const child = await spawn('person', { agent: GENERAL, mission: 'a child', source_channel: 'web',
    source_meta: { parent_mission_id: chat, parent_agent: GENERAL } });
  assert.equal(supersedes.get(child), false, 'work handed on is no new chat');
});
