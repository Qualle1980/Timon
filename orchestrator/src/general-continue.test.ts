/**
 * A person writes into an older General chat (`claimGeneralConversation`, `POST /api/agents/:id/send`):
 * an idle General gives up its place and the old chat goes on in place (A -> B -> A, nothing locked);
 * a working one is never cut (409 `general_busy_elsewhere`, nothing changed). Also for a new chat
 * opened for a project. A wake, an agent token or another owner never moves anything.
 *
 * `npm test -- src/general-continue.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const {
  spawnAgent, upsertAgent, killAgent, isRunning, setFreshSessionSlotWaitForTest, setGeneralSlotPhaseForTest,
  claimGeneralConversation, setOwedTurnSilenceForTest,
} = await import('./agent.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { dbApi } = await import('./db.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');
const { noteHelperEvent, clearMissionHelpers } = await import('./mission-helpers.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
const { createProject } = await import('./projects.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

let busyLaunches = 0;
const SCRIPT = `
const out = (e) => console.log(JSON.stringify(e));
const sid = 'session-' + process.pid;
out({ type: 'system', payload: { subtype: 'init', session_id: sid } });
out({ type: 'result', payload: { subtype: 'success', is_error: false, result: 'ok' } });
// A message that says "hold" keeps its turn open; "release" ends it and answers its own turn too.
const result = () => out({ type: 'result', payload: { subtype: 'success', is_error: false, result: 'ok' } });
// "announce" ends it and announces the turn it still owes, without a word of it yet.
process.stdin.on('data', (d) => { const t = String(d); if (t.includes('hold')) return; result(); if (t.includes('release')) result(); if (t.includes('announce')) out({ type: 'system', payload: { subtype: 'init', session_id: sid } }); });
`;
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    if (busyLaunches > 0) {
      busyLaunches -= 1;
      throw new LaunchRefusedError('slot_busy', "the General's slot wg is taken by another launch of the General", 'send the message again once wg is free');
    }
    return { cmd: WITNESS_CLI, args: ['-e', SCRIPT], cwd: opts.cfg.cwd, initialStdin: null };
  },
  writeUserInput(proc, text) { proc.stdin.write(`${text.replace(/\n/g, ' ')}\n`); },
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
const removeDialect = registerDialect('continue-test', 'continue', dialect);
const removeProfile = registerProfile('continue-test', {
  id: 'continue', dialect: 'continue', label: 'Continue', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const GENERAL = 'contgeneral';
upsertAgent({
  name: GENERAL, system_prompt: 'You are a witness.',
  config: { role: 'orchestrator', backend: 'continue', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
});
setMainAgentName(GENERAL);
createProject('calc', { name: 'calc' });

const person = createTestAccount(dbApi, { email: 'cont-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
const stranger = createTestAccount(dbApi, { email: 'cont-other@example.test', name: 'Other', passwordHash: 'x', isSuperadmin: false });

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const kind = req.header('x-test-auth');
  if (kind === 'person') req.auth = { kind: 'session', user: person, isSuperadmin: true };
  if (kind === 'agent') req.auth = { kind: 'api-token', user: person, isSuperadmin: true, missionId: null, permissions: ['missions:spawn', 'missions:write'] } as never;
  next();
});
app.post('/api/missions', createSpawnHandler());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

after(() => {
  server.close();
  busyLaunches = 0;
  setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  setGeneralSlotPhaseForTest(null);
  for (const m of dbApi.listRunningMissions()) killAgent(m.id, { source: 'test' });
  removeProfile();
  removeDialect();
});

const resultCount = (id: string) => dbApi.listEvents(id).filter((e) => e.type === 'result').length;
async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function post(path: string, body: unknown, who = 'person'): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-auth': who }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() as Record<string, unknown> };
}
/** A person's new chat, answered once the first turn is done. */
async function chat(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await post('/api/missions', { agent: GENERAL, mission: 'hello', source_channel: 'web', ...extra });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const id = String(r.json.mission_id);
  await until(() => resultCount(id) >= 1, 'the first result');
  return id;
}
const send = (id: string, input: string, who = 'person') => post(`/api/agents/${id}/send`, { input }, who);
const movedReasons = (id: string) => dbApi.listEvents(id).filter((e) => e.type === 'context_conversation_moved')
  .map((e) => String((typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload).reason));
const quiet = async () => {
  for (const m of dbApi.listRunningMissions()) killAgent(m.id, { source: 'test' });
  await until(() => dbApi.listRunningMissions().length === 0, 'all stopped');
};

test('idle: A -> B -> A -> B keeps every chat writable, one General at a time, no lock', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  assert.equal(dbApi.getMission(a)?.status, 'terminated', 'a new chat paused the old one');
  assert.deepEqual(movedReasons(a), ['person_new_chat']);

  const toA = await send(a, 'back to the first chat');
  assert.equal(toA.status, 200, JSON.stringify(toA.json));
  assert.ok(isRunning(a), 'the old chat runs again, in place');
  assert.ok(!isRunning(b));
  assert.equal(dbApi.getMission(b)?.status, 'terminated');
  assert.equal(dbApi.currentMainConversation(person.id), a);
  assert.deepEqual(movedReasons(a), ['person_new_chat'], 'no new move event: its window does not jump');
  await until(() => resultCount(a) >= 2, 'the old chat answers');

  const toB = await send(b, 'and again the second');
  assert.equal(toB.status, 200, JSON.stringify(toB.json));
  assert.ok(isRunning(b));
  assert.ok(!isRunning(a));
  assert.equal(dbApi.currentMainConversation(person.id), b);
  assert.equal(dbApi.listRunningMissions().filter((m) => m.agent_name === GENERAL).length, 1);
});

