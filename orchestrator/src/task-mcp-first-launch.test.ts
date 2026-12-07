/**
 * The dispatcher links a task to its mission only after the first launch
 * (`attachClaimedMission` follows `spawnAgent`): at that launch the task is named by the
 * mission's source alone. The account connectors a task agent must not inherit (Gmail,
 * Drive…) were cut only from the second launch on: live 30/11/2026, the first `init` of
 * task missions listed three `claude.ai` connectors, the resumed one of the same session none.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, killAgent, isRunning } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { MCP_DIR, listMcp } = await import('./mcp.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');
const { taskOfMission } = await import('./mission-task.js');

const GMAIL = 'ext-claude.ai-gmail';
mkdirSync(MCP_DIR, { recursive: true });
writeFileSync(join(MCP_DIR, `${GMAIL}.json`), JSON.stringify({
  id: GMAIL, name: 'claude.ai Gmail', description: 'account connector',
  transport: { type: 'external', claude_key: 'claude.ai Gmail' }, source: 'claude_ai',
}));

const launches: (readonly string[] | undefined)[] = [];
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'sandbox', rateLimitReporting: 'none', hostedConnectors: true,
  async buildSpawn(opts) {
    launches.push(opts.cfg.excluded_mcp_servers);
    const output = [{ type: 'result', payload: { subtype: 'success', is_error: false, result: 'done' } }];
    return {
      cmd: WITNESS_CLI,
      args: ['-e', `setTimeout(() => { for (const event of ${JSON.stringify(output)}) console.log(JSON.stringify(event)); }, 30);`],
      cwd: opts.cfg.cwd, initialStdin: null,
    };
  },
  writeUserInput() {},
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId() { return null; },
};
const removeDialect = registerDialect('task-mcp-first-launch-test', 'task-mcp-first-launch', dialect);
const removeProfile = registerProfile('task-mcp-first-launch-test', {
  id: 'task-mcp-first-launch', dialect: 'task-mcp-first-launch', label: 'Witness', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const WORKER = 'task-mcp-first-worker';
upsertAgent({
  name: WORKER,
  system_prompt: 'You are a witness.',
  config: { backend: 'task-mcp-first-launch', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
});

const missions: string[] = [];
after(() => {
  for (const id of missions) killAgent(id, { source: 'test' });
  removeProfile();
  removeDialect();
});

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A task claimed as the dispatcher claims it before `spawnAgent`. */
function claimedTask(): { taskId: string; claim: string } {
  const taskId = randomUUID();
  const claim = randomUUID();
  dbApi.createTask(taskId, 'cart logic', WORKER, { type: 'code' });
  assert.ok(dbApi.claimTaskForSpawn(taskId, claim));
  return { taskId, claim };
}

async function launch(source: { channel: string; meta?: unknown }): Promise<readonly string[] | undefined> {
  const before = launches.length;
  const missionId = await spawnAgent(WORKER, 'work', source);
  missions.push(missionId);
  await until(() => launches.length > before, 'the launch');
  await until(() => !isRunning(missionId), 'the process to leave');
  return launches[before];
}

test('the seeded account connector is discovered', () => {
  assert.ok(listMcp().some((m) => m.id === GMAIL));
});

test('the first launch of a dispatched task cuts the account connectors (wrong: Gmail until the task is linked)', async () => {
  const { taskId, claim } = claimedTask();
  const excluded = await launch({ channel: 'dispatcher', meta: { task_id: taskId, claim } });
  assert.ok(excluded?.includes(GMAIL), `excluded: ${JSON.stringify(excluded)}`);
});

test('a chat mission keeps its connectors as configured (wrong: every mission confined)', async () => {
  const excluded = await launch({ channel: 'chat' });
  assert.ok(!excluded?.includes(GMAIL), `excluded: ${JSON.stringify(excluded)}`);
});

test('taskOfMission trusts the source only with the claim the dispatcher holds', () => {
  const { taskId, claim } = claimedTask();
  const row = (meta: unknown, channel = 'dispatcher') => ({ task_id: null, source_channel: channel, source_meta: JSON.stringify(meta) });
  assert.equal(taskOfMission(row({ task_id: taskId, claim }))?.id, taskId);
  assert.equal(taskOfMission(row({ task_id: taskId, claim: 'forged' })), null, 'another claim');
  assert.equal(taskOfMission(row({ task_id: taskId })), null, 'no claim');
  assert.equal(taskOfMission(row({ task_id: taskId, claim }, 'chat')), null, 'another channel');
  const missionId = randomUUID();
  dbApi.createMission(missionId, WORKER, 'work');
  dbApi.assignTaskMission(taskId, missionId);
  assert.equal(taskOfMission(row({ task_id: taskId, claim })), null, 'already linked: the row names it');
  assert.equal(taskOfMission({ task_id: taskId, source_channel: null, source_meta: null })?.id, taskId);
});
