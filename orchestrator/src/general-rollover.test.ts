/**
 * The General's conversation moves to a new one (owner decision 2026-12-08, live test 5): a handoff
 * or a compaction opens a NEW conversation and closes the old one, the owner's current conversation
 * points at the new one at once, and the screen is told. One move per owner at a time, a slot that
 * still drains is waited for, only a person's stop ends the wait, no sweep closes a conversation
 * mid-move, and a person's own new chat takes over from a General that still runs.
 *
 * `npm test -- src/general-rollover.test.ts`
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const {
  spawnAgent, upsertAgent, killAgent, isRunning, setFreshSessionSlotWaitForTest, rolloverGeneralConversationForTest,
  reapStaleMissions, underGeneralRollover, turnPreparing, setGeneralSlotPhaseForTest, FRESH_SESSION_SLOT_WAIT_MS,
} = await import('./agent.js');
const { SLOT_DRAIN_LIMIT_MS, SLOT_SETTLE_INTERVAL_MS } = await import('./host/windows-slots.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { db, dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');

/** Launches refused as a busy slot before the next one runs (the old process's slot still draining). */
let busyLaunches = 0;
/** Launches refused so far, busy or not. */
let refusedLaunches = 0;
const launches: Array<{ resume: string | null; message: string }> = [];

const SCRIPT = `
const out = (e) => console.log(JSON.stringify(e));
const sid = 'session-' + process.pid;
out({ type: 'system', payload: { subtype: 'init', session_id: sid } });
out({ type: 'result', payload: { subtype: 'success', is_error: false, result: 'ok' } });
process.stdin.on('data', () => out({ type: 'result', payload: { subtype: 'success', is_error: false, result: 'ok' } }));
`;

