/**
 * P13 S2-1 — GeneralPort.submit and the turn queue (design Kap. 2 steps 1-7 and 9, 2.2).
 * No real provider CLI runs: `host.spawn` is a fake child, as in general-turn-boundary.test.ts.
 * Each test names the wrong variant it catches.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

// The missions of this file end only in `after()`. Between 08:00 and 20:00 the day profile
// caps live missions at 2 × 4, so from the ninth spawn on every test waited 30 s for a
// delivery the circuit breaker refused: the result depended on the time of day.
process.env.TIMON_HARD_MAX_LIVE_MISSIONS ??= '50';
import { waitUntil } from '../tests/helpers/wait-until.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { getHost } = await import('./host/index.js');
const { upsertAgent, sendToAgent, killAgent, spawnAgent, resolveSpawnResume, liveMissionCount } = await import('./agent.js');
const { dbApi, generalStore } = await import('./db.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');
const { submit, turnOf, startGeneralQueue, recoverGeneral } = await import('./general-port.js');
const { chatAttachmentsRoot } = await import('./chat-attachments.js');
const { missionLifetime } = await import('./plugins-bundled/missions/index.js');

type Fake = { args: string[]; written: string[]; line: (event: unknown) => void; exit: (code: number) => void };
const children: Fake[] = [];
let spawnProbe: (() => void) | null = null;
const host = getHost();
host.spawn = ((_cmd: string, args: string[]) => {
  spawnProbe?.();
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 7000 + children.length; child.exitCode = null; child.signalCode = null;
  const written: string[] = [];
  const write = child.stdin.write.bind(child.stdin) as (chunk: unknown, ...rest: unknown[]) => boolean;
  child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => { written.push(String(chunk)); return write(chunk, ...rest); }) as typeof child.stdin.write;
  child.stdin.resume();
  const exit = (code: number) => { child.exitCode = code; child.emit('exit', code); child.emit('close', code); };
  child.kill = (() => { setImmediate(() => exit(143)); return true; }) as typeof child.kill;
  children.push({ args: [...(args ?? [])], written, exit, line: (event) => { child.stdout.emit('data', Buffer.from(`${JSON.stringify(event)}\n`)); } });
  return child;
}) as typeof host.spawn;

{
  const { mountOfficialProviders, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
  await mountOfficialProviders();
  await stubCodexSignIn();
}

const AGENT = 's2-general';
upsertAgent({
  name: AGENT, system_prompt: 'witness — does nothing.',
  config: { cwd: tmpdir(), backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 1, output_tokens: 1 } };
const missions: string[] = [];
const stop = startGeneralQueue();
after(() => { stop(); for (const id of missions) killAgent(id, { source: 'test' }); });
// Each test ends the missions it left live: kept until the end of the file they reach the spawn
// circuit breaker's ceiling (2x the soft cap, 4 by day) and refuse the later tests' launches.
afterEach(async () => {
  for (const row of dbApi.listRunningMissions()) killAgent(row.id, { source: 'test' });
  await waitUntil(() => liveMissionCount() === 0, 'every mission of the test ended');
});

function mode(v: string): void { setSetting('TIMON_GENERAL', v); invalidateSettingsCache(); }

/** A person with an instance on AGENT (the main seat is not set up in tests). */
function person(): { userId: string; generalId: string } {
  const userId = `u-${randomUUID().slice(0, 8)}`;
  const generalId = `g-${randomUUID().slice(0, 8)}`;
  generalStore.ensureInstance({ id: generalId, ownerUserId: userId, agentName: AGENT, now: Date.now() });
  return { userId, generalId };
}
const say = (userId: string, text: string, key = randomUUID()) => submit({
  actor: { person: true, userId }, surface: 'desktop', text, idempotencyKey: key,
});
const state = (turnId: string) => generalStore.getTurn(turnId)!.state;

test('off: submit answers general_off and stores nothing (wrong: the switch only hides the app)', async () => {
  mode('off');
  const { userId, generalId } = person();
  const r = await say(userId, 'hello');
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, 'general_off');
  assert.equal(generalStore.listInbox(generalId).length, 0);
});

test('only the person: a mission or daemon caller is not_person even with the owner id (wrong: identity alone opens the General)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const r = await submit({ actor: { person: false, userId }, surface: 'desktop', text: 'hello', idempotencyKey: randomUUID() });
  assert.equal(!r.ok && r.code, 'not_person');
  assert.equal(generalStore.listInbox(generalId).length, 0);
});

test('first submit links before the start and spawns the General mission with that id; the turn is delivered', async () => {
  // Wrong variant: the mission is created first and linked after (a crash in between leaves a mission nobody owns).
  mode('on');
  const { userId, generalId } = person();
  let linkedAtSpawn: string | null = null;
  spawnProbe = () => {
    const conv = generalStore.getInstance(generalId)!.conversationMissionId;
    linkedAtSpawn = conv && generalStore.generalOfMission(conv) === generalId ? conv : null;
  };
  const r = await say(userId, 'first question').finally(() => { spawnProbe = null; });
  assert.ok(r.ok);
  const missionId = r.ok ? r.missionId! : '';
  assert.equal(linkedAtSpawn, missionId, 'linked BEFORE the process started');
  assert.equal(dbApi.getMission(missionId)?.owner_user_id, userId, 'the mission acts for the owner, not as system');
  missions.push(missionId);
  assert.equal(generalStore.getInstance(generalId)!.conversationMissionId, missionId);
  assert.equal(generalStore.generalOfMission(missionId), generalId);
  assert.equal(dbApi.getMission(missionId)?.source_channel, 'general');
  await waitUntil(() => state(r.ok ? r.turnId : '') === 'delivered', 'A delivered');
});

test('a new General conversation never resumes the latest session of its agent (wrong: the old _main chat, with its CLAUDE.md, carries on)', async () => {
  mode('on');
  const { userId } = person();
  // An ordinary chat of the same agent and owner, with a provider session.
  const chatId = randomUUID();
  await spawnAgent(AGENT, 'old chat', undefined, { missionId: chatId, ownerUserId: userId });
  missions.push(chatId);
  const chat = children.at(-1)!;
  chat.line({ type: 'system', subtype: 'init', session_id: `sess-old-${chatId.slice(0, 6)}` });
  await waitUntil(() => dbApi.getLatestSessionForAgent(AGENT, userId) === `sess-old-${chatId.slice(0, 6)}`, 'old session stored');
  chat.line(SUCCESS);
  const spawned = children.length;
  const r = await say(userId, 'first General question');
  assert.ok(r.ok);
  if (!r.ok) return;
  missions.push(r.missionId!);
  await waitUntil(() => state(r.turnId) === 'delivered', 'delivered');
  assert.equal(children.length, spawned + 1, 'one new process for the General');
  assert.equal(children.at(-1)!.args.includes('--resume'), false, 'a fresh session, not the old chat');
});

