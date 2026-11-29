/**
 * L1 adaptive admission against the real spawn path: `spawnAgent` for a
 * workflow node never waits. Held back, it throws a typed deferral at once,
 * with a `launch_deferrals` row, and launches nothing; a start counts once
 * (the reservation goes when the mission is live); the workflow pilot takes no
 * adaptive slot; a refusal never ends a live mission. No provider CLI runs:
 * `host.spawn` is a fake child, and no test awaits a timer of the code under test.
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
const { upsertAgent, spawnAgent, killAgent, liveMissionCount, liveWorkerCount, canSpawnMission } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { registerAdmissionSource, AdmissionDeferredError, pendingStartCount, reserveStart } = await import('./admission.js');
const { launchDeferralOf } = await import('./launch-deferrals.js');
const { createRun } = await import('./workflows/engine.js');

let spawned = 0;
let lastChild: ChildProcessWithoutNullStreams | null = null;
const host = getHost();
host.spawn = ((_cmd: string, _args: string[]) => {
  spawned += 1;
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  lastChild = child;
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
after(() => { for (const row of dbApi.listRunningMissions()) killAgent(row.id, { source: 'test' }); });

const definition = { schemaVersion: 1 as const, nodes: [
  { id: 'start', type: 'trigger.manual', config: {} }, { id: 'result', type: 'output', config: { template: 'x' } },
], edges: [{ id: 'a', from: 'start', fromPort: 'out', to: 'result', toPort: 'in' }], variables: [], settings: {} };

/** A run whose `start` node is claimed (running, no mission yet): the state in which the engine asks for its mission. */
function claimedRun(): string {
  const id = randomUUID(); const now = Date.now();
  dbApi.insertWorkflow({ id, slug: `wf-${id.slice(0, 8)}`, name: 'Witness', description: null, project: null, owner_user_id: null, draft: JSON.stringify(definition), published_version: null, enabled: 1, created_at: now, updated_at: now, agent_name: null });
  dbApi.insertWorkflowVersion({ workflow_id: id, version: 1, definition: JSON.stringify(definition), published_at: now, published_by: null });
  const run = createRun(id, { trigger: { kind: 'manual' }, input: {} });
  dbApi.updateWorkflowRunNode(run.id, 'start', { status: 'running', started_at: now });
  return run.id;
}

const hold = () => registerAdmissionSource('test-hold', () => ({ ok: false, code: 'low_memory', reason: 'Low memory: 900 MB of RAM free.', nextStep: 'Running work continues; new starts wait.' }));
const GiB = 1024 * 1024 * 1024;
/** (2200 - 1500) / 700 = one adaptive slot. */
const oneSlot = () => canSpawnMission({ platform: 'win32', loadavg: () => [0, 0, 0], fence: { state: 'ready', binary: '/f', abi: 6, seccomp: true }, freemem: () => 2200 * 1024 * 1024, totalmem: () => 15 * GiB, cpuPct: () => 5, commitPct: () => 40 });
const endAll = async (): Promise<void> => {
  for (const row of dbApi.listRunningMissions()) killAgent(row.id, { source: 'test' });
  await waitUntil(() => liveMissionCount() === 0, 'missions ended');
};

test('a held-back workflow node spawn is deferred at once with a row and launches nothing; admitted, it starts (wrong: a wait inside spawnAgent, or no admission at all, D7)', async () => {
  const runId = claimedRun();
  const release = hold();
  const before = spawned;
  const missionsBefore = dbApi.listRunningMissions().length;
  const base = pendingStartCount();
  let caught: unknown;
  try {
    // The refusal needs no timer: nothing here keeps a poll alive (M7).
    await spawnAgent(AGENT, 'do nothing', { channel: 'workflow' }, { workflow: { runId, nodeId: 'start' } });
  } catch (err) { caught = err; } finally { release(); }
  assert.ok(caught instanceof AdmissionDeferredError, `a typed deferral, got ${String(caught)}`);
  assert.equal((caught as InstanceType<typeof AdmissionDeferredError>).refusal.code, 'low_memory');
  assert.equal(launchDeferralOf('mission', `${runId}:start`)?.code, 'low_memory', 'the deferral has its row');
  assert.equal(spawned, before, 'nothing launched');
  assert.equal(dbApi.listRunningMissions().length, missionsBefore, 'no mission row created');
  assert.equal(pendingStartCount(), base, 'no slot kept by a deferred start');

  const missionId = await spawnAgent(AGENT, 'do nothing', { channel: 'workflow' }, { workflow: { runId, nodeId: 'start' } });
  assert.ok(spawned > before, 'launched once admitted');
  assert.equal(launchDeferralOf('mission', `${runId}:start`), null, 'admitted: the row goes');
  assert.equal(pendingStartCount(), base);
  assert.equal(dbApi.getMission(missionId)?.status, 'running');
  await endAll();
});