const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    if (busyLaunches > 0) {
      busyLaunches -= 1;
      refusedLaunches += 1;
      throw new LaunchRefusedError('slot_busy', "the General's slot wg is taken by another launch of the General", 'send the message again once wg is free');
    }
    launches.push({ resume: opts.resumeSession, message: opts.message });
    return { cmd: WITNESS_CLI, args: ['-e', SCRIPT], cwd: opts.cfg.cwd, initialStdin: null };
  },
  writeUserInput(proc, text) { proc.stdin.write(`${text.replace(/\n/g, ' ')}\n`); },
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
const removeDialect = registerDialect('rollover-test', 'rollover', dialect);
const removeProfile = registerProfile('rollover-test', {
  id: 'rollover', dialect: 'rollover', label: 'Rollover', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const GENERAL = 'rollgeneral';
upsertAgent({
  name: GENERAL,
  system_prompt: 'You are a witness.',
  config: { role: 'orchestrator', backend: 'rollover', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
});
setMainAgentName(GENERAL);

type Moved = { from: string; to: string; ownerUserId: string | null; pointerThen: string | null; preparingThen: boolean };
const moves: Moved[] = [];
const onEvent = (ev: { kind: string; from?: string; to?: string; ownerUserId?: string | null }): void => {
  if (ev.kind === 'general_conversation_moved' && ev.from && ev.to) {
    // The pointer as the screen hears of the move: it must already name the new conversation.
    moves.push({
      from: ev.from, to: ev.to, ownerUserId: ev.ownerUserId ?? null, pointerThen: dbApi.currentMainConversation(ev.ownerUserId ?? null),
      // What a chat that opens the new conversation now reads (`turn_preparing` of its detail).
      preparingThen: turnPreparing(ev.to),
    });
  }
};
bus.on('event', onEvent);

after(() => {
  bus.off('event', onEvent);
  busyLaunches = 0;
  setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  setGeneralSlotPhaseForTest(null);
  for (const m of dbApi.listRunningMissions()) killAgent(m.id, { source: 'test' });
  removeProfile();
  removeDialect();
});

const resultCount = (missionId: string) => dbApi.listEvents(missionId).filter((e) => e.type === 'result').length;
const payloadOf = (e: { payload: unknown }): Record<string, unknown> =>
  (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload) as Record<string, unknown>;
const movedEvent = (missionId: string) => dbApi.listEvents(missionId).find((e) => e.type === 'context_conversation_moved');
const movedTo = (missionId: string): string | null => {
  const ev = movedEvent(missionId);
  return ev ? String(payloadOf(ev).to) : null;
};
const successorCount = (missionId: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM missions WHERE forked_from = ?`).get(missionId) as { n: number }).n;

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function general(): Promise<string> {
  const missionId = await spawnAgent(GENERAL, 'hello');
  await until(() => resultCount(missionId) === 1, 'the first result');
  return missionId;
}

test('(1) a move opens a new conversation, points the current one at it at once and closes the old one', async () => {
  const before = launches.length;
  const old = await general();
  const outcome = await rolloverGeneralConversationForTest(old, '/handoffs/a.md');
  assert.equal(outcome, 'started');
  const next = movedTo(old);
  assert.ok(next, 'the old conversation points at the new one');
  assert.notEqual(next, old);
  assert.equal(dbApi.getMission(old)?.status, 'terminated', 'the old conversation is closed');
  assert.ok(!isRunning(old));
  assert.equal(dbApi.getMission(next)?.forked_from, old);
  assert.equal(dbApi.currentMainConversation(null), next);
  const move = moves.find((m) => m.from === old);
  assert.ok(move, 'the screen is told');
  assert.equal(move.to, next);
  assert.equal(move.pointerThen, next, 'the pointer moved before the screen heard of it');
  await until(() => resultCount(next) === 1, 'the new conversation answers its kickoff');
  assert.ok(isRunning(next));
  assert.equal(launches.length, before + 2);
  assert.equal(launches[before + 1]!.resume, null, 'a fresh session');
  assert.match(launches[before + 1]!.message, /Read your handoff first: \/handoffs\/a\.md/);
  assert.ok(!underGeneralRollover(old) && !underGeneralRollover(next), 'the lock is released');
});

test('(2) a second move of the same owner while one runs is busy: one new conversation only', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 5000, retryMs: 50 });
  try {
    const a = await general();
    const b = await general();
    busyLaunches = 6;
    const first = rolloverGeneralConversationForTest(a);
    await until(() => movedTo(a) !== null, 'the first move is under way');
    assert.equal(await rolloverGeneralConversationForTest(b), 'busy', 'the owner\'s lock is held');
    assert.equal(await first, 'started');
    assert.equal(movedTo(b), null, 'the second conversation was not moved');
    assert.equal(dbApi.getMission(b)?.status, 'running');
    assert.equal(successorCount(a), 1, 'one new conversation');
    assert.equal(successorCount(b), 0, 'none forked from the second');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('(3) a slot that still drains is waited for: the new conversation starts once it is free', async () => {
  // The wait is cut from 60 s; the refusals stand in for about 30 s of draining.
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    const old = await general();
    busyLaunches = 15;
    const refusedBefore = refusedLaunches;
    assert.equal(await rolloverGeneralConversationForTest(old), 'started');
    assert.equal(refusedLaunches - refusedBefore, 15, 'every busy refusal was met with a new try');
    const next = movedTo(old)!;
    await until(() => resultCount(next) === 1, 'the new conversation answers');
    assert.equal(dbApi.getMission(next)?.status, 'running');
    assert.ok(isRunning(next));
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('(4) a person\'s stop during the wait ends it: nothing starts any more', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    const old = await general();
    busyLaunches = 1_000_000;
    const before = launches.length;
    const outcome = rolloverGeneralConversationForTest(old);
    await until(() => movedTo(old) !== null, 'the move');
    const next = movedTo(old)!;
    killAgent(next, { source: 'test', reason: 'user_stop' });
    assert.equal(await outcome, 'refused', 'the stop ends the move');
    const refusedAtStop = refusedLaunches;
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(refusedLaunches - refusedAtStop <= 1, 'no more tries after the stop');
    assert.equal(launches.length, before, 'nothing launched');
    assert.notEqual(dbApi.getMission(next)?.status, 'running');
    assert.ok(!isRunning(next));
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('(6) the reaper leaves a conversation alone while it moves', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    const old = await general();
    busyLaunches = 1_000_000;
    const outcome = rolloverGeneralConversationForTest(old);
    await until(() => movedTo(old) !== null, 'the move');
    const next = movedTo(old)!;
    assert.ok(underGeneralRollover(next));
    // Far past any grace: without its process, a running row would read as an orphan.
    reapStaleMissions([], Date.now() + 24 * 3_600_000);
    assert.equal(dbApi.getMission(next)?.status, 'running', 'not reaped mid-move');
    busyLaunches = 0;
    assert.equal(await outcome, 'started');
    await until(() => resultCount(next) === 1, 'the new conversation answers');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('(8) a person\'s new chat while the General runs takes over from it instead of failing on its slot', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    const old = await general();
    // The old process's slot drains for a moment after it ends.
    busyLaunches = 3;
    const next = await spawnAgent(GENERAL, 'a new chat', { channel: 'web' }, { supersedeGeneral: true });
    assert.equal(busyLaunches, 0, 'the busy slot was waited for');
    assert.equal(dbApi.getMission(next)?.status, 'running', 'no spawn_failed');
    assert.equal(dbApi.getMission(old)?.status, 'terminated', 'the old General is closed');
    assert.ok(!isRunning(old));
    assert.equal(movedTo(old), next);
    assert.equal(payloadOf(movedEvent(old)!).reason, 'person_new_chat');
    assert.equal(dbApi.currentMainConversation(null), next);
    assert.ok(moves.some((m) => m.from === old && m.to === next), 'the screen is told');
    await until(() => resultCount(next) === 1, 'the new chat answers');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('(9) the new conversation reads as a turn on its way from the move until it runs (live test 6, L6-2)', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    // The handoff path: announced before the slot drained.
    const old = await general();
    busyLaunches = 5;
    assert.equal(await rolloverGeneralConversationForTest(old), 'started');
    const next = movedTo(old)!;
    const move = moves.find((m) => m.from === old)!;
    assert.equal(move.preparingThen, true, 'a chat bound at the move opens its stream');
    assert.ok(dbApi.listEvents(next).some((e) => e.type === 'context_conversation_waiting'), 'the wait is said in the thread');
    assert.equal(dbApi.listEvents(next).filter((e) => e.type === 'context_conversation_waiting').length, 1, 'said once');
    assert.equal(turnPreparing(next), false, 'running now: the preparation is over');
    assert.ok(isRunning(next));
    // The person's own new chat.
    busyLaunches = 3;
    const chat = await spawnAgent(GENERAL, 'a new chat', { channel: 'web' }, { supersedeGeneral: true });
    const personMove = moves.find((m) => m.from === next)!;
    assert.equal(personMove.to, chat);
    assert.equal(personMove.preparingThen, true);
    assert.equal(turnPreparing(chat), false);
    await until(() => resultCount(chat) === 1, 'the new chat answers');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('(10) the slot wait outlasts a stop, a full drain and a settle round with room to spare (live test 6, L6-4)', () => {
  // Live test 6 measured 53 and 59 s against the former 60 s bound.
  assert.ok(FRESH_SESSION_SLOT_WAIT_MS >= 150_000, `${FRESH_SESSION_SLOT_WAIT_MS} ms`);
  assert.ok(FRESH_SESSION_SLOT_WAIT_MS >= 2 * (10_000 + SLOT_DRAIN_LIMIT_MS + SLOT_SETTLE_INTERVAL_MS) + 60_000);
});

test('(11) a failed General slot ends the wait at once, with the reason in the thread', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    const old = await general();
    busyLaunches = 1_000_000;
    setGeneralSlotPhaseForTest(() => 'failed');
    const started = Date.now();
    await assert.rejects(rolloverGeneralConversationForTest(old), /slot wg failed/);
    assert.ok(Date.now() - started < 5_000, 'not waited out');
    const next = movedTo(old)!;
    assert.equal(dbApi.getMission(next)?.status, 'failed');
    assert.equal(turnPreparing(next), false);
    const failed = dbApi.listEvents(next).find((e) => e.type === 'context_conversation_failed');
    assert.ok(failed, 'the new chat says why');
    assert.match(String(payloadOf(failed).error), /failed/);
    assert.ok(dbApi.listEvents(next).some((e) => e.type === 'spawn_failed'));
    // A person's new chat meets the same end.
    busyLaunches = 0;
    setGeneralSlotPhaseForTest(null);
    const first = await general();
    busyLaunches = 1_000_000;
    setGeneralSlotPhaseForTest(() => 'failed');
    await assert.rejects(spawnAgent(GENERAL, 'a new chat', { channel: 'web' }, { supersedeGeneral: true }), /slot wg failed/);
    assert.notEqual(dbApi.getMission(first)?.status, 'running');
  } finally {
    busyLaunches = 0;
    setGeneralSlotPhaseForTest(null);
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});