test('a General conversation that inherited an ordinary chat session starts fresh after a restart (wrong: the stored id resumes the old chat)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const chatId = randomUUID();
  const oldSession = `sess-chat-${chatId.slice(0, 6)}`;
  await spawnAgent(AGENT, 'old chat', undefined, { missionId: chatId, ownerUserId: userId });
  missions.push(chatId);
  children.at(-1)!.line({ type: 'system', subtype: 'init', session_id: oldSession });
  await waitUntil(() => dbApi.getMission(chatId)?.session_id === oldSession, 'chat session stored');
  children.at(-1)!.line(SUCCESS);
  // A General conversation begun before fresh starts: it carried on the chat's session.
  const legacyId = randomUUID();
  await spawnAgent(AGENT, 'legacy General', undefined, { missionId: legacyId, ownerUserId: userId, explicitResume: oldSession });
  missions.push(legacyId);
  generalStore.linkGeneralMission({ generalId, missionId: legacyId, now: Date.now() });
  const legacy = children.at(-1)!;
  legacy.line({ type: 'system', subtype: 'init', session_id: oldSession });
  await waitUntil(() => dbApi.getMission(legacyId)?.session_id === oldSession, 'inherited session stored');
  legacy.line(SUCCESS);
  legacy.exit(1);
  await waitUntil(() => dbApi.getMission(legacyId)?.status !== 'running', 'the process ended (a restart)');
  const spawned = children.length;
  const r = await say(userId, 'next General question');
  assert.ok(r.ok);
  if (!r.ok) return;
  await waitUntil(() => children.length > spawned, 'a new process');
  await waitUntil(() => state(r.turnId) === 'delivered', 'delivered');
  assert.equal(generalStore.getTurn(r.turnId)!.missionId, legacyId, 'same conversation');
  assert.equal(children.at(-1)!.args.includes(oldSession), false, 'the ordinary chat session is not resumed');
});

test('a General conversation resumes its own session after a restart (wrong: every relaunch starts blank)', async () => {
  mode('on');
  const { userId } = person();
  const a = await say(userId, 'own session question');
  assert.ok(a.ok);
  if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const own = `sess-own-${a.missionId!.slice(0, 6)}`;
  const fake = children.at(-1)!;
  fake.line({ type: 'system', subtype: 'init', session_id: own });
  await waitUntil(() => dbApi.getMission(a.missionId!)?.session_id === own, 'own session stored');
  fake.line(SUCCESS);
  await waitUntil(() => state(a.turnId) === 'answered', 'A answered');
  fake.exit(1);
  await waitUntil(() => dbApi.getMission(a.missionId!)?.status !== 'running', 'the process ended');
  const spawned = children.length;
  const b = await say(userId, 'after the restart');
  assert.ok(b.ok);
  if (!b.ok) return;
  await waitUntil(() => children.length > spawned, 'a new process');
  assert.ok(children.at(-1)!.args.includes(own), 'its own session is resumed');
});

test('an ordinary mission never resumes a General session (wrong: the latest session of the agent is the General conversation)', async () => {
  mode('on');
  const { userId } = person();
  const g = await say(userId, 'General question');
  assert.ok(g.ok);
  if (!g.ok) return;
  missions.push(g.missionId!);
  await waitUntil(() => state(g.turnId) === 'delivered', 'delivered');
  const generalSession = `sess-gen-${g.missionId!.slice(0, 6)}`;
  children.at(-1)!.line({ type: 'system', subtype: 'init', session_id: generalSession });
  await waitUntil(() => dbApi.getMission(g.missionId!)?.session_id === generalSession, 'General session stored');
  children.at(-1)!.line(SUCCESS);
  await waitUntil(() => state(g.turnId) === 'answered', 'answered');
  assert.notEqual(dbApi.getLatestSessionForAgent(AGENT, userId), generalSession, 'owner-scoped lookup skips the General');
  assert.notEqual(dbApi.getLatestSessionForAgent(AGENT), generalSession, 'agent-wide lookup skips the General');
  const spawned = children.length;
  const chatId = randomUUID();
  await spawnAgent(AGENT, 'ordinary chat', undefined, { missionId: chatId, ownerUserId: userId });
  missions.push(chatId);
  assert.equal(children.length, spawned + 1);
  assert.equal(children.at(-1)!.args.includes(generalSession), false, 'the General transcript is not inherited');
});

/** An ordinary chat of AGENT for `userId` that reported `session`. */
async function chatWithSession(userId: string, session: string): Promise<string> {
  const chatId = randomUUID();
  await spawnAgent(AGENT, 'old chat', undefined, { missionId: chatId, ownerUserId: userId, explicitResume: null });
  missions.push(chatId);
  children.at(-1)!.line({ type: 'system', subtype: 'init', session_id: session });
  await waitUntil(() => dbApi.getMission(chatId)?.session_id === session, 'chat session stored');
  children.at(-1)!.line(SUCCESS);
  return chatId;
}

/** A General conversation begun through the port that reported `session` and answered. */
async function generalWithSession(userId: string, session: string): Promise<string> {
  const g = await say(userId, 'General question');
  assert.ok(g.ok);
  if (!g.ok) throw new Error('not submitted');
  missions.push(g.missionId!);
  await waitUntil(() => state(g.turnId) === 'delivered', 'delivered');
  children.at(-1)!.line({ type: 'system', subtype: 'init', session_id: session });
  await waitUntil(() => dbApi.getMission(g.missionId!)?.session_id === session, 'General session stored');
  children.at(-1)!.line(SUCCESS);
  await waitUntil(() => state(g.turnId) === 'answered', 'answered');
  return g.missionId!;
}

