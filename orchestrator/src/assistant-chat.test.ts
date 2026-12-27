/**
 * The assistant beside Timon writes into a conversation under its own name, and
 * the person can write to it without the agent receiving a word
 * (`chat-note-routes.ts`). Neither ever passes for the person.
 *
 * `npm test -- src/assistant-chat.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, killAgent, isRunning } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { requestPermission, listPending } = await import('./permissions.js');
const { missionHumanMessages } = await import('./mission-titles.js');
const { isHumanInput } = await import('./agent-pair-breaker.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const sent: string[] = [];
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'none', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    sent.push(opts.message);
    const output = [
      { type: 'system', payload: { subtype: 'init', session_id: 'assistant-chat' } },
      { type: 'result', payload: { subtype: 'success', is_error: false, result: 'done' } },
    ];
    return {
      cmd: WITNESS_CLI,
      args: ['-e', `setTimeout(() => { for (const event of ${JSON.stringify(output)}) console.log(JSON.stringify(event)); }, 30);`],
      cwd: opts.cfg.cwd, initialStdin: null,
    };
  },
  writeUserInput() {},
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
const removeDialect = registerDialect('assistant-chat-test', 'assistant-chat', dialect);
const removeProfile = registerProfile('assistant-chat-test', {
  id: 'assistant-chat', dialect: 'assistant-chat', label: 'Witness', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const AGENT = 'assistant-chat-witness';
upsertAgent({
  name: AGENT,
  system_prompt: 'You are a witness.',
  config: { backend: 'assistant-chat', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const person = createTestAccount(dbApi, { email: 'ac-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
const tokenMission = randomUUID();
dbApi.createMission(tokenMission, 'ac-other', 'another agent', { channel: 'dispatcher' }, person.id);

type Caller = 'person' | 'agent' | 'daemon' | 'anonymous';
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const kind = req.header('x-test-auth');
  if (kind === 'person') req.auth = { kind: 'session', user: person, isSuperadmin: true };
  if (kind === 'daemon') req.auth = { kind: 'daemon-token', user: person, isSuperadmin: true };
  if (kind === 'agent') {
    req.auth = { kind: 'api-token', user: person, isSuperadmin: true, missionId: tokenMission, permissions: ['*'] };
  }
  next();
});
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const missions: string[] = [];
after(() => {
  server.close();
  for (const id of missions) killAgent(id, { source: 'test' });
  removeProfile();
  removeDialect();
});
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function post(path: string, body: unknown, caller: Caller) {
  const r = await fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-auth': caller }, body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

type Stored = {
  type: string;
  message: { content: unknown };
  origin?: { kind?: string; from?: string; presentation?: unknown };
  to?: string;
};
const stored = (missionId: string, type: string): Stored[] => dbApi.listEvents(missionId)
  .filter((e) => e.type === type)
  .map((e) => JSON.parse(e.payload) as Stored);

function chatMission(): string {
  const id = randomUUID();
  dbApi.createMission(id, AGENT, 'a conversation', { channel: 'chat' }, person.id);
  return id;
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('a message sent as the assistant reaches the agent, labelled, and is stored under its name', async () => {
  const missionId = await spawnAgent(AGENT, 'hello', undefined, { ownerUserId: person.id });
  missions.push(missionId);
  await until(() => stored(missionId, 'result').length === 1 && !isRunning(missionId), 'the first turn');

  const r = await post(`/api/agents/${missionId}/send`, { input: '/build it', as_assistant: true }, 'daemon');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await until(() => stored(missionId, 'result').length === 2, 'the second turn');

  const event = stored(missionId, 'user')[1]!;
  assert.equal(event.message.content, '/build it', 'the thread keeps the bare text');
  assert.deepEqual(event.origin, { kind: 'assistant', from: 'Claudi' });
  assert.match(sent.at(-1)!, /^\[Message from Claudi[^\]]*not the person[^\]]*\]\n\/build it/);
  assert.equal(isHumanInput(event), false);
  const mission = dbApi.getMission(missionId)!;
  assert.ok(!missionHumanMessages(mission).includes('/build it'), 'it must not name the conversation');
});

test('the assistant never answers the open question card, neither sent nor noted', async () => {
  const missionId = chatMission();
  void requestPermission({
    mission_id: missionId, agent: AGENT, tool_name: 'ask_user',
    input: { questions: [{ question: 'What first?' }] }, tool_use_id: randomUUID(),
  });
  const note = await post(`/api/missions/${missionId}/notes`, { text: 'the first one', as_assistant: true }, 'daemon');
  assert.equal(note.status, 201, JSON.stringify(note.body));
  const own = await post(`/api/missions/${missionId}/notes`, { text: 'which one would you take?' }, 'person');
  assert.equal(own.status, 201, JSON.stringify(own.body));
  const delivered = await post(`/api/agents/${missionId}/send`, { input: 'the first one', as_assistant: true }, 'daemon');
  assert.notEqual(delivered.body.answered_question, true);
  assert.equal(listPending(missionId).length, 1, 'the card must stay open');
});

test('notes are stored for the thread only and start no process', async () => {
  const missionId = chatMission();
  const before = sent.length;
  await post(`/api/missions/${missionId}/notes`, { text: 'to the assistant' }, 'person');
  await post(`/api/missions/${missionId}/notes`, { text: 'from the assistant', as_assistant: true }, 'daemon');

  const [mine, theirs] = stored(missionId, 'chat_note');
  assert.equal(mine!.to, 'assistant');
  assert.equal(mine!.origin, undefined);
  assert.equal(mine!.message.content, 'to the assistant');
  assert.equal(theirs!.to, undefined);
  assert.deepEqual(theirs!.origin, { kind: 'assistant', from: 'Claudi' });
  assert.equal(stored(missionId, 'user').length, 0);
  assert.equal(sent.length, before, 'no agent was started');
  assert.equal(isRunning(missionId), false);
});

test('a picture and a file of the person are kept as in a normal message', async () => {
  const missionId = chatMission();
  const r = await post(`/api/missions/${missionId}/notes`, {
    text: '',
    pasted: [{ name: 'Pasted', text: 'a long log' }],
    images: [{ media_type: 'image/png', data: 'aGVsbG8=' }],
    attachments: [
      { name: 'notes.txt', mime: 'text/plain', data: Buffer.from('hi').toString('base64') },
      { name: 'empty.txt', mime: 'text/plain', data: '' },
    ],
  }, 'person');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((r.body.skipped_attachments as Array<{ name: string }>)[0]!.name, 'empty.txt');
  const content = stored(missionId, 'chat_note')[0]!.message.content as Array<{ type: string; text?: string }>;
  assert.deepEqual(content.map((b) => b.type), ['text', 'image']);
  const path = /[^\s`"']+notes\.txt/.exec(content[0]!.text!)?.[0];
  assert.ok(path && existsSync(path), `the file is named by a path that exists: ${content[0]!.text}`);
  assert.match(content[0]!.text!, /a long log/);
});

test('only a person writes to the assistant; an agent never writes as the assistant', async () => {
  const missionId = chatMission();
  for (const caller of ['daemon', 'agent', 'anonymous'] as const) {
    const r = await post(`/api/missions/${missionId}/notes`, { text: 'hi' }, caller);
    assert.equal(r.status, 403, `${caller} wrote as the person`);
  }
  for (const caller of ['agent', 'anonymous'] as const) {
    const note = await post(`/api/missions/${missionId}/notes`, { text: 'hi', as_assistant: true }, caller);
    assert.equal(note.status, 403, `${caller} noted as the assistant`);
    const send = await post(`/api/agents/${missionId}/send`, { input: 'hi', as_assistant: true }, caller);
    assert.equal(send.status, 403, `${caller} sent as the assistant`);
  }
  const long = await post(`/api/missions/${missionId}/notes`, { text: 'x'.repeat(20_001) }, 'person');
  assert.equal(long.status, 400);
  const longSend = await post(`/api/agents/${missionId}/send`, { input: 'x'.repeat(20_001), as_assistant: true }, 'daemon');
  assert.equal(longSend.status, 400);
  assert.equal(stored(missionId, 'chat_note').length + stored(missionId, 'user').length, 0);
});

test('the assistant says it is writing; its line, a stop or the time ends it; nobody else may say so', async () => {
  const { bus } = await import('./bus.js');
  const { ASSISTANT_WRITING_MS, assistantWritingLeft } = await import('./assistant-writing.js');
  const missionId = chatMission();
  const path = `/api/missions/${missionId}/writing`;
  let heard: number[] = [];
  const listen = (ev: { kind: string; missionId?: string; leftMs?: number }): void => {
    if (ev.kind === 'assistant_writing' && ev.missionId === missionId) heard = [...heard, ev.leftMs!];
  };
  bus.on('event', listen);
  try {
    const on = { as_assistant: true, writing: true };
    for (const caller of ['agent', 'anonymous'] as const) {
      assert.equal((await post(path, on, caller)).status, 403, caller);
    }
    assert.equal((await post(path, { writing: true }, 'daemon')).status, 400);
    assert.equal((await post(`/api/missions/${randomUUID()}/writing`, on, 'daemon')).status, 404);
    assert.equal(assistantWritingLeft(missionId), 0);

    assert.equal((await post(path, on, 'daemon')).status, 200);
    const read = await fetch(`${base}${path}`, { headers: { 'x-test-auth': 'person' } });
    assert.ok((await read.json() as { left_ms: number }).left_ms > 0, 'a window opened later learns it too');
    await post(`/api/missions/${missionId}/notes`, { text: 'mine' }, 'person');
    assert.ok(assistantWritingLeft(missionId) > 0, 'a line of the person ends nothing');
    await post(`/api/missions/${missionId}/notes`, { text: 'the answer', as_assistant: true }, 'daemon');
    assert.equal(assistantWritingLeft(missionId), 0, 'its line ends it');

    await post(path, on, 'daemon');
    await post(path, { as_assistant: true, writing: false }, 'daemon');
    assert.deepEqual(heard, [ASSISTANT_WRITING_MS, 0, ASSISTANT_WRITING_MS, 0]);

    await post(path, on, 'daemon');
    const now = Date.now;
    try {
      Date.now = () => now() + ASSISTANT_WRITING_MS + 1;
      assert.equal(assistantWritingLeft(missionId), 0, 'an assistant that died does not write for ever');
    } finally { Date.now = now; }
  } finally { bus.off('event', listen); }
});
