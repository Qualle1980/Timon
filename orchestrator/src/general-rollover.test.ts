/**
 * A person's own new chat with the General (owner decision 2026-12-08, live test 5): it opens a NEW
 * conversation and closes the old one, the owner's current conversation points at the new one at
 * once, and the screen is told. A slot that still drains is waited for, and a failed slot ends the
 * wait with the reason. A handoff or a compaction no longer moves the conversation: it is compacted
 * in place (`general-handoff-session.test.ts`, `general-fresh-session.test.ts`).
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
  spawnAgent, upsertAgent, killAgent, isRunning, setFreshSessionSlotWaitForTest,
  turnPreparing, setGeneralSlotPhaseForTest, FRESH_SESSION_SLOT_WAIT_MS,
} = await import('./agent.js');
const { SLOT_DRAIN_LIMIT_MS, SLOT_SETTLE_INTERVAL_MS } = await import('./host/windows-slots.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { dbApi } = await import('./db.js');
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

test("(9) a person's new chat reads as a turn on its way from the move until it runs (live test 6, L6-2)", async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    const next = await general();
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

test("(11) a failed General slot ends the wait of a person's new chat at once", async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 60_000, retryMs: 20 });
  try {
    const first = await general();
    busyLaunches = 1_000_000;
    setGeneralSlotPhaseForTest(() => 'failed');
    const started = Date.now();
    await assert.rejects(spawnAgent(GENERAL, 'a new chat', { channel: 'web' }, { supersedeGeneral: true }), /slot wg failed/);
    assert.ok(Date.now() - started < 5_000, 'not waited out');
    assert.notEqual(dbApi.getMission(first)?.status, 'running');
  } finally {
    busyLaunches = 0;
    setGeneralSlotPhaseForTest(null);
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});