test('an explicit resume id never takes a General session into an ordinary mission (wrong: an explicit id skips the boundary)', async () => {
  mode('on');
  const { userId } = person();
  const generalSession = `sess-gx-${randomUUID().slice(0, 6)}`;
  await generalWithSession(userId, generalSession);
  assert.equal(resolveSpawnResume(AGENT, randomUUID(), generalSession, undefined, userId), null, 'resolver');
  const spawned = children.length;
  const chatId = randomUUID();
  await spawnAgent(AGENT, 'ordinary chat', undefined, { missionId: chatId, ownerUserId: userId, explicitResume: generalSession });
  missions.push(chatId);
  assert.equal(children.length, spawned + 1);
  assert.equal(children.at(-1)!.args.includes(generalSession), false, 'the General transcript is not loaded');
});

test('an explicit resume id never takes an ordinary session into a General mission (wrong: only the implicit lookup is blocked)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const chatSession = `sess-cx-${randomUUID().slice(0, 6)}`;
  await chatWithSession(userId, chatSession);
  const generalMission = randomUUID();
  generalStore.linkGeneralMission({ generalId, missionId: generalMission, now: Date.now() });
  assert.equal(resolveSpawnResume(AGENT, generalMission, chatSession, undefined, userId), null);
  // Control: the same id is resumable by an ordinary mission.
  assert.equal(resolveSpawnResume(AGENT, randomUUID(), chatSession, undefined, userId), chatSession);
});

test('resolveSpawnResume: a General mission without a resume choice never takes the latest session (wrong: only the port passes null)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const chatSession = `sess-lx-${randomUUID().slice(0, 6)}`;
  await chatWithSession(userId, chatSession);
  // Control: an ordinary mission without a choice takes it.
  assert.equal(resolveSpawnResume(AGENT, randomUUID(), undefined, undefined, userId), chatSession);
  const generalMission = randomUUID();
  generalStore.linkGeneralMission({ generalId, missionId: generalMission, now: Date.now() });
  assert.equal(resolveSpawnResume(AGENT, generalMission, undefined, undefined, userId), null);
});

test('a failed fresh launch leaves an inherited session unowned: the next relaunch does not resume it (wrong: marked before the launch)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const oldSession = `sess-fx-${randomUUID().slice(0, 6)}`;
  await chatWithSession(userId, oldSession);
  const legacyId = randomUUID();
  await spawnAgent(AGENT, 'legacy General', undefined, { missionId: legacyId, ownerUserId: userId, explicitResume: oldSession });
  missions.push(legacyId);
  generalStore.linkGeneralMission({ generalId, missionId: legacyId, now: Date.now() });
  const legacy = children.at(-1)!;
  legacy.line({ type: 'system', subtype: 'init', session_id: oldSession });
  await waitUntil(() => dbApi.getMission(legacyId)?.session_id === oldSession, 'inherited session stored');
  legacy.line(SUCCESS);
  legacy.exit(1);
  await waitUntil(() => dbApi.getMission(legacyId)?.status !== 'running', 'the process ended (a restart)');
  // The fresh relaunch fails before the provider reports anything.
  spawnProbe = () => { spawnProbe = null; throw new Error('provider failed to start'); };
  const a = await say(userId, 'first after restart');
  spawnProbe = null;
  if (a.ok) await waitUntil(() => !['reserved', 'linked', 'delivered'].includes(state(a.turnId)), 'the failed launch ends its turn');
  assert.equal(generalStore.ownsSession(legacyId, oldSession), false, 'the inherited session is not owned');
  const spawned = children.length;
  const b = await say(userId, 'second after restart');
  assert.ok(b.ok);
  if (!b.ok) return;
  await waitUntil(() => children.length > spawned, 'a new process');
  assert.equal(generalStore.getTurn(b.turnId)!.missionId, legacyId, 'same conversation');
  assert.equal(children.at(-1)!.args.includes(oldSession), false, 'the inherited session is not resumed');
});

test('a session a legacy General carried on stays barred to ordinary chats after the General moves on (wrong: only the current holder counts)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const oldSession = `sess-hx-${randomUUID().slice(0, 6)}`;
  const chatId = await chatWithSession(userId, oldSession);
  const legacyId = randomUUID();
  await spawnAgent(AGENT, 'legacy General', undefined, { missionId: legacyId, ownerUserId: userId, explicitResume: oldSession });
  missions.push(legacyId);
  generalStore.linkGeneralMission({ generalId, missionId: legacyId, now: Date.now() });
  const legacy = children.at(-1)!;
  legacy.line({ type: 'system', subtype: 'init', session_id: oldSession });
  await waitUntil(() => dbApi.getMission(legacyId)?.session_id === oldSession, 'inherited session stored');
  legacy.line(SUCCESS);
  legacy.exit(1);
  await waitUntil(() => dbApi.getMission(legacyId)?.status !== 'running', 'the process ended (a restart)');
  // The fresh relaunch reports a new session: the General no longer holds the inherited one.
  const spawned = children.length;
  const a = await say(userId, 'after the restart');
  assert.ok(a.ok);
  if (!a.ok) return;
  await waitUntil(() => children.length > spawned, 'a new process');
  const fresh = `sess-hn-${randomUUID().slice(0, 6)}`;
  children.at(-1)!.line({ type: 'system', subtype: 'init', session_id: fresh });
  await waitUntil(() => dbApi.getMission(legacyId)?.session_id === fresh, 'fresh session stored');
  children.at(-1)!.line(SUCCESS);
  await waitUntil(() => state(a.turnId) === 'answered', 'answered');
  assert.equal(dbApi.getMission(chatId)?.session_id, oldSession, 'the ordinary chat still points at the shared session');
  // The shared transcript carries General turns: no ordinary mission resumes it, the chat it began included.
  assert.equal(resolveSpawnResume(AGENT, randomUUID(), oldSession, undefined, userId), null, 'explicit resume');
  assert.equal(resolveSpawnResume(AGENT, chatId, oldSession, undefined, userId), null, 'the chat that began it');
  const before = children.length;
  const other = randomUUID();
  await spawnAgent(AGENT, 'ordinary chat', undefined, { missionId: other, ownerUserId: userId, explicitResume: oldSession });
  missions.push(other);
  assert.equal(children.length, before + 1);
  assert.equal(children.at(-1)!.args.includes(oldSession), false, 'the shared transcript is not loaded');
});

