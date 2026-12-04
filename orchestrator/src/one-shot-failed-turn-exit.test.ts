/**
 * A one-shot CLI (grok, codex…) whose turn ends on a failure and whose process
 * then exits, on a mission nobody watches: nothing will ever resume that
 * mission. It ends at once, `failed`, instead of staying `running` until the
 * reaper's idle sweep closes it ten minutes later (live run 04/12/2026: grok in
 * plan mode, `stop_reason: cancelled`, the task replayed only after the reap).
 * A chat keeps its mission open (the person may retry), and a clean turn keeps
 * today's path (closure question, then the idle reap).
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, killAgent, isRunning } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');

/** What the next launch answers: the result line, then the process exits 0. */
let nextResult: Record<string, unknown> = {};
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'none', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    const output = [
      { type: 'system', payload: { subtype: 'init', session_id: `failed-turn-${Date.now()}` } },
      { type: 'result', payload: nextResult },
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
const removeDialect = registerDialect('one-shot-failed-turn-test', 'one-shot-failed-turn', dialect);
const removeProfile = registerProfile('one-shot-failed-turn-test', {
  id: 'one-shot-failed-turn', dialect: 'one-shot-failed-turn', label: 'One shot', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const AGENT = 'one-shot-failed-turn-temoin';
upsertAgent({
  name: AGENT,
  system_prompt: 'You are a witness.',
  config: { backend: 'one-shot-failed-turn', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const missions: string[] = [];
after(() => {
  for (const id of missions) killAgent(id, { source: 'test' });
  removeProfile();
  removeDialect();
});

const CANCELLED = {
  type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: 'cancelled', num_turns: 2,
};
const SUCCESS = { type: 'result', subtype: 'success', is_error: false, result: 'done' };

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function launched(result: Record<string, unknown>, channel: string): Promise<string> {
  nextResult = result;
  const missionId = await spawnAgent(AGENT, 'work', { channel });
  missions.push(missionId);
  await until(() => dbApi.listEvents(missionId).some((e) => e.type === 'result'), 'the result');
  await until(() => !isRunning(missionId), 'the process to leave');
  // Room for anything the exit handler would still finish.
  await new Promise((r) => setTimeout(r, 50));
  return missionId;
}

test('an unattended one-shot mission whose turn failed ends when its process exits (wrong: it stays running until the 10 min idle reap)', async () => {
  const missionId = await launched(CANCELLED, 'routine');
  const row = dbApi.getMission(missionId)!;
  assert.equal(row.status, 'failed');
  assert.equal(row.interrupted_reason, 'crash');
  assert.notEqual(row.ended_at, null);
});

test('a chat whose one-shot turn failed stays open: the person may retry (wrong: a failure ends their conversation)', async () => {
  const missionId = await launched(CANCELLED, 'chat');
  assert.equal(dbApi.getMission(missionId)!.status, 'running');
});

test('an unattended one-shot mission whose turn succeeded keeps today\'s path (wrong: the closure question and the idle reap are skipped)', async () => {
  const missionId = await launched(SUCCESS, 'routine');
  assert.equal(dbApi.getMission(missionId)!.status, 'running');
});