test('working: the other chat is never cut; 409 with its title and id, nothing changed', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  dbApi.setMissionTitle(b, 'Build the calculator');
  const held = await send(b, 'hold this turn open');
  assert.equal(held.status, 200);
  await until(() => dbApi.listEvents(b).some((e) => JSON.stringify(e.payload).includes('hold this turn')), 'the turn is open');

  const refused = await send(a, 'let me write here');
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refused.json.code, 'general_busy_elsewhere');
  assert.equal(refused.json.mission_id, b);
  assert.equal(refused.json.title, 'Build the calculator');
  assert.ok(isRunning(b), 'the working General runs on');
  assert.ok(!isRunning(a));
  assert.equal(dbApi.getMission(a)?.status, 'terminated', 'the old chat stays as it was');
  assert.equal(dbApi.currentMainConversation(person.id), b, 'the pointer did not move');
  assert.equal(dbApi.listEvents(a).filter((e) => e.type === 'user').length, 1, 'the text was not recorded');

  // Once it is done, the same message goes through.
  const before = resultCount(b);
  await send(b, 'release');
  await until(() => resultCount(b) > before, 'b ends its turn');
  const ok = await send(a, 'now it is free');
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(isRunning(a));
});

/** Three messages into one open turn, a single `result`: the CLI took them all into it. */
async function mergedTurn(id: string, last: string): Promise<void> {
  const before = resultCount(id);
  assert.equal((await send(id, 'hold this turn open')).status, 200);
  assert.equal((await send(id, 'hold that as well')).status, 200);
  assert.equal((await send(id, last)).status, 200);
  await until(() => resultCount(id) === before + 1, 'the one result');
}

test('messages the CLI took into one turn leave the chat free once it stays silent', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  setOwedTurnSilenceForTest({ silent: 300, announced: 60_000 });
  try {
    await mergedTurn(b, 'and this');
    const early = await send(a, 'too early');
    assert.equal(early.status, 409, 'the CLI may still go on with a message it holds');
    await new Promise((r) => setTimeout(r, 600));
    const ok = await send(a, 'the other chat is done');
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.ok(isRunning(a));
    assert.ok(!isRunning(b));
  } finally {
    setOwedTurnSilenceForTest(null);
  }
});

test('a later message into that chat does not carry the count on', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  setOwedTurnSilenceForTest({ silent: 300, announced: 60_000 });
  try {
    await mergedTurn(b, 'and this');
    const before = resultCount(b);
    await send(b, 'are you done?');
    await until(() => resultCount(b) > before, 'the answer');
    await new Promise((r) => setTimeout(r, 600));
    const ok = await send(a, 'the other chat is done');
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
  } finally {
    setOwedTurnSilenceForTest(null);
  }
});

test('an owed turn the CLI announced keeps the chat busy while the provider is silent', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  setOwedTurnSilenceForTest({ silent: 200, announced: 60_000 });
  try {
    await mergedTurn(b, 'announce the next');
    await new Promise((r) => setTimeout(r, 700));
    const refused = await send(a, 'not yet');
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.code, 'general_busy_elsewhere');
    assert.ok(isRunning(b), 'its turn is not cut');
  } finally {
    setOwedTurnSilenceForTest(null);
  }
});

test('helpers of its own process keep the other chat busy, even between turns', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  noteHelperEvent(b, 'assistant', { message: { content: [{ type: 'tool_use', id: 'h1', name: 'Agent', input: { subagent_type: 'coder', description: 'build' } }] } });
  const refused = await send(a, 'write to the first');
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'general_busy_elsewhere');
  assert.ok(isRunning(b));
  clearMissionHelpers(b);
  const ok = await send(a, 'helper is gone');
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
});