test('one turn in work: B waits while A runs, then goes to the same mission; A is answered with its result event', async () => {
  // Wrong variant: B is written to the persistent process at once and takes the end of A.
  mode('on');
  const { userId, generalId } = person();
  const a = await say(userId, 'work A');
  assert.ok(a.ok);
  if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const fake = children.at(-1)!;
  fake.line({ type: 'system', subtype: 'init', session_id: `sess-${a.missionId!.slice(0, 6)}` });
  const written = fake.written.length;
  const b = await say(userId, 'then B');
  assert.ok(b.ok);
  if (!b.ok) return;
  assert.equal(b.state, 'reserved', 'B waits');
  assert.equal(fake.written.length, written, 'nothing written while A runs');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, a.turnId);
  fake.line(SUCCESS);
  await waitUntil(() => state(a.turnId) === 'answered', 'A answered');
  assert.ok(generalStore.getTurn(a.turnId)!.answerEventId !== null, 'answer event id kept');
  await waitUntil(() => state(b.turnId) === 'delivered', 'B delivered');
  assert.equal(generalStore.getTurn(b.turnId)!.missionId, a.missionId, 'same mission');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, b.turnId);
  fake.line(SUCCESS);
  await waitUntil(() => state(b.turnId) === 'answered', 'B answered');
  await waitUntil(() => generalStore.getInstance(generalId)!.inflightTurnId === null, 'nothing in work');
});

test('same key twice: the stored receipt comes back, no second turn; another input under the key is a conflict', async () => {
  mode('on');
  const { userId, generalId } = person();
  const key = randomUUID();
  const first = await say(userId, 'once only', key);
  assert.ok(first.ok);
  if (first.ok) missions.push(first.missionId!);
  const again = await say(userId, 'once only', key);
  assert.ok(again.ok && again.duplicate);
  assert.equal(again.ok && again.turnId, first.ok && first.turnId);
  const other = await say(userId, 'something else', key);
  assert.equal(!other.ok && other.code, 'fingerprint_conflict');
  assert.equal(generalStore.listInbox(generalId).length, 1, 'one receipt');
});

test('a system receipt the turn boundary queued is delivered after A, as daemon text (wrong: it never runs or shows as the person)', async () => {
  mode('on');
  const { userId } = person();
  const a = await say(userId, 'work A');
  assert.ok(a.ok);
  if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const fake = children.at(-1)!;
  fake.line({ type: 'system', subtype: 'init', session_id: `sess-${a.missionId!.slice(0, 6)}` });
  // A wake / worker report without a turn key: S2a queues it as a system receipt.
  assert.equal(await sendToAgent(a.missionId!, 'worker report: done'), 'delivered');
  const sys = generalStore.listInbox(generalStore.generalOfMission(a.missionId!)!).find((t) => t.kind === 'system')!;
  assert.equal(sys.state, 'reserved');
  fake.line(SUCCESS);
  await waitUntil(() => state(sys.id) === 'delivered', 'system turn delivered');
  const ev = dbApi.listEvents(a.missionId!).filter((e) => e.type === 'user').at(-1)!;
  const payload = JSON.parse(ev.payload) as { origin?: { kind?: string } };
  assert.equal(payload.origin?.kind, 'system');
});

test('turnOf: a foreign turn reads as not there', async () => {
  mode('on');
  const { userId } = person();
  const r = await say(userId, 'mine');
  assert.ok(r.ok);
  if (!r.ok) return;
  missions.push(r.missionId!);
  assert.ok(turnOf(userId, r.turnId));
  assert.equal(turnOf('someone-else', r.turnId), null);
});

test('restart: delivered with a result is answered, delivered without one is lost, a begun launch is uncertain (wrong: an automatic second send)', () => {
  const { userId, generalId } = person();
  const missionId = randomUUID();
  dbApi.createMission(missionId, AGENT, 'restart case', { channel: 'general' });
  generalStore.linkGeneralMission({ generalId, missionId, now: Date.now() });
  const mk = (text: string) => {
    const r = generalStore.reserveTurn({
      id: randomUUID(), generalId, ownerUserId: userId, kind: 'person', idemKey: randomUUID(), fingerprint: text,
      surface: 'desktop', mode: null, inputText: text, now: Date.now(),
    });
    assert.equal(r.kind, 'reserved');
    return r.kind === 'reserved' ? r.turn.id : '';
  };
  const answered = mk('answered before the crash');
  const lost = mk('lost in the crash');
  const unsure = mk('launch begun');
  const now = Date.now();
  const u1 = dbApi.insertEvent(missionId, 'user', { message: { content: 'answered before the crash' } });
  dbApi.insertEvent(missionId, 'result', SUCCESS);
  const u2 = dbApi.insertEvent(missionId, 'user', { message: { content: 'lost in the crash' } });
  assert.equal(generalStore.updateTurn(answered, 'reserved', { state: 'delivered', missionId, userEventId: u1.id }, now), 'ok');
  // The result above belongs to the first turn: the second turn's event comes after it.
  assert.equal(generalStore.updateTurn(lost, 'reserved', { state: 'delivered', missionId, userEventId: u2.id }, now), 'ok');
  assert.equal(generalStore.updateTurn(unsure, 'reserved', { state: 'linked', missionId, launchStartedAt: now }, now), 'ok');
  recoverGeneral(generalId);
  assert.equal(state(answered), 'answered');
  assert.equal(state(lost), 'failed');
  assert.equal(state(unsure), 'uncertain');
});

/** A General with turn A answered and nothing in work. */
async function idleGeneral(): Promise<{ userId: string; generalId: string; missionId: string; fake: Fake; a: string }> {
  mode('on');
  const { userId, generalId } = person();
  const r = await say(userId, 'work A');
  assert.ok(r.ok);
  if (!r.ok) throw new Error('submit failed');
  missions.push(r.missionId!);
  await waitUntil(() => state(r.turnId) === 'delivered', 'A delivered');
  const fake = children.at(-1)!;
  return { userId, generalId, missionId: r.missionId!, fake, a: r.turnId };
}

