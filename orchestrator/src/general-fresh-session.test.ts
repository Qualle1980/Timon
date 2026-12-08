/**
 * The General's CLI compacted on its own (the safety net past the handoff threshold): the General
 * stays in the SAME conversation and session (owner decision 2026-12-08, live test 7), and its
 * thread says so with `context_compacted`. A person's `/compact` is recorded the same way; any
 * other agent's conversation keeps its session without a record.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, sendToAgent, killAgent, isRunning } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');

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
      out({ type: 'system', payload: { subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: 400000, post_tokens: 9500 } } });
      turn('Handoff written.\\nHANDOFF: /handoffs/2026-12-05-1730.md');
    } else turn('ok');
  }
});
`;

const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: true, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'mcp-bridge', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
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
  // A conversation a move opened and a failed assertion never named: no process outlives the file.
  for (const m of dbApi.listRunningMissions()) killAgent(m.id, { source: 'test' });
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

const compactions = (missionId: string): Record<string, unknown>[] => dbApi.listEvents(missionId)
  .filter((e) => e.type === 'context_compacted')
  .map((e) => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload) as Record<string, unknown>);
const moved = (missionId: string): boolean => dbApi.listEvents(missionId).some((e) => e.type === 'context_conversation_moved');

test('an automatic compaction of the General keeps its conversation and session, and says so in the thread', async () => {
  const before = launches.length;
  const missionId = await spawnAgent(GENERAL, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');

  assert.equal(await sendToAgent(missionId, 'auto-compact'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the compacted turn');
  await until(() => compactions(missionId).length === 1, 'the compaction is recorded');
  assert.deepEqual(compactions(missionId)[0], { reason: 'auto_compact', before_tokens: 400_000, after_tokens: 9_500, handoff: null });
  await settle();
  assert.equal(launches.length, before + 1, 'no relaunch');
  assert.equal(moved(missionId), false, 'no new conversation');
  assert.equal(dbApi.getMission(missionId)?.status, 'running');
  assert.ok(!completed.includes(missionId));
  assert.ok(isRunning(missionId));
  // The next message goes to the same process.
  assert.equal(await sendToAgent(missionId, 'go on'), 'delivered');
  await until(() => resultCount(missionId) === 3, 'the next result');
  assert.equal(launches.length, before + 1);
});

test("a person's /compact keeps the General's session and is recorded as theirs", async () => {
  const before = launches.length;
  const missionId = await spawnAgent(GENERAL, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');
  assert.equal(await sendToAgent(missionId, 'manual-compact'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the compacted turn');
  await settle();
  assert.equal(launches.length, before + 1, 'no relaunch');
  assert.equal(moved(missionId), false, 'no new conversation');
  assert.deepEqual(compactions(missionId), [{ reason: 'person', before_tokens: 400_000, after_tokens: 9_500, handoff: null }]);
});

test("another agent's automatic compaction keeps its session", async () => {
  const before = launches.length;
  const missionId = await spawnAgent(WORKER, 'hello');
  missions.push(missionId);
  await until(() => resultCount(missionId) === 1, 'the first result');
  assert.equal(await sendToAgent(missionId, 'auto-compact'), 'delivered');
  await until(() => resultCount(missionId) === 2, 'the compacted turn');
  await settle();
  assert.equal(launches.length, before + 1, 'no relaunch');
  assert.equal(compactions(missionId).length, 0, "only the General's thread records it");
});
