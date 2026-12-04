/**
 * A provider that honours only `plan` and `bypassPermissions` (grok) outside the
 * Windows worker fence: an agent that asked for tools runs in `plan`, fail-closed
 * as before; a TASK there could only fail (no tool, not even the Kanban), so it
 * is refused before anything starts instead of being replayed the same way (live
 * run 04/12/2026). Inside the worker fence the mode is raised
 * (`permission-models.test.ts`), and only a launch that really runs as a worker
 * account keeps it (`runsInWorkerFence`).
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Dialect, NormalizedEvent } from './backends/types.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(tmpdir());

const { spawnAgent, upsertAgent, killAgent, isRunning, PlanOnlyTaskError, runsInWorkerFence } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');

const launchedModes: (string | undefined)[] = [];
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'sandbox', rateLimitReporting: 'none', hostedConnectors: false,
  supportedPermissionModes: ['plan', 'bypassPermissions'],
  async buildSpawn(opts) {
    launchedModes.push(opts.cfg.permission_mode);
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
const removeDialect = registerDialect('plan-only-launch-test', 'plan-only-launch', dialect);
const removeProfile = registerProfile('plan-only-launch-test', {
  id: 'plan-only-launch', dialect: 'plan-only-launch', label: 'Plan or bypass', vendor: 'Test', custom: true,
  defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }],
});
const WORKER = 'plan-only-worker';
const READER = 'plan-only-reader';
for (const [name, mode] of [[WORKER, 'acceptEdits'], [READER, 'plan']] as const) {
  upsertAgent({
    name,
    system_prompt: 'You are a witness.',
    config: { backend: 'plan-only-launch', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: mode },
  });
}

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

function newTask(agent: string): string {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'cart logic', agent, { type: 'code' });
  return taskId;
}

test('outside the worker fence a chat still runs in plan: nothing is raised (wrong: an unfenced grok gets always-approve)', async () => {
  const before = launchedModes.length;
  const missionId = await spawnAgent(WORKER, 'hello', { channel: 'chat' });
  missions.push(missionId);
  await until(() => launchedModes.length > before, 'the launch');
  assert.equal(launchedModes[before], 'plan');
  await until(() => !isRunning(missionId), 'the process to leave');
});

test('outside the worker fence a task that would run in plan is refused before it starts (wrong: a run that cannot touch the Kanban, replayed every 10 min)', async () => {
  const before = launchedModes.length;
  const taskId = newTask(WORKER);
  await assert.rejects(
    spawnAgent(WORKER, 'work', { channel: 'dispatcher', meta: { task_id: taskId } }),
    (err: unknown) => err instanceof PlanOnlyTaskError && /plan, where no tool may run/.test(err.message),
  );
  assert.equal(launchedModes.length, before, 'no CLI was launched');
});

test('an agent that asked for plan keeps its read-only task run (wrong: an explicit plan agent is refused)', async () => {
  const before = launchedModes.length;
  const taskId = newTask(READER);
  const missionId = await spawnAgent(READER, 'review', { channel: 'dispatcher', meta: { task_id: taskId } });
  missions.push(missionId);
  await until(() => launchedModes.length > before, 'the launch');
  assert.equal(launchedModes[before], 'plan');
  await until(() => !isRunning(missionId), 'the process to leave');
});

test('only an applied Windows worker-account fence keeps a raised mode (wrong: an unfenced or other-mechanism launch runs in bypassPermissions)', () => {
  assert.equal(runsInWorkerFence({ state: 'fenced', mechanism: 'windows-account' }), true);
  assert.equal(runsInWorkerFence({ state: 'fenced', mechanism: 'landlock' }), false);
  assert.equal(runsInWorkerFence({ state: 'unfenced' }), false);
  assert.equal(runsInWorkerFence(null), false);
});