test('fix1: a worker report that arrives while the General is idle is delivered at once (wrong: it waits for the next person message)', async () => {
  const { generalId, missionId, fake, a } = await idleGeneral();
  fake.line({ type: 'system', subtype: 'init', session_id: `sess-${missionId.slice(0, 6)}` });
  fake.line(SUCCESS);
  await waitUntil(() => state(a) === 'answered' && generalStore.getInstance(generalId)!.inflightTurnId === null, 'idle');
  assert.equal(await sendToAgent(missionId, 'worker report: done'), 'delivered');
  const sys = generalStore.listInbox(generalId).find((t) => t.kind === 'system')
    ?? (() => { throw new Error('no system receipt'); })();
  await waitUntil(() => state(sys.id) === 'delivered', 'the report delivered without another trigger');
});

test('fix1: a dead process without a provider session resumes from the thread; B is delivered, not stuck (wrong: the queue jams)', async () => {
  const { userId, generalId, missionId, fake, a } = await idleGeneral();
  // No init line: the provider never named a session. Then the process dies.
  fake.line(SUCCESS);
  await waitUntil(() => state(a) === 'answered', 'A answered');
  fake.exit(1);
  await waitUntil(() => dbApi.getMission(missionId)?.status !== 'running', 'the mission ended with its process');
  const spawned = children.length;
  const b = await say(userId, 'B after the crash');
  assert.ok(b.ok);
  if (!b.ok) return;
  await waitUntil(() => children.length > spawned, 'a new process for B');
  await waitUntil(() => state(b.turnId) === 'delivered', 'B delivered');
  assert.equal(generalStore.getTurn(b.turnId)!.missionId, missionId, 'same conversation');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, b.turnId);
});

test('fix1: a reply carries the quoted message to the agent; a reply to a foreign message is refused (wrong: only the bare text arrives)', async () => {
  const { userId, missionId, fake, a } = await idleGeneral();
  fake.line({ type: 'system', subtype: 'init', session_id: `sess-${missionId.slice(0, 6)}` });
  fake.line({ type: 'assistant', message: { content: [{ type: 'text', text: 'Option one or option two?' }] } });
  fake.line(SUCCESS);
  await waitUntil(() => state(a) === 'answered', 'A answered');
  const target = dbApi.listEvents(missionId).filter((e) => e.type === 'assistant').at(-1)
    ?? (() => { throw new Error('no assistant event'); })();
  const written = fake.written.length;
  const r = await submit({ actor: { person: true, userId }, surface: 'desktop', text: 'the second one', idempotencyKey: randomUUID(), replyTo: target.id });
  assert.ok(r.ok);
  await waitUntil(() => fake.written.length > written, 'the reply written to the process');
  const sent = fake.written.slice(written).join('');
  assert.ok(sent.includes('reply-to'), 'the quote header reached the agent');
  assert.ok(sent.includes('Option one or option two?'), 'with the quoted text');
  const bad = await submit({ actor: { person: true, userId }, surface: 'desktop', text: 'x', idempotencyKey: randomUUID(), replyTo: 999_999_999 });
  assert.equal(!bad.ok && bad.code, 'input_invalid');
});

test('fix1 (Low): a receipt claimed but never linked before a crash is delivered on the next pump (wrong: the queue stays wedged)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const r = generalStore.reserveTurn({
    id: randomUUID(), generalId, ownerUserId: userId, kind: 'person', idemKey: randomUUID(), fingerprint: 'fp',
    surface: 'desktop', mode: null, inputText: 'claimed only', now: Date.now(),
  });
  assert.equal(r.kind, 'reserved');
  if (r.kind !== 'reserved') return;
  generalStore.setInflightTurn(generalId, r.turn.id);
  recoverGeneral(generalId);
  const { pump } = await import('./general-port.js');
  await pump(generalId);
  await waitUntil(() => state(r.turn.id) === 'delivered', 'delivered');
  const m = generalStore.getTurn(r.turn.id)!.missionId;
  if (m) missions.push(m);
});

test('fix2: a queued worker report keeps its sender and message ids up to the user event (wrong: generic daemon text, the reply is not linked to the request)', async () => {
  const { generalId, missionId, fake, a } = await idleGeneral();
  fake.line({ type: 'system', subtype: 'init', session_id: `sess-${missionId.slice(0, 6)}` });
  fake.line(SUCCESS);
  await waitUntil(() => state(a) === 'answered' && generalStore.getInstance(generalId)!.inflightTurnId === null, 'idle');
  const origin = { kind: 'agent' as const, from: 'p.coder', mission_id: 'worker-mission', message_ids: ['msg-1'] };
  assert.equal(await sendToAgent(missionId, 'worker report: done', undefined, origin), 'delivered');
  const sys = generalStore.listInbox(generalId).find((t) => t.kind === 'system')
    ?? (() => { throw new Error('no system receipt'); })();
  await waitUntil(() => state(sys.id) === 'delivered', 'the report delivered');
  const ev = dbApi.listEvents(missionId).filter((e) => e.type === 'user').at(-1)!;
  const payload = JSON.parse(ev.payload) as { origin?: { kind?: string; from?: string; message_ids?: string[] } };
  assert.equal(payload.origin?.from, 'p.coder');
  assert.deepEqual(payload.origin?.message_ids, ['msg-1']);
});

// --- S2-2b: mode steer (Kap. 2 step 5) ---

const steerSay = (userId: string, text: string, key = randomUUID()) => submit({
  actor: { person: true, userId }, surface: 'desktop', text, idempotencyKey: key, mode: 'steer',
});

/** A protocol session the test drives: `finish()` ends the running prompt; `steer` optional (no steer = ACP cancel). */
async function protocolSession(
  t: { after: (fn: () => void) => void },
  steer?: () => Promise<boolean>,
): Promise<{ prompts: string[]; finish: () => void; steers: () => number }> {
  const { getBackend } = await import('./backends/index.js');
  const backend = getBackend('claude');
  const openSession = backend.openSession;
  t.after(() => { backend.openSession = openSession; });
  const prompts: string[] = [];
  let steers = 0;
  let end: (subtype: 'success' | 'cancelled') => void = () => {};
  backend.openSession = ({ host: sessionHost }) => {
    const info = { sessionId: `proto-${randomUUID().slice(0, 6)}`, resumed: false, capabilities: { loadSession: false, resume: false, mcp: false, image: false } };
    return {
      info,
      start: async () => info,
      prompt: (text: string) => new Promise((resolve) => {
        prompts.push(text);
        end = (subtype) => {
          sessionHost.emit({ type: 'result', payload: subtype === 'success' ? SUCCESS : { ...SUCCESS, subtype: 'cancelled', result: '' } });
          resolve({ stopReason: subtype === 'success' ? 'end_turn' : 'cancelled' });
        };
      }),
      ...(steer ? { steer: async () => { steers += 1; return steer(); } } : {}),
      cancel: async () => { setImmediate(() => end('cancelled')); },
      close: () => {},
    };
  };
  return { prompts, finish: () => end('success'), steers: () => steers };
}

