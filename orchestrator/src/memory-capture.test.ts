/**
 * Fact capture of the General's long chat: a mark "captured up to event id", the quiet timer, the evening step,
 * and one capture at a time per mission. The provider is never real: `host.spawn` answers or fails by hand.
 *
 * `npm test -- src/memory-capture.test.ts`
 */
import './test-home.js';
import '../tests/helpers/paid-license.js';
import '../tests/helpers/no-load-gate.js';
import '../tests/helpers/claude-provider.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_SUMMARY_TIMEOUT_MS = '2000';

const { getHost } = await import('./host/index.js');
const host = getHost();
let launches = 0;
/** Everything the launched providers were given: arguments and standard input. */
let given: string[] = [];
/** What the next launched provider says; `null` makes it fail. */
let answer: string | null = null;
host.spawn = ((_cmd: string, args: string[]) => {
  launches += 1;
  const child = new EventEmitter();
  const stdin = new PassThrough();
  let sent = (args ?? []).join(' ');
  stdin.on('data', (d) => { sent += String(d); });
  given.push('');
  const slot = given.length - 1;
  stdin.on('end', () => { given[slot] = sent; });
  Object.assign(child, {
    stdin, stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: () => true,
  });
  const say = answer;
  process.nextTick(() => {
    if (say === null) return;
    const line = (o: unknown): void => { (child.stdout as PassThrough).emit('data', `${JSON.stringify(o)}\n`); };
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: say }] } });
    line({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  });
  setTimeout(() => {
    given[slot] = sent;
    Object.assign(child, { exitCode: say === null ? 1 : 0 });
    child.emit('exit', say === null ? 1 : 0, null);
    child.emit('close', say === null ? 1 : 0, null);
  }, 20);
  return child;
}) as unknown as typeof host.spawn;

const { setSetting, invalidateSettingsCache } = await import('./settings.js');
const { dbApi, db } = await import('./db.js');
const { backendNames } = await import('./backends/index.js');
const { clearBackendCooldown } = await import('./backend-fallback.js');
const { resetBreakers } = await import('./backend-breaker.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { bus } = await import('./bus.js');
const {
  captureMark, captureMainChats, captureQuietChats, resetCaptureStateForTest, startMemoryCapture, writtenByPerson, QUIET_MS,
} = await import('./memory-capture.js');
const { runEveningMemory, describeCapture } = await import('./evening-thinking.js');
const { resetNightlyPassesForTest } = await import('./nightly-passes.js');

const MAIN = 'cap.main';
const configure = (values: Record<string, string>): void => {
  for (const [key, value] of Object.entries(values)) setSetting(key, value);
  invalidateSettingsCache();
};
for (const name of [MAIN, 'cap.worker']) {
  upsertAgent({
    name, system_prompt: 'Test agent.',
    config: { cwd: process.env.TIMON_HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
}
setMainAgentName(MAIN);

const FACTS = '[{"kind":"decision","text":"Keep the capture mark in the settings table."},{"kind":"pitfall","text":"Wake-ups are user events too."}]';

beforeEach(() => {
  resetCaptureStateForTest();
  resetNightlyPassesForTest();
  for (const table of ['learnings', 'project_conversations', 'events', 'missions', 'projects', 'memory_proposals']) {
    try { db.prepare(`DELETE FROM ${table}`).run(); } catch { /* a table this build does not have */ }
  }
  db.prepare(`DELETE FROM settings WHERE key LIKE 'memory_capture.%'`).run();
  configure({
    TIMON_FACT_CAPTURE_ENABLED: '1', TIMON_BACKGROUND_MODEL_CALLS: 'fact_capture,memory_synth',
    TIMON_MEMORY_SYNTH_ENABLED: '1', TIMON_MEMORY_SYNTH_SPACING_MS: '0', TIMON_MEMORY_SYNTH_MIN_FACTS: '1',
  });
  answer = FACTS;
  launches = 0;
  given = [];
  resetBreakers();
  for (const name of backendNames()) clearBackendCooldown(name);
});

function chat(agent = MAIN): string {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'chat');
  return id;
}
const say = (id: string, text: string): void => {
  dbApi.insertEvent(id, 'user', { type: 'user', message: { role: 'user', content: text } });
  dbApi.insertEvent(id, 'assistant', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `reply to ${text}` }] } });
  dbApi.insertEvent(id, 'result', { type: 'result', subtype: 'success', is_error: false });
};
const wakeUp = (id: string): void => {
  dbApi.insertEvent(id, 'user', { type: 'user', message: { role: 'user', content: 'a mission returned' }, origin: { kind: 'system', from: 'orchestrator' } });
};
const toolResult = (id: string): void => {
  dbApi.insertEvent(id, 'user', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
};
const stop = (): boolean => false;
const learnings = (id: string): number => (db.prepare('SELECT COUNT(*) AS n FROM learnings WHERE mission_id = ?').get(id) as { n: number }).n;

test('what counts as a message a person wrote', () => {
  assert.equal(writtenByPerson(JSON.stringify({ message: { content: 'hello' } })), true);
  assert.equal(writtenByPerson(JSON.stringify({ message: { content: [{ type: 'text', text: 'hello' }] } })), true);
  assert.equal(writtenByPerson(JSON.stringify({ message: { content: 'x' }, origin: { kind: 'system' } })), false);
  assert.equal(writtenByPerson(JSON.stringify({ message: { content: [{ type: 'tool_result', content: 'x' }] } })), false);
  assert.equal(writtenByPerson('not json'), false);
});

test('daemon wake-ups and tool results are not messages: two real ones plus noise make no capture', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two');
  for (let i = 0; i < 5; i++) { wakeUp(id); toolResult(id); }
  const r = await captureMainChats({ stopped: stop });
  assert.equal(launches, 0);
  assert.equal(r.tooFew, 1);
  assert.equal(captureMark(id), 0, 'the mark stays when the part is too small');
});

