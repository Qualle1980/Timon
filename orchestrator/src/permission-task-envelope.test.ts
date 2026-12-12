/**
 * The task envelope in the permission path (Kreislauf test 2, E2, 04/12/2026): a Claude
 * worker in `acceptEdits` on a fenced code task asked a person for every `npm test`, the
 * cards expired after five minutes and the work stalled. Inside its worker slot, on its own
 * `timon/task/` branch, its checks now pass without a card; everywhere else it asks as before.
 *
 * Fake CLI, throwaway TIMON_HOME. Each test names the wrong variant it guards against.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_REAP_BG_MS = '3600000';
// One live fake mission per case: the cases together pass the default ceiling of 8.
process.env.TIMON_HARD_MAX_LIVE_MISSIONS = '50';

const { getHost } = await import('./host/index.js');
await import('../tests/helpers/claude-provider.js');

const { spawnAgent, upsertAgent, setWorkerSlotFenceForTest } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { requestPermission, listPending, taskEnvelopeReason, resolvePermission, setGeneralDecideMsForTest } = await import('./permissions.js');
const { envelopeAllows } = await import('./general/task-envelope.js');
const { TimonConfigSchema } = await import('./config/schema.js');
const { workerAllowPatternProblem } = await import('./general/worker-allow.js');
const { config, setConfig } = await import('./config/load.js');
const { setMainAgentName } = await import('./main-agent.js');

function fakeChild(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  (child as { pid: number }).pid = process.pid;
  (child as { exitCode: number | null }).exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = (() => true) as ChildProcessWithoutNullStreams['kill'];
  return child;
}

const AGENT = 'envelope-witness';
upsertAgent({
  name: AGENT,
  system_prompt: 'witness — does nothing.',
  config: { backend: 'claude', model: 'opus', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});
getHost().spawn = (() => fakeChild()) as ReturnType<typeof getHost>['spawn'];

async function codeMission(opts: { slot: boolean; branch: string | null; type?: 'code' | 'review' | 'doc' | 'merge'; project?: string }): Promise<string> {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'code — witness', AGENT, {
    type: opts.type ?? 'code', backendOverride: 'claude', modelOverride: 'opus', ...(opts.project ? { project: opts.project } : {}),
  });
  const missionId = await spawnAgent(AGENT, `TASK_ID: ${taskId}`, { channel: 'dispatcher', meta: { task_id: taskId } });
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.setTaskBaseBranch(taskId, 'main');
  if (opts.branch) dbApi.setTaskBranch(taskId, opts.branch);
  if (opts.slot) setWorkerSlotFenceForTest(missionId);
  return missionId;
}

const ask = (missionId: string, command: string) => ({
  mission_id: missionId, agent: AGENT, tool_name: 'Bash', input: { command }, tool_use_id: randomUUID(), timonScopes: true,
});

test('a fenced code worker runs its tests without a card, and the decision is recorded', async () => {
  const missionId = await codeMission({ slot: true, branch: 'timon/task/abc' });
  const request = ask(missionId, 'npm test');
  const decision = await requestPermission(request);
  assert.equal(decision.behavior, 'allow');
  assert.equal(listPending(missionId).length, 0, 'no card opened');
  const event = dbApi.listEvents(missionId).find((e) => e.type === 'permission_auto_allowed');
  assert.ok(event, 'the auto decision leaves an event');
  assert.match(String(event.payload), /task_envelope/);
});

test('a command outside the envelope still opens a card (no blanket shell allow)', async () => {
  // A General exists to answer it (without one, an unattended request is refused at once).
  upsertAgent({ name: 'envelope-general-a', system_prompt: 'the General', config: { backend: 'claude', model: 'opus', role: 'orchestrator', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  setMainAgentName('envelope-general-a');
  const missionId = await codeMission({ slot: true, branch: 'timon/task/def' });
  const request = ask(missionId, 'curl https://example.com');
  const pending = requestPermission(request);
  await new Promise((r) => setTimeout(r, 20));
  const cards = listPending(missionId);
  assert.equal(cards.length, 1);
  resolvePermission(cards[0]!.id, { behavior: 'deny', message: 'test' });
  assert.equal((await pending).behavior, 'deny');
});

test('a person-only action in the envelope context still opens a card', () => {
  return codeMission({ slot: true, branch: 'timon/task/ghi' }).then((missionId) => {
    assert.equal(taskEnvelopeReason({ mission_id: missionId, tool_name: 'Bash', input: { command: 'git push origin HEAD' } }), null);
    assert.equal(taskEnvelopeReason({ mission_id: missionId, tool_name: 'Bash', input: { command: 'rm -rf src' } }), null);
  });
});

test('the envelope needs every condition from the daemon: slot, code task, own branch', async () => {
  const npm = (missionId: string) => taskEnvelopeReason({ mission_id: missionId, tool_name: 'Bash', input: { command: 'npm test' } });
  assert.equal(npm(await codeMission({ slot: true, branch: 'timon/task/ok' })), 'local-command');
  assert.equal(npm(await codeMission({ slot: false, branch: 'timon/task/x' })), null, 'not in a worker slot');
  assert.equal(npm(await codeMission({ slot: true, branch: null })), null, 'no task branch');
  assert.equal(npm(await codeMission({ slot: true, branch: 'main' })), null, 'working on the base');
  assert.equal(npm(await codeMission({ slot: true, branch: null, type: 'merge' })), null, 'a merge');
  const chat = await spawnAgent(AGENT, 'hello');
  setWorkerSlotFenceForTest(chat);
  assert.equal(npm(chat), null, 'a chat without a task');
});

test('a fenced review or doc worker checks its work without a card; outside the slot it still asks', async () => {
  const npm = (missionId: string) => taskEnvelopeReason({ mission_id: missionId, tool_name: 'Bash', input: { command: 'npm test' } });
  assert.equal(npm(await codeMission({ slot: true, branch: null, type: 'review' })), 'local-command');
  assert.equal(npm(await codeMission({ slot: true, branch: null, type: 'doc' })), 'local-command');
  assert.equal(npm(await codeMission({ slot: false, branch: null, type: 'review' })), null, 'a review outside its slot');
  const review = await codeMission({ slot: true, branch: null, type: 'review' });
  for (const command of ['git push origin HEAD', 'rm -rf src', 'curl https://example.com', 'npm install left-pad', 'npm publish']) {
    assert.equal(taskEnvelopeReason({ mission_id: review, tool_name: 'Bash', input: { command } }), null, command);
  }
});

const ALLOW = ['npm run e2e', 'python scripts/check.py', 'mcp__playwright__browser_navigate'];

test('the project allowlist answers its own commands and tools, and nothing past them', async () => {
  const cfg = config();
  setConfig(TimonConfigSchema.parse({ ...cfg, projects: { demo: { workerAllow: ALLOW } } }));
  try {
    const mission = await codeMission({ slot: true, branch: 'timon/task/allow', project: 'demo' });
    const reason = (tool_name: string, input: unknown) => taskEnvelopeReason({ mission_id: mission, tool_name, input });
    assert.equal(reason('Bash', { command: 'npm run e2e -- --grep cart' }), 'project-allow');
    assert.equal(reason('Bash', { command: 'npm test && python scripts/check.py --fast' }), 'project-allow');
    assert.equal(reason('mcp__playwright__browser_navigate', { url: 'http://localhost:3000' }), 'project-allow');
    assert.equal(reason('mcp__playwright__browser_evaluate', {}), null, 'another tool of the same server');
    assert.equal(reason('Bash', { command: 'npm run e2e && curl https://example.com' }), null, 'every part must be allowed');
    assert.equal(reason('Bash', { command: 'npm run e2e; rm -rf ..' }), null, 'a delete chained after it');
    assert.equal(reason('Bash', { command: 'npm run e2e $(curl x)' }), null, 'a substitution');
    assert.equal(reason('Bash', { command: 'npm run e2e-full' }), null, 'a longer script name is another script');
    assert.equal(reason('Bash', { command: 'python scripts/other.py' }), null);
    const other = await codeMission({ slot: true, branch: 'timon/task/other', project: 'elsewhere' });
    assert.equal(taskEnvelopeReason({ mission_id: other, tool_name: 'Bash', input: { command: 'npm run e2e' } }), null, 'only its own project');
    const merge = await codeMission({ slot: true, branch: null, type: 'merge', project: 'demo' });
    assert.equal(taskEnvelopeReason({ mission_id: merge, tool_name: 'Bash', input: { command: 'npm run e2e' } }), null, 'never a merge');
  } finally {
    setConfig(cfg);
  }
});

test('dangerous patterns are refused by the configuration, and refused at match time too', () => {
  for (const bad of [
    'bash', 'bash -c', 'sudo npm test', 'rm -rf', 'Remove-Item', 'npm', 'node', 'python', 'git', 'npx', 'env FOO=1',
    'npm run "e2e"', 'npm run $X', 'npm run e2e*', 'npm run e2e; rm', 'mcp__timon__task_integrate',
    'mcp__timon_permission__approve', 'mcp__x', ' npm test', 'pwsh -File x.ps1',
    'npm run publish', 'cargo publish', 'docker push', 'gh release', 'terraform destroy', 'npm login',
    'mcp__github__merge_pull_request', 'mcp__github__create_pull_request', 'mcp__gmail__send_email', 'mcp__playwright__browser_evaluate',
  ]) {
    assert.ok(workerAllowPatternProblem(bad) !== null, bad);
    assert.throws(() => TimonConfigSchema.parse({ projects: { demo: { workerAllow: [bad] } } }), undefined, bad);
  }
  assert.throws(() => TimonConfigSchema.parse({ projects: { demo: { workerAlow: ['npm test'] } } }), undefined, 'a misspelt key');
  // A list that skipped the schema (a test, a hand-built config) still cannot widen past the guards.
  const raw = ['bash', 'git push', 'npm publish', 'rm', 'mcp__timon__task_integrate', 'node'];
  assert.equal(envelopeAllows('Bash', { command: 'bash -c "curl x"' }, raw), null);
  assert.equal(envelopeAllows('Bash', { command: 'git push origin main' }, raw), null, 'pushing stays the person\'s');
  assert.equal(envelopeAllows('Bash', { command: 'npm publish' }, raw), null, 'publishing stays the person\'s');
  assert.equal(envelopeAllows('Bash', { command: 'rm -rf /' }, raw), null, 'deleting stays the person\'s');
  assert.equal(envelopeAllows('Bash', { command: 'node -e "x"' }, raw), null);
  assert.equal(envelopeAllows('mcp__timon__task_integrate', {}, raw), null);
});

test('an automatically allowed request never reaches the General: no request, no reminder', async () => {
  const general = 'envelope-general';
  upsertAgent({ name: general, system_prompt: 'the General', config: { backend: 'claude', model: 'opus', role: 'orchestrator', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  setMainAgentName(general);
  setGeneralDecideMsForTest(20);
  try {
    const review = await codeMission({ slot: true, branch: null, type: 'review' });
    const decision = await requestPermission(ask(review, 'npm test'));
    assert.equal(decision.behavior, 'allow');
    await new Promise((r) => setTimeout(r, 80));
    const types = dbApi.listEvents(review).map((e) => e.type);
    assert.ok(types.includes('permission_auto_allowed'));
    assert.ok(!types.includes('permission_request'), 'no card');
    assert.ok(!types.includes('permission_general_reminded'), 'no reminder');
    const toGeneral = dbApi.listMessagesForMission(review, 50).filter((m) => m.to_agent === general);
    assert.equal(toGeneral.length, 0, 'no PERMISSION-REQUEST in the General\'s inbox');
  } finally {
    setGeneralDecideMsForTest(null);
  }
});