test('steer, native: B is merged into A, one answer for both; the next message goes through after (wrong: B waits as its own turn)', async (t) => {
  mode('on');
  const s = await protocolSession(t, async () => true);
  const { userId, generalId } = person();
  const a = await say(userId, 'long work');
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const b = await steerSay(userId, 'change course');
  assert.ok(b.ok); if (!b.ok) return;
  assert.equal(b.state, 'merged');
  const row = generalStore.getTurn(b.turnId)!;
  assert.equal(row.mergedInto, a.turnId);
  assert.equal(row.steerMethod, 'native');
  assert.equal(s.steers(), 1);
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, a.turnId, 'A stays in work');
  s.finish();
  await waitUntil(() => state(a.turnId) === 'answered', 'A answered');
  assert.equal(state(b.turnId), 'merged');
  await waitUntil(() => generalStore.getInstance(generalId)!.inflightTurnId === null, 'nothing in work');
});

test('steer, lost ack: B is uncertain and never sent again; the queue goes on (wrong: B is delivered as a message later)', async (t) => {
  mode('on');
  const s = await protocolSession(t, async () => { throw new Error('connection reset after the request left'); });
  const { userId, generalId } = person();
  const a = await say(userId, 'long work');
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const b = await steerSay(userId, 'change course');
  assert.ok(b.ok); if (!b.ok) return;
  assert.equal(b.state, 'uncertain');
  const c = await say(userId, 'next question');
  assert.ok(c.ok); if (!c.ok) return;
  s.finish();
  await waitUntil(() => state(a.turnId) === 'answered', 'A answered');
  await waitUntil(() => state(c.turnId) === 'delivered', 'C delivered');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, c.turnId);
  assert.equal(s.prompts.filter((p) => p.includes('change course')).length, 0, 'B never sent as a prompt');
  assert.equal(s.steers(), 1);
});

test('steer, ACP without steer: A is cancelled, B is the turn in work and gets its own answer (wrong: B stays outside the queue)', async (t) => {
  mode('on');
  const s = await protocolSession(t);
  const { userId, generalId } = person();
  const a = await say(userId, 'long work');
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const c = await say(userId, 'waiting message');
  assert.ok(c.ok); if (!c.ok) return;
  const b = await steerSay(userId, 'change course');
  assert.ok(b.ok); if (!b.ok) return;
  await waitUntil(() => state(a.turnId) === 'cancelled', 'A cancelled');
  await waitUntil(() => state(b.turnId) === 'delivered', 'B delivered');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, b.turnId, 'B in work, not C');
  assert.equal(state(c.turnId), 'reserved', 'C still waits');
  assert.ok(s.prompts.some((p) => p.includes('change course')));
  s.finish();
  await waitUntil(() => state(b.turnId) === 'answered', 'B answered');
  await waitUntil(() => state(c.turnId) === 'delivered', 'C after B');
  s.finish();
  await waitUntil(() => state(c.turnId) === 'answered', 'C answered');
});

test('steer on a live stdin: B waits and goes before an older waiting message when A ends (wrong: written mid-turn, or after the others)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const a = await say(userId, 'work A');
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const fake = children.at(-1)!;
  fake.line({ type: 'system', subtype: 'init', session_id: `sess-${a.missionId!.slice(0, 6)}` });
  const c = await say(userId, 'older message');
  assert.ok(c.ok); if (!c.ok) return;
  const written = fake.written.length;
  const b = await steerSay(userId, 'change course');
  assert.ok(b.ok); if (!b.ok) return;
  assert.equal(b.state, 'reserved');
  assert.equal(generalStore.getTurn(b.turnId)!.steerMethod, 'queued');
  assert.equal(fake.written.length, written, 'nothing written while A runs');
  fake.line(SUCCESS);
  await waitUntil(() => state(a.turnId) === 'answered', 'A answered');
  await waitUntil(() => state(b.turnId) === 'delivered', 'B delivered first');
  assert.equal(state(c.turnId), 'reserved');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, b.turnId);
  fake.line(SUCCESS);
  await waitUntil(() => state(c.turnId) === 'delivered', 'then C');
  fake.line(SUCCESS);
  await waitUntil(() => state(c.turnId) === 'answered', 'C answered');
});

test('steer with no turn in work waits like a message; a steer and a message under one key conflict', async () => {
  mode('on');
  const { userId } = person();
  const key = randomUUID();
  const b = await steerSay(userId, 'just this', key);
  assert.ok(b.ok); if (!b.ok) return;
  missions.push(b.missionId!);
  await waitUntil(() => state(b.turnId) === 'delivered', 'delivered as a turn of its own');
  const again = await say(userId, 'just this', key);
  assert.equal(again.ok, false);
  if (!again.ok) assert.equal(again.code, 'fingerprint_conflict');
  children.at(-1)!.line(SUCCESS);
  await waitUntil(() => state(b.turnId) === 'answered', 'answered');
});

// --- S2-2b: attachments (stored before the receipt, in the conversation's own folder) ---

const fileSay = (userId: string, text: string, attachments: unknown[], key = randomUUID()) => submit({
  actor: { person: true, userId }, surface: 'desktop', text, idempotencyKey: key, attachments,
});
const b64 = (s: string) => Buffer.from(s).toString('base64');

