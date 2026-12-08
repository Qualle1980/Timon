/**
 * After the General's CLI compacted on its own, the turn that wrote the handoff ends and the next
 * one starts on a fresh session pointed at that handoff (`general-context-window.ts`): no `--resume`,
 * the mission and its thread go on. A person's `/compact`, and any other agent's conversation,
 * keep their session.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, sendToAgent, killAgent, isRunning, setFreshSessionSlotWaitForTest } = await import('./agent.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');

/** Launches refused as a busy slot before the next one runs (the old process's slot still draining). */
let busyLaunches = 0;
/** Each launch: the session it resumed and the first message it was given. */
const launches: Array<{ resume: string | null; message: string }> = [];

// Each launch names its own session. A stdin line `auto-compact` (or `manual-compact`) answers with
// the CLI's compaction boundary, then the General's handoff line, as a compacted turn does.
const SCRIPT = `
const out = (e) => console.log(JSON.stringify(e));
const sid = 'session-' + process.pid;
const turn = (text) => out({ type: 'result', payload: { subtype: 'success', is_error: false, result: text } });
out({ type: 'system', payload: { subtype: 'init', session_id: sid } });
turn('ok');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    const trigger = line.startsWith('auto-compact') ? 'auto' : line.startsWith('manual-compact') ? 'manual' : null;
    if (trigger) {
      out({ type: 'system', payload: { subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: 400000 } } });
      turn('Handoff written.\\nHANDOFF: /handoffs/2026-12-05-1730.md');
    } else turn('ok');
  }
});
`;

const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    if (busyLaunches > 0) {
      busyLaunches -= 1;
      throw new LaunchRefusedError('slot_busy', "the General's slot wg is taken by another launch of the General", 'send the message again once wg is free');
    }
    launches.push({ resume: opts.resumeSession, message: opts.message });
    return { cmd: WITNESS_CLI, args: ['-e', SCRIPT], cwd: opts.cfg.cwd, initialStdin: null };
  },
  writeUserInput(proc, text) { proc.stdin.write(`${text.replace(/\n/g, ' ')}\n`); },
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
const removeDialect = registerDialect('fresh-session-test', 'fresh-session', dialect);
const removeProfile = registerProfile('fresh-session-test', {
  id: 'fresh-session', dialect: 'fresh-session', label: 'Fresh', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const GENERAL = 'freshgeneral';
const WORKER = 'freshworker';
for (const [name, role] of [[GENERAL, 'orchestrator'], [WORKER, 'coder']] as const) {
  upsertAgent({
    name,
    system_prompt: 'You are a witness.',
    config: { role, backend: 'fresh-session', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
  });
}
setMainAgentName(GENERAL);

const completed: string[] = [];
const onEvent = (ev: { kind: string; missionId?: string }): void => {
  if (ev.kind === 'mission_complete' && ev.missionId) completed.push(ev.missionId);
};
bus.on('event', onEvent);

const missions: string[] = [];
after(() => {
  bus.off('event', onEvent);
  for (const id of missions) killAgent(id, { source: 'test' });
  removeProfile();
  removeDialect();
});

const resultCount = (missionId: string) => dbApi.listEvents(missionId).filter((e) => e.type === 'result').length;

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function settle(ms = 300): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

test('an automatic compaction of the General ends in a fresh session that reads the handoff', async () => {
  const before = launches.length;
  const missionId = await spawnAgent(GENERAL, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');
  const firstSession = dbApi.getMission(missionId)?.session_id;
  assert.ok(firstSession, 'the first session is recorded');

  assert.equal(await sendToAgent(missionId, 'auto-compact'), 'delivered');
  // The compacted turn's result, then the kickoff turn of the fresh process.
  await until(() => launches.length === before + 2, 'the fresh launch');
  await until(() => resultCount(missionId) === 3, 'the fresh session answers');
  const fresh = launches[before + 1]!;
  assert.equal(fresh.resume, null, 'no --resume: a fresh session');
  assert.match(fresh.message, /Read your handoff first: \/handoffs\/2026-12-05-1730\.md/);
  await until(() => dbApi.getMission(missionId)?.session_id !== firstSession, 'the new session replaces the old one');
  assert.ok(isRunning(missionId), 'the fresh CLI owns the conversation');
  assert.equal(dbApi.getMission(missionId)?.status, 'running');
  assert.ok(!completed.includes(missionId), 'the fresh start is not the end of the mission');
  const marker = dbApi.listEvents(missionId).find((e) => e.type === 'context_fresh_session');
  assert.ok(marker, 'the thread says the session started afresh');

  // Once only: the next message goes to the fresh process.
  assert.equal(await sendToAgent(missionId, 'go on'), 'delivered');
  await until(() => resultCount(missionId) === 4, 'the next result');
  assert.equal(launches.length, before + 2);
});

test('a person\'s /compact keeps the General\'s session', async () => {
  const before = launches.length;
  const missionId = await spawnAgent(GENERAL, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');
  assert.equal(await sendToAgent(missionId, 'manual-compact'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the compacted turn');
  await settle();
  assert.equal(launches.length, before + 1, 'no relaunch');
});

test('a fresh session waits while the General\'s slot is still taken, then starts (K2)', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 3000, retryMs: 50 });
  try {
    const before = launches.length;
    const missionId = await spawnAgent(GENERAL, 'hello');
    missions.push(missionId);
    await until(() => resultCount(missionId) === 1, 'the first result');
    busyLaunches = 2;
    assert.equal(await sendToAgent(missionId, 'auto-compact'), 'delivered');
    await until(() => launches.length === before + 2, 'the fresh launch after the slot came free');
    await until(() => resultCount(missionId) === 3, 'the fresh session answers');
    assert.equal(busyLaunches, 0, 'both busy refusals were met');
    assert.equal(launches[before + 1]!.resume, null);
    assert.equal(dbApi.getMission(missionId)?.status, 'running');
    assert.ok(isRunning(missionId), 'the fresh CLI owns the conversation');
    assert.ok(!completed.includes(missionId), 'a busy slot does not end the mission');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('a fresh session gives up once its slot stays taken past the wait', async () => {
  setFreshSessionSlotWaitForTest({ waitMs: 200, retryMs: 50 });
  try {
    const missionId = await spawnAgent(GENERAL, 'hello');
    missions.push(missionId);
    await until(() => resultCount(missionId) === 1, 'the first result');
    busyLaunches = 1000;
    assert.equal(await sendToAgent(missionId, 'auto-compact'), 'delivered');
    await until(() => dbApi.getMission(missionId)?.status !== 'running', 'the mission ends after the wait');
    assert.equal(dbApi.getMission(missionId)?.status, 'terminated');
  } finally {
    busyLaunches = 0;
    setFreshSessionSlotWaitForTest({ waitMs: null, retryMs: null });
  }
});

test('another agent\'s automatic compaction keeps its session', async () => {
  const before = launches.length;
  const missionId = await spawnAgent(WORKER, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');
  assert.equal(await sendToAgent(missionId, 'auto-compact'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the compacted turn');
  await settle();
  assert.equal(launches.length, before + 1, 'no relaunch');
});