test('automation-only activity does not count as a chat with too few human turns', async () => {
  const id = chat();
  wakeUp(id);
  toolResult(id);
  const result = await captureMainChats({ stopped: stop });
  assert.equal(result.tooFew, 0);
  assert.equal(launches, 0);
});

test('three messages are captured, the facts carry the one linked project, the mark moves', async () => {
  dbApi.upsertProject('shop', { kind: 'product', status: 'active', speech: 'x' });
  const id = chat();
  dbApi.linkProjectConversation('shop', id);
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  const r = await captureMainChats({ stopped: stop });
  assert.equal(launches, 1);
  assert.equal(r.facts, 2);
  const rows = db.prepare('SELECT project, agent FROM learnings WHERE mission_id = ?').all(id) as Array<{ project: string; agent: string }>;
  assert.deepEqual(rows.map((x) => x.project), ['shop', 'shop']);
  assert.equal(captureMark(id), dbApi.getLastEventId(id));
});

test('a chat linked to two projects carries none of them', async () => {
  dbApi.upsertProject('a', { kind: 'product', status: 'active', speech: 'x' });
  dbApi.upsertProject('b', { kind: 'product', status: 'active', speech: 'x' });
  const id = chat();
  dbApi.linkProjectConversation('a', id); dbApi.linkProjectConversation('b', id);
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  await captureMainChats({ stopped: stop });
  const rows = db.prepare('SELECT project FROM learnings WHERE mission_id = ?').all(id) as Array<{ project: string | null }>;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((x) => !x.project));
});

test('the second capture takes only the new part, and only with three new messages', async () => {
  const id = chat();
  say(id, 'alpha-one'); say(id, 'alpha-two'); say(id, 'alpha-three');
  await captureMainChats({ stopped: stop });
  assert.equal(launches, 1);
  const mark = captureMark(id);
  say(id, 'beta-one'); say(id, 'beta-two');
  await captureMainChats({ stopped: stop });
  assert.equal(launches, 1, 'two new messages are too few');
  assert.equal(captureMark(id), mark);
  say(id, 'beta-three');
  answer = '[{"kind":"decision","text":"A second, different fact."}]';
  await captureMainChats({ stopped: stop });
  assert.equal(launches, 2);
  const prompt = given[1]!;
  assert.match(prompt, /beta-one/);
  assert.doesNotMatch(prompt, /alpha-one/, 'what the first capture saw is not sent again');
  assert.equal(learnings(id), 3);
});

test('the mark survives a restart: nothing but the database holds it', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  await captureMainChats({ stopped: stop });
  resetCaptureStateForTest();
  await captureMainChats({ stopped: stop });
  assert.equal(launches, 1, 'nothing new after the restart, so no second call');
  assert.equal(learnings(id), 2);
});

test('an answer without facts still moves the mark', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  answer = '[]';
  await captureMainChats({ stopped: stop });
  assert.equal(launches, 1);
  assert.equal(captureMark(id), dbApi.getLastEventId(id));
  assert.equal(learnings(id), 0);
});

test('a failing model call leaves the mark where it was', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  answer = null;
  const r = await captureMainChats({ stopped: stop });
  assert.equal(r.failed, 1);
  assert.equal(captureMark(id), 0);
  assert.equal(learnings(id), 0);
  answer = FACTS;
  resetBreakers();
  for (const name of backendNames()) clearBackendCooldown(name);
  await captureMainChats({ stopped: stop });
  assert.equal(learnings(id), 2, 'the same part is read again and captured');
});

test('the quiet timer does not repeat a failed call until the chat goes on; the evening step tries again', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  answer = null;
  const later = Date.now() + QUIET_MS + 60_000;
  await captureQuietChats(later);
  const asked = launches;
  assert.ok(asked >= 1);
  resetBreakers();
  for (const name of backendNames()) clearBackendCooldown(name);
  await captureQuietChats(later + 5 * 60_000);
  assert.equal(launches, asked, 'no second call for the same part');
  assert.equal(captureMark(id), 0);
  answer = FACTS;
  await captureMainChats({ stopped: stop });
  assert.equal(learnings(id), 2);
});