test('files: stored in the folder of the conversation the first turn spawns, announced to the agent; a retry stores nothing new (wrong: files outside the fence, or one folder per retry)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const key = randomUUID();
  const files = [{ name: 'plan.txt', data: b64('the plan'), mime: 'text/plain' }];
  const a = await fileSay(userId, 'read this', files, key);
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  const conv = generalStore.getInstance(generalId)!.conversationMissionId;
  assert.equal(a.missionId, conv, 'the turn spawned the reserved conversation id');
  const row = generalStore.getTurn(a.turnId)!;
  assert.equal(row.inputAttachments.length, 1);
  const stored = row.inputAttachments[0]!;
  assert.ok(stored.path.startsWith(join(chatAttachmentsRoot(), a.missionId!)), 'inside the mission folder');
  assert.equal(readFileSync(stored.path, 'utf8'), 'the plan');
  assert.ok(!JSON.stringify(row).includes(files[0]!.data), 'no bytes in the receipt');
  await waitUntil(() => state(a.turnId) === 'delivered', 'delivered');
  const ev = dbApi.listEvents(a.missionId!).find((e) => e.type === 'user');
  assert.ok(ev && ev.payload.includes(stored.path.replace(/\\/g, '\\\\')), 'the agent is told the path');
  const again = await fileSay(userId, 'read this', files, key);
  assert.ok(again.ok && again.duplicate, 'same receipt');
  assert.equal(readdirSync(join(chatAttachmentsRoot(), a.missionId!)).length, 1, 'one turn folder only');
  const other = await fileSay(userId, 'read this', [{ ...files[0], data: b64('another plan') }], key);
  assert.equal(other.ok, false, 'other bytes under the key');
  if (!other.ok) assert.equal(other.code, 'fingerprint_conflict');
  assert.equal(readdirSync(join(chatAttachmentsRoot(), a.missionId!)).length, 1, 'the refused try left nothing');
  children.at(-1)!.line(SUCCESS);
  await waitUntil(() => state(a.turnId) === 'answered', 'answered');
});

test('files: an empty one is skipped and reported; more than 20 or not a list is input_invalid, nothing stored', async () => {
  mode('on');
  const { userId, generalId } = person();
  const a = await fileSay(userId, 'two files', [{ name: 'ok.txt', data: b64('x') }, { name: 'empty.txt', data: '' }]);
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  assert.deepEqual(a.skipped, [{ name: 'empty.txt', reason: 'empty' }]);
  assert.equal(generalStore.getTurn(a.turnId)!.inputAttachments.length, 1);
  const many = await fileSay(userId, 'many', Array.from({ length: 21 }, (_, i) => ({ name: `f${i}`, data: b64('x') })));
  assert.equal(many.ok, false);
  if (!many.ok) assert.equal(many.code, 'input_invalid');
  const bad = await submit({ actor: { person: true, userId }, surface: 'desktop', text: 'x', idempotencyKey: randomUUID(), attachments: 'nope' as unknown as unknown[] });
  assert.equal(bad.ok, false);
  assert.equal(generalStore.listInbox(generalId).filter((t) => t.inputText !== 'two files').length, 0);
  children.at(-1)!.line(SUCCESS);
  await waitUntil(() => state(a.turnId) === 'answered', 'answered');
});

test('files on a backend that cannot open them: attachments_unsupported, no receipt, nothing on disk (wrong: the files are dropped silently)', async (t) => {
  mode('on');
  const { registerDialect, registerProfile } = await import('./backends/registry.js');
  const { memoryDialect } = await import('../tests/helpers/example-dialects.js') as { memoryDialect: import('./backends/types.js').RemoteDialect };
  const disposers = [
    registerDialect('s22b-files', 's22b-remote', memoryDialect),
    registerProfile('s22b-files', { id: 's22b-no-files', dialect: 's22b-remote', label: 'no files', defaultModel: null, models: [], env: {}, capabilities: { attachments: false } }),
  ];
  t.after(() => { for (const d of disposers) d(); });
  const agent = `s22b-nofiles-${randomUUID().slice(0, 6)}`;
  upsertAgent({ name: agent, system_prompt: 'x', config: { cwd: tmpdir(), backend: 's22b-no-files', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  const userId = `u-${randomUUID().slice(0, 8)}`;
  const generalId = `g-${randomUUID().slice(0, 8)}`;
  generalStore.ensureInstance({ id: generalId, ownerUserId: userId, agentName: agent, now: Date.now() });
  const r = await fileSay(userId, 'read this', [{ name: 'plan.txt', data: b64('the plan') }]);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, 'attachments_unsupported');
  assert.equal(generalStore.listInbox(generalId).length, 0, 'no receipt');
  assert.equal(generalStore.getInstance(generalId)!.conversationMissionId, null, 'no folder reserved');
});

// --- S2-2b fix1 (Codex p13s22bcodex1) ---

test('fix1 Nr. 1: a native steer marker left by a crash is uncertain on restart and never delivered (wrong: the queue sends B as a prompt)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const r = generalStore.reserveTurn({
    id: randomUUID(), generalId, ownerUserId: userId, kind: 'person', idemKey: randomUUID(), fingerprint: 'f',
    surface: 'desktop', mode: 'steer', inputText: 'steer that may have arrived', now: Date.now(),
  });
  assert.equal(r.kind, 'reserved'); if (r.kind !== 'reserved') return;
  assert.equal(generalStore.updateTurn(r.turn.id, 'reserved', { steerMethod: 'native' }, Date.now()), 'ok');
  const spawned = children.length;
  recoverGeneral(generalId);
  assert.equal(state(r.turn.id), 'uncertain');
  // Second line: a native marker reaching deliver() (no restart in between) is settled, not sent.
  const r2 = generalStore.reserveTurn({
    id: randomUUID(), generalId, ownerUserId: userId, kind: 'person', idemKey: randomUUID(), fingerprint: 'f',
    surface: 'desktop', mode: 'steer', inputText: 'second marker', now: Date.now(),
  });
  if (r2.kind !== 'reserved') return;
  generalStore.updateTurn(r2.turn.id, 'reserved', { steerMethod: 'native' }, Date.now());
  const { pump } = await import('./general-port.js');
  await pump(generalId);
  assert.equal(state(r2.turn.id), 'uncertain');
  assert.equal(children.length, spawned, 'nothing launched');
});