test('a start counts exactly once: its reservation goes when the mission is live, not in the finally of the caller (wrong: live AND reserved, M5)', async () => {
  const base = pendingStartCount();
  const releaseSlot = reserveStart();
  assert.equal(pendingStartCount(), base + 1);
  const missionId = await spawnAgent(AGENT, 'keep running', { channel: 'test' }, { admissionSlot: releaseSlot });
  assert.equal(liveMissionCount(), 1);
  assert.equal(pendingStartCount(), base, 'the live mission no longer holds its reservation');
  releaseSlot();
  assert.equal(pendingStartCount(), base, 'the release of the caller is a no-op then');
  killAgent(missionId, { source: 'test' });
  await endAll();
});

test('the workflow pilot takes no adaptive slot but stays under the global cap (wrong: with one slot the pilot blocks its own nodes, H4)', async () => {
  const runId = claimedRun();
  const pilot = await spawnAgent(AGENT, 'pilot the run', { channel: 'workflow', meta: { coordinator: true } }, { workflow: { runId, nodeId: null } });
  assert.equal(liveMissionCount(), 1);
  assert.equal(liveWorkerCount(), 0, 'the pilot is not a worker');
  assert.equal(oneSlot().ok, true, 'the one slot is free for the node of the pilot');
  const { setSetting } = await import('./settings.js');
  const capKeys = ['TIMON_MAX_LIVE_MISSIONS', 'TIMON_DAY_MAX_LIVE_MISSIONS'];
  for (const key of capKeys) assert.deepEqual(setSetting(key, '1'), { ok: true });
  try {
    const capped = oneSlot();
    assert.match(capped.reason ?? '', /^global cap reached \(1\/1 live missions\)/, 'the pilot still counts for the global cap');
    assert.equal(capped.code, 'slot_busy');
    assert.equal(capped.refusal?.code, 'slot_busy', 'a cap refusal carries what a deferral row records (M6)');
    assert.match(capped.refusal!.reason, /1 of 1/);
  } finally {
    for (const key of capKeys) setSetting(key, null);
  }
  const node = await spawnAgent(AGENT, 'do the node', { channel: 'workflow' }, { workflow: { runId, nodeId: 'start' } });
  assert.equal(liveWorkerCount(), 1);
  assert.equal(oneSlot().code, 'slot_busy', 'the node does take the slot');
  assert.equal(dbApi.getMission(pilot)?.status, 'running');
  assert.equal(dbApi.getMission(node)?.status, 'running');
  await endAll();
});

test('a live session whose turn ended frees its adaptive slot, workflow node and chat alike (wrong: the idle persistent process holds the only slot for an hour, r8/r9 M1)', async () => {
  const runId = claimedRun();
  const node = await spawnAgent(AGENT, 'do the node', { channel: 'workflow' }, { workflow: { runId, nodeId: 'start' } });
  const nodeChild = lastChild!;
  assert.equal(liveWorkerCount(), 1, 'in its turn the node takes the slot');
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: `s-${node}` });
  nodeChild.stdout.write(`${result}\n`);
  await waitUntil(() => liveWorkerCount() === 0, 'the idle node frees the slot');
  assert.equal(dbApi.getMission(node)?.status, 'running', 'its process stays alive');
  assert.equal(oneSlot().ok, true, 'the next node of the run may start');
  const chat = await spawnAgent(AGENT, 'chat', { channel: 'test' });
  assert.equal(liveWorkerCount(), 1, 'a chat in its turn takes the slot');
  lastChild!.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: `s-${chat}` })}\n`);
  await waitUntil(() => liveWorkerCount() === 0, 'the idle chat frees the slot');
  assert.equal(dbApi.getMission(chat)?.status, 'running', 'the chat session stays open');
  assert.equal(oneSlot().ok, true, 'new work may start next to an idle chat');
  await endAll();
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