test('without the permission fact_capture nothing is asked and the mark stays', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  configure({ TIMON_BACKGROUND_MODEL_CALLS: '' });
  const r = await captureMainChats({ stopped: stop });
  assert.equal(r.notAllowed, true);
  assert.equal(launches, 0);
  assert.equal(captureMark(id), 0);
});

test('with the switch off the evening capture does nothing', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  configure({ TIMON_FACT_CAPTURE_ENABLED: '0' });
  const r = await captureMainChats({ stopped: stop });
  assert.equal(r.chats, 0);
  assert.equal(launches, 0);
});

test('two triggers at once make one call and one set of facts', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  await Promise.all([captureMainChats({ stopped: stop }), captureMainChats({ stopped: stop })]);
  assert.equal(launches, 1);
  assert.equal(learnings(id), 2);
});

test('the quiet timer waits 20 minutes after a finished turn, and not while a turn runs', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  const now = Date.now();
  assert.equal(await captureQuietChats(now + QUIET_MS - 60_000), 0, 'not quiet long enough');
  assert.equal(launches, 0);
  const running = chat();
  say(running, 'one'); say(running, 'two'); say(running, 'three');
  dbApi.insertEvent(running, 'user', { type: 'user', message: { role: 'user', content: 'and now this' } });
  assert.equal(await captureQuietChats(now + QUIET_MS + 60_000), 1, 'only the chat whose turn has finished');
  assert.equal(learnings(id), 2);
  assert.equal(learnings(running), 0);
  assert.equal(await captureQuietChats(now + QUIET_MS + 120_000), 0, 'nothing new, no second call');
  assert.equal(launches, 1);
});

test('the timer does not keep the process alive', () => {
  const stopCapture = startMemoryCapture();
  try {
    const handles = (process as unknown as { getActiveHandles?: () => unknown[] }).getActiveHandles?.() ?? [];
    const timers = handles.filter((h) => (h as { constructor?: { name?: string } }).constructor?.name === 'Timeout');
    for (const t of timers) assert.equal((t as { hasRef?: () => boolean }).hasRef?.(), false);
  } finally { stopCapture(); }
});

test('other missions: a repeated mission_complete while the first extraction runs stores the facts once (issue 518)', async () => {
  const id = chat('cap.worker');
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  const stopCapture = startMemoryCapture();
  try {
    const done = { kind: 'mission_complete', missionId: id, status: 'completed', exitCode: 0 } as const;
    bus.emit('event', done);
    bus.emit('event', done);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(launches, 1);
    assert.equal(learnings(id), 2);
    bus.emit('event', done);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(launches, 1, 'a mission with facts is not captured again, as before');
  } finally { stopCapture(); }
});

test('the end of mission_complete on the General\'s chat uses the mark', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  const stopCapture = startMemoryCapture();
  try {
    bus.emit('event', { kind: 'mission_complete', missionId: id, status: 'terminated', exitCode: 0 });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(launches, 1);
    assert.equal(captureMark(id), dbApi.getLastEventId(id));
    say(id, 'four'); say(id, 'five'); say(id, 'six');
    bus.emit('event', { kind: 'mission_complete', missionId: id, status: 'terminated', exitCode: 0 });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(launches, 2, 'the same long chat is captured again for its new part');
  } finally { stopCapture(); }
});

test('the evening step captures before the synthesis reads the facts, and says so', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  assert.equal(learnings(id), 0);
  const result = await runEveningMemory({ stopped: stop, spacingMs: 0 });
  assert.equal(launches >= 2, true, 'a capture call, then the synthesis');
  assert.equal(learnings(id), 2);
  assert.match(result.detail, /^facts: 2 new fact\(s\) from 1 chat\(s\)/);
});

test('the evening step stops before the capture call when the run is cancelled', async () => {
  const id = chat();
  say(id, 'one'); say(id, 'two'); say(id, 'three');
  const result = await runEveningMemory({ stopped: () => true, spacingMs: 0 });
  assert.equal(launches, 0);
  assert.equal(captureMark(id), 0);
  assert.doesNotMatch(result.detail, /^facts:/);
});

test('the capture sentences', () => {
  assert.deepEqual(describeCapture({ chats: 0, captured: 0, facts: 0, tooFew: 0, failed: 0, notAllowed: false }), []);
  assert.deepEqual(describeCapture({ chats: 2, captured: 1, facts: 0, tooFew: 1, failed: 0, notAllowed: false }),
    ['facts: nothing new in 1 chat(s)', 'facts: too few new messages in 1 chat(s)']);
  assert.match(describeCapture({ chats: 1, captured: 0, facts: 0, tooFew: 0, failed: 0, notAllowed: true })[0]!, /not allowed/);
});