test('fix1 Nr. 2: an ACP cancel not acknowledged in time leaves B linked behind A, delivered only after A ends (wrong: two turns delivered)', async (t) => {
  mode('on');
  process.env.TIMON_STEER_CANCEL_WAIT_MS = '150';
  t.after(() => { delete process.env.TIMON_STEER_CANCEL_WAIT_MS; });
  const { getBackend } = await import('./backends/index.js');
  const backend = getBackend('claude');
  const openSession = backend.openSession;
  t.after(() => { backend.openSession = openSession; });
  const prompts: string[] = [];
  let end: (subtype: 'success' | 'cancelled') => void = () => {};
  backend.openSession = ({ host: sessionHost }) => {
    const info = { sessionId: `slow-${randomUUID().slice(0, 6)}`, resumed: false, capabilities: { loadSession: false, resume: false, mcp: false, image: false } };
    return {
      info,
      start: async () => info,
      prompt: (text: string) => new Promise((resolve) => {
        prompts.push(text);
        end = (subtype) => {
          sessionHost.emit({ type: 'result', payload: subtype === 'success' ? SUCCESS : { ...SUCCESS, subtype: 'cancelled', result: '' } });
          resolve({ stopReason: subtype === 'success' ? 'end_turn' : 'cancelled' });
        };
      }),
      cancel: async () => {}, // acknowledged only later, by the test
      close: () => {},
    };
  };
  const { userId, generalId } = person();
  const a = await say(userId, 'long work');
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  await waitUntil(() => state(a.turnId) === 'delivered', 'A delivered');
  const b = await steerSay(userId, 'change course');
  assert.ok(b.ok); if (!b.ok) return;
  assert.equal(state(b.turnId), 'linked', 'B waits linked');
  assert.equal(state(a.turnId), 'delivered');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, a.turnId, 'A stays in work');
  assert.ok(!prompts.some((p) => p.includes('change course')), 'B not sent yet');
  end('cancelled');
  await waitUntil(() => state(a.turnId) === 'cancelled', 'A cancelled');
  await waitUntil(() => state(b.turnId) === 'delivered', 'B delivered after A');
  assert.equal(generalStore.getInstance(generalId)!.inflightTurnId, b.turnId);
  end('success');
  await waitUntil(() => state(b.turnId) === 'answered', 'B answered');
});

test('fix1 Nr. 3: two files with one name keep both contents (wrong: the second overwrites the first)', async () => {
  mode('on');
  const { userId } = person();
  const a = await fileSay(userId, 'two reports', [{ name: 'report.txt', data: b64('first') }, { name: 'REPORT.txt', data: b64('second') }]);
  assert.ok(a.ok); if (!a.ok) return;
  missions.push(a.missionId!);
  const files = generalStore.getTurn(a.turnId)!.inputAttachments;
  assert.equal(new Set(files.map((f) => f.path.toLowerCase())).size, 2, 'two paths');
  assert.deepEqual(files.map((f) => readFileSync(f.path, 'utf8')), ['first', 'second']);
  await waitUntil(() => state(a.turnId) === 'delivered', 'delivered');
  children.at(-1)!.line(SUCCESS);
  await waitUntil(() => state(a.turnId) === 'answered', 'answered');
});

test('fix1 Nr. 4: the sweeper keeps a conversation folder whose mission row does not exist yet (wrong: an orphan, deleted)', () => {
  const { generalId } = person();
  const id = generalStore.reserveConversation(generalId, randomUUID())!;
  assert.equal(dbApi.getMission(id), undefined);
  assert.deepEqual(missionLifetime(id), { live: true, endedAt: null });
  assert.equal(missionLifetime(randomUUID()), null, 'a real orphan stays an orphan');
});

test('fix1 Nr. 5: a write that fails midway leaves no file and answers busy (wrong: files without a receipt)', async () => {
  mode('on');
  const { userId, generalId } = person();
  const boom = { data: b64('x'), get name(): string { throw new Error('disk full'); } };
  const r = await fileSay(userId, 'two files', [{ name: 'ok.txt', data: b64('written') }, boom]);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.code, 'busy');
  const conv = generalStore.getInstance(generalId)!.conversationMissionId!;
  const dir = join(chatAttachmentsRoot(), conv);
  const left = existsSync(dir) ? readdirSync(dir) : [];
  assert.deepEqual(left, [], 'no turn folder left');
  assert.equal(generalStore.listInbox(generalId).length, 0, 'no receipt');
});

test('P16a-2: a person\'s General turn launches attended when the fence is unavailable on linux; a system turn stays refused', async () => {
  // Wrong variant: the queue launches outside attendance, so the person's first General message
  // is refused like any unattended wake (HTTP 202 with a failed turn, no process).
  mode('on');
  const host = getHost();
  const previousFence = host.fence;
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const { launchDeferralOf } = await import('./launch-deferrals.js');
  const { pump } = await import('./general-port.js');
  host.fence = {
    mechanism: 'landlock',
    probe: () => ({ available: false, reason: 'kernel without Landlock', abi: 0 }),
    wrap: () => { throw new Error('never'); },
    witness: async () => ({ ok: true as const }),
  };
  // Pin linux + defeat the test unfenced transition so unattended work is refused here.
  Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
  setSetting('TIMON_WINDOWS_UNATTENDED', 'block');
  invalidateSettingsCache();
  try {
    const { userId, generalId } = person();
    const before = children.length;
    const r = await say(userId, 'attended general');
    assert.ok(r.ok, 'person submit ok');
    if (!r.ok) return;
    missions.push(r.missionId!);
    await waitUntil(() => state(r.turnId) === 'delivered', 'person turn delivered under unavailable fence');
    assert.ok(children.length > before, 'a process started for the person');

    const sysOwner = person();
    const reserved = generalStore.reserveTurn({
      id: randomUUID(), generalId: sysOwner.generalId, ownerUserId: sysOwner.userId, kind: 'system',
      idemKey: null, fingerprint: null, surface: null, mode: null, inputText: 'system wake', now: Date.now(),
    });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;
    const spawned = children.length;
    await pump(sysOwner.generalId);
    // launch_started is written before the fence decision, so a refusal reads uncertain (2.2).
    assert.equal(state(reserved.turn.id), 'uncertain', 'system turn refused without a fence');
    assert.equal(children.length, spawned, 'system turn launched nothing');
    const sys = generalStore.getTurn(reserved.turn.id)!;
    assert.ok(sys.missionId);
    assert.equal(launchDeferralOf('mission', sys.missionId!)?.code, 'fence_unavailable');
  } finally {
    host.fence = previousFence;
    Object.defineProperty(process, 'platform', platformDesc);
    setSetting('TIMON_WINDOWS_UNATTENDED', null);
    invalidateSettingsCache();
  }
});