test('a slot that still drains is waited for, not failed', async () => {
  await quiet();
  const a = await chat();
  await chat();
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  busyLaunches = 3;
  try {
    const r = await send(a, 'wait for the slot');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(busyLaunches, 0, 'the busy slot was waited for');
    assert.ok(isRunning(a));
    assert.ok(dbApi.listEvents(a).some((e) => e.type === 'context_conversation_waiting'), 'the thread says it waits');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('a failed launch puts the pointer back', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  setFreshSessionSlotWaitForTest({ waitMs: 100, retryMs: 20 });
  busyLaunches = 1_000_000;
  try {
    const r = await send(a, 'this cannot start');
    assert.ok(r.status >= 400, `answered ${r.status}`);
    assert.equal(dbApi.currentMainConversation(person.id), b, 'the old pointer is back');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('an agent token or another owner never moves the General', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  // Another owner's chat running does not count as busy either: it is untouched.
  const foreign = await spawnAgent(GENERAL, 'someone else', { channel: 'web' }, { ownerUserId: stranger.id });
  await until(() => resultCount(foreign) >= 1, 'foreign result');
  await send(a, 'a note from an agent', 'agent').catch(() => null);
  assert.ok(isRunning(b), 'an agent\'s message is no choice of the person');
  assert.equal(dbApi.currentMainConversation(person.id), b);
  const ok = await send(a, 'mine');
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(isRunning(foreign), 'the other owner\'s General was not touched');
  assert.equal(dbApi.getMission(foreign)?.status, 'running');
});

test('a new chat for a project does not cut a working General; one without a project still replaces it', async () => {
  await quiet();
  const a = await chat();
  await send(a, 'hold on');
  await until(() => dbApi.listEvents(a).some((e) => JSON.stringify(e.payload).includes('hold on')), 'turn open');
  const refused = await post('/api/missions', { agent: GENERAL, mission: 'for the project', source_channel: 'web', project: 'calc' });
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refused.json.code, 'general_busy_elsewhere');
  assert.equal(refused.json.mission_id, a);
  assert.ok(isRunning(a));
  assert.equal(dbApi.listMissions(50).filter((m) => m.agent_name === GENERAL && m.mission === 'for the project').length, 0, 'no chat row was made');

  const plain = await post('/api/missions', { agent: GENERAL, mission: 'a new chat without a project', source_channel: 'web' });
  assert.equal(plain.status, 201, JSON.stringify(plain.json));
  assert.equal(dbApi.getMission(a)?.status, 'terminated', 'a plain new chat keeps replacing the General (owner, 08.12.)');
  await until(() => resultCount(String(plain.json.mission_id)) >= 1, 'plain answers');

  await send(String(plain.json.mission_id), 'release');
});

test('two messages at once into two old chats never leave two Generals running', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  await chat();
  const [one, two] = await Promise.all([send(a, 'first'), send(b, 'second')]);
  assert.ok([one.status, two.status].every((s) => s === 200 || s === 409), `${one.status} ${two.status}`);
  const running = dbApi.listRunningMissions().filter((m) => m.agent_name === GENERAL && m.owner_user_id === person.id);
  assert.equal(running.length, 1, 'one General at a time');
});

test('a reply to a missing message is refused before the idle chat is stopped', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  const refused = await post(`/api/agents/${a}/send`, { input: 'about that', reply_to: { event_id: 9_999_999 } });
  assert.equal(refused.status, 422, JSON.stringify(refused.json));
  assert.equal(refused.json.code, 'reply_target_not_found');
  assert.ok(isRunning(b), 'the idle General was not stopped');
  assert.equal(dbApi.getMission(b)?.status, 'running');
  assert.equal(dbApi.currentMainConversation(person.id), b, 'the pointer did not move');
  assert.equal(dbApi.getMission(a)?.status, 'terminated');
  assert.equal(dbApi.listEvents(a).filter((e) => e.type === 'user').length, 1, 'the text was not recorded');
});

test('a failed launch restores the pointer only while it still names this mission', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  const claim = await claimGeneralConversation(a);
  assert.ok(claim, 'the idle chat was claimed');
  const history = dbApi.listEvents(b).map((e) => e.id);
  const later = 'continue-pointer-moved';
  dbApi.createMission(later, GENERAL, 'a later message', { channel: 'web' }, person.id);
  dbApi.setCurrentMainConversation(person.id, later);
  try {
    claim.restore();
    assert.equal(dbApi.currentMainConversation(person.id), later, 'a pointer that moved on is left alone');
    assert.deepEqual(dbApi.listEvents(b).map((e) => e.id), history, 'the stopped chat keeps its history');
    assert.equal(dbApi.getMission(b)?.status, 'terminated');
    assert.ok(!isRunning(b), 'a failed claim does not start the stopped chat again');
  } finally {
    claim.release();
  }
});

test('a launch that fails leaves the stopped chat intact, and the next message starts it again', async () => {
  await quiet();
  const a = await chat();
  const b = await chat();
  const history = new Set(dbApi.listEvents(b).map((e) => e.id));
  setFreshSessionSlotWaitForTest({ waitMs: 100, retryMs: 20 });
  busyLaunches = 1_000_000;
  try {
    const failed = await send(a, 'this cannot start');
    assert.ok(failed.status >= 400, `answered ${failed.status}`);
    assert.equal(dbApi.currentMainConversation(person.id), b, 'the pointer is back');
    assert.equal(dbApi.getMission(b)?.status, 'terminated');
    assert.ok(!isRunning(b), 'the stopped chat is not started again on its own');
    const left = dbApi.listEvents(b);
    for (const id of history) assert.ok(left.some((e) => e.id === id), 'its history is intact');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
  const again = await send(b, 'continue the stopped chat');
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.ok(isRunning(b), 'the next message starts the stopped chat');
  assert.ok(dbApi.listEvents(b).some((e) => JSON.stringify(e.payload).includes('continue the stopped chat')));
});
