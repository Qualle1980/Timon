/**
 * L1 adaptive admission against the real spawn path: `spawnAgent` for a
 * workflow node waits on admission with a deferral row, gives up before
 * launching when the run is cancelled, keeps its node safe from the
 * reconciler while it waits, and a refusal never ends a live mission.
 * No provider CLI runs: `host.spawn` is a fake child.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { waitUntil } from '../tests/helpers/wait-until.js';

process.env.TIMON_HARD_MAX_LIVE_MISSIONS ??= '50';
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { getHost } = await import('./host/index.js');
const { upsertAgent, spawnAgent, killAgent, liveMissionCount, canSpawnMission } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { registerAdmissionSource, admissionTiming, AdmissionWithdrawnError, isStartInFlight, pendingStartCount } = await import('./admission.js');
const { launchDeferralOf } = await import('./launch-deferrals.js');
const { createRun, reconcile } = await import('./workflows/engine.js');

let spawned = 0;
const host = getHost();
host.spawn = ((_cmd: string, _args: string[]) => {
  spawned += 1;
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.pid = 8100 + spawned; child.exitCode = null; child.signalCode = null;
  child.stdin.resume();
  const exit = (code: number) => { child.exitCode = code; child.emit('exit', code); child.emit('close', code); };
  child.kill = (() => { setImmediate(() => exit(143)); return true; }) as typeof child.kill;
  return child;
}) as typeof host.spawn;
{
  const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
  await mountOfficialProviders();
}

const AGENT = 'adm-spawn-witness';
upsertAgent({ name: AGENT, system_prompt: 'witness, does nothing.', config: { cwd: tmpdir(), backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
admissionTiming.pollMs = 20;
after(() => { for (const row of dbApi.listRunningMissions()) killAgent(row.id, { source: 'test' }); });

const definition = { schemaVersion: 1 as const, nodes: [
  { id: 'start', type: 'trigger.manual', config: {} }, { id: 'result', type: 'output', config: { template: 'x' } },
], edges: [{ id: 'a', from: 'start', fromPort: 'out', to: 'result', toPort: 'in' }], variables: [], settings: {} };

/** A run whose `start` node is running without a mission: what a node waiting in admission looks like. */
function waitingRun(): string {
  const id = randomUUID(); const now = Date.now();
  dbApi.insertWorkflow({ id, slug: `wf-${id.slice(0, 8)}`, name: 'Witness', description: null, project: null, owner_user_id: null, draft: JSON.stringify(definition), published_version: null, enabled: 1, created_at: now, updated_at: now, agent_name: null });
  dbApi.insertWorkflowVersion({ workflow_id: id, version: 1, definition: JSON.stringify(definition), published_at: now, published_by: null });
  const run = createRun(id, { trigger: { kind: 'manual' }, input: {} });
  dbApi.updateWorkflowRunNode(run.id, 'start', { status: 'running', started_at: now });
  return run.id;
}

const hold = () => registerAdmissionSource('test-hold', () => ({ ok: false, code: 'low_memory', reason: 'Low memory: 900 MB of RAM free.', nextStep: 'Running work continues; new starts wait.' }));

test('a workflow node spawn waits in admission with a row, is safe from the reconciler, and launches once admitted (wrong: spawnAgent skips admission, D7)', async () => {
  const runId = waitingRun();
  const release = hold();
  const before = spawned;
  const p = spawnAgent(AGENT, 'do nothing', { channel: 'workflow' }, { workflow: { runId, nodeId: 'start' } });
  await waitUntil(() => launchDeferralOf('mission', `${runId}:start`)?.code === 'low_memory', 'the wait has a deferral row');
  assert.equal(spawned, before, 'nothing launched while held back');
  assert.equal(isStartInFlight(`${runId}:start`), true);
  await reconcile();
  const node = dbApi.listWorkflowRunNodes(runId).find((r) => r.node_id === 'start')!;
  assert.equal(node.status, 'running', 'the reconciler leaves a node waiting in admission alone');
  assert.equal(dbApi.getWorkflowRun(runId)!.status, 'running');
  release();
  const missionId = await p;
  assert.ok(missionId);
  assert.ok(spawned > before, 'launched once admitted');
  assert.equal(launchDeferralOf('mission', `${runId}:start`), null);
  assert.equal(isStartInFlight(`${runId}:start`), false);
  killAgent(missionId, { source: 'test' });
  await waitUntil(() => liveMissionCount() === 0, 'mission ended');
});

test('a workflow run cancelled during the wait launches nothing (wrong: launch after the cancel, then kill)', async () => {
  const runId = waitingRun();
  const release = hold();
  const before = spawned;
  const missionsBefore = dbApi.listRunningMissions().length;
  const base = pendingStartCount();
  const p = spawnAgent(AGENT, 'do nothing', { channel: 'workflow' }, { workflow: { runId, nodeId: 'start' } });
  await waitUntil(() => launchDeferralOf('mission', `${runId}:start`) !== null, 'waiting');
  dbApi.updateWorkflowRun(runId, { status: 'cancelled', ended_at: Date.now() });
  release();
  await assert.rejects(p, (err: unknown) => err instanceof AdmissionWithdrawnError);
  assert.equal(spawned, before);
  assert.equal(dbApi.listRunningMissions().length, missionsBefore);
  assert.equal(pendingStartCount(), base);
  assert.equal(launchDeferralOf('mission', `${runId}:start`), null);
});

test('without a wait in flight the reconciler still ends a stranded node (wrong: every mission-less node skipped)', async () => {
  const runId = waitingRun();
  await reconcile();
  assert.notEqual(dbApi.listWorkflowRunNodes(runId).find((r) => r.node_id === 'start')!.status, 'running');
});

test('a refusal never stops a live mission (wrong: low memory ends running work)', async () => {
  const missionId = await spawnAgent(AGENT, 'keep running', { channel: 'test' });
  assert.equal(liveMissionCount(), 1);
  const adm = canSpawnMission({ platform: 'win32', loadavg: () => [0, 0, 0], fence: { state: 'ready', binary: '/f', abi: 6, seccomp: true }, freemem: () => 100 * 1024 * 1024, totalmem: () => 15 * 1024 * 1024 * 1024 });
  assert.equal(adm.code, 'low_memory');
  assert.equal(liveMissionCount(), 1);
  assert.equal(dbApi.getMission(missionId)?.status, 'running');
  killAgent(missionId, { source: 'test' });
  await waitUntil(() => liveMissionCount() === 0, 'mission ended');
});
