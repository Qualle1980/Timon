/**
 * L13-8 (live test 13, 13/12/2026): the General asked a question card, the
 * person typed the answer into the chat instead. The message waited behind
 * the card, which never expires in a chat: five minutes of standstill. The
 * person's own chat message now answers an open `question` card of the mission
 * (`answerOpenQuestionFromChat`), through `/steer` and `/send` alike — and
 * nothing else: no card open, a tool approval, a token's message.
 *
 * `npm test -- src/chat-answers-question.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';

const { dbApi } = await import('./db.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { requestPermission, listPending } = await import('./permissions.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const person = createTestAccount(dbApi, { email: 'caq-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
const tokenMission = randomUUID();
dbApi.createMission(tokenMission, 'caq-other', 'another agent', { channel: 'dispatcher' }, person.id);

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const kind = req.header('x-test-auth');
  if (kind === 'person') req.auth = { kind: 'session', user: person, isSuperadmin: true };
  if (kind === 'agent') {
    req.auth = { kind: 'api-token', user: person, isSuperadmin: true, missionId: tokenMission, permissions: ['*'] };
  }
  next();
});
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function post(path: string, body: unknown, auth: 'person' | 'agent' = 'person') {
  const r = await fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-auth': auth }, body: JSON.stringify(body),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

function chatMission(): string {
  const id = randomUUID();
  dbApi.createMission(id, 'caq-general', 'a conversation', { channel: 'chat' }, person.id);
  return id;
}

function ask(missionId: string, questions: unknown[]) {
  return requestPermission({
    mission_id: missionId, agent: 'caq-general', tool_name: 'ask_user',
    input: { questions }, tool_use_id: randomUUID(),
  });
}

const OPEN = { question: 'What do you need first?' };
const PICK = { question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] };
const MULTI = { question: 'Which checks?', options: [{ label: 'lint' }, { label: 'types' }], multiSelect: true };

function userEvents(missionId: string): number {
  return dbApi.listEvents(missionId).filter((e) => e.type === 'user').length;
}

test('a steered chat message answers the open question card with the text, once, and the card is gone', async () => {
  const missionId = chatMission();
  const decision = ask(missionId, [OPEN]);
  assert.equal(listPending(missionId).length, 1, 'setup: the question card is open');
  const before = userEvents(missionId);

  const r = await post(`/api/missions/${missionId}/steer`, { input: '  ich muss es erstmal sehen koennen ' });
  assert.equal(r.status, 200, `a 409/404 means the message went to steerMission instead of the card: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.method, 'question_answered', 'the message must be consumed by the card, not steered');
  assert.equal(listPending(missionId).length, 0, 'the card stays open: the chat message did not answer it');
  const final = await decision;
  assert.equal(final.behavior, 'allow', 'the card must be answered, not cancelled');
  assert.deepEqual(
    final.behavior === 'allow' ? final.updatedInput : null,
    { answers: { 'What do you need first?': 'ich muss es erstmal sehen koennen' } },
    'the tool result must carry the typed text as the answer, keyed by the question, as the form does',
  );
  assert.equal(userEvents(missionId), before, 'the text was also written as a turn: a duplicate');
  const resolved = dbApi.listEvents(missionId).find((e) => e.type === 'permission_resolved');
  assert.equal((JSON.parse(resolved?.payload ?? '{}') as { origin?: string }).origin, 'chat_message',
    'the answer must be recorded as coming from the chat, not as a form click');
});

test('/send answers too; several questions: the first gets the text, the others go back skipped as the form skips them', async () => {
  const missionId = chatMission();
  const decision = ask(missionId, [PICK, OPEN, MULTI]);
  const r = await post(`/api/agents/${missionId}/send`, { input: 'Green, actually' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.answered_question, true, '/send must answer the card instead of starting a turn');
  const final = await decision;
  assert.deepEqual(
    final.behavior === 'allow' ? final.updatedInput : null,
    { answers: { 'Which colour?': { text: 'Green, actually' }, 'What do you need first?': '', 'Which checks?': [] } },
    'an option question takes the text as its free remark ({text}); a skipped one is "" (or [] on a multi-select)',
  );
});

test('no question card open: the message goes its usual way, unchanged', async () => {
  const missionId = chatMission();
  const r = await post(`/api/missions/${missionId}/steer`, { input: 'go left' });
  assert.equal(r.status, 409, 'without a card the steer route must answer as before (no turn running)');
  assert.equal(r.body.code, 'no_turn_to_steer');
});

test('a tool approval card is never answered by a chat message', async () => {
  const missionId = chatMission();
  void requestPermission({
    mission_id: missionId, agent: 'caq-general', tool_name: 'Bash',
    input: { command: 'rm -r build' }, tool_use_id: randomUUID(),
  });
  const open = listPending(missionId);
  assert.equal(open.length, 1, 'setup: the Bash card is open');
  const r = await post(`/api/missions/${missionId}/steer`, { input: 'yes do it' });
  assert.notEqual(r.body.method, 'question_answered', 'a Bash approval was taken for a question');
  assert.deepEqual(listPending(missionId).map((p) => p.id), open.map((p) => p.id), 'the Bash card was resolved by a chat message');
});

test("a token's message (an agent, a wake) never answers the card", async () => {
  const missionId = chatMission();
  void ask(missionId, [OPEN]);
  const r = await post(`/api/missions/${missionId}/steer`, { input: 'worker done' }, 'agent');
  assert.notEqual(r.body.method, 'question_answered', "an agent's message answered the person's question");
  assert.equal(listPending(missionId).length, 1, 'the card closed on a message that was not the person\'s own');
});
