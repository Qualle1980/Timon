/**
 * Admission round 3: the workflow engine never waits inside `spawnAgent`. A
 * start the admission holds back leaves its node `pending` (the pilot: its
 * run `running`), with a `launch_deferrals` row, and a later tick retries it.
 * A cancelled run never retries, a deferral never fails a run, and a launch
 * whose attempt was superseded meanwhile is not attached to its replacement.
 *
 * Witness dialect (a node one-liner), throwaway TIMON_HOME; no provider runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Dialect, NormalizedEvent } from '../backends/types.js';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-workflow-admission-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { witnessCli } = await import('../../tests/helpers/witness-cli.js');
const WITNESS_CLI = witnessCli(`${process.env.TIMON_HOME}-bin`);
const { dbApi } = await import('../db.js');
const { bus } = await import('../bus.js');
const { killAgent, upsertAgent } = await import('../agent.js');
const { registerDialect, registerProfile } = await import('../backends/registry.js');
const { registerAdmissionSource, pendingStartCount } = await import('../admission.js');
const { launchDeferralOf } = await import('../launch-deferrals.js');
const { startWorkflowRun, completeWorkflowTurn, advance, cancelRun, reconcile, earlyBufferedMissions } = await import('./engine.js');
const { createServer } = await import('node:http');
const { workflowBusEvent } = await import('../plugins-bundled/workflows/index.js');
const { db } = await import('../db.js');

/** Runs once inside the launch preparation of the next `supersede` node. */
let duringPreparation: ((missionId: string) => void) | null = null;
/** Launch preparations of `gate` nodes, each held until released. */
const gates: Array<{ missionId: string; release: () => void }> = [];
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'none', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    if (opts.cfg.model === 'supersede' && duringPreparation) { const hook = duringPreparation; duringPreparation = null; hook(opts.missionId); }
    if (opts.cfg.model === 'gate') await new Promise<void>((release) => { gates.push({ missionId: opts.missionId, release }); });
    // `slow`: a mission that stays alive and never answers on its own.
    if (opts.cfg.model === 'slow') return { cmd: WITNESS_CLI, args: ['-e', `console.log(JSON.stringify(${JSON.stringify({ type: 'system', payload: { subtype: 'init', session_id: `witness-${opts.missionId}` } })})); setTimeout(() => {}, 60000);`], cwd: opts.cfg.cwd, initialStdin: null };
    const output = [
      { type: 'system', payload: { subtype: 'init', session_id: `witness-${opts.missionId}` } },
      { type: 'result', payload: { subtype: 'success', is_error: false, result: opts.message.includes('is starting.') ? 'Acknowledged.' : 'Documentation complete.' } },
    ];
    return { cmd: WITNESS_CLI, args: ['-e', `setTimeout(() => { for (const event of ${JSON.stringify(output)}) console.log(JSON.stringify(event)); }, 30);`], cwd: opts.cfg.cwd, initialStdin: null };
  },
  writeUserInput() {},
  parseLine(line) { return [JSON.parse(line) as NormalizedEvent]; },
  extractSessionId(event) { const payload = event.payload as { session_id?: string }; return payload.session_id ?? null; },
};
registerDialect('workflow-test', 'workflow-witness', dialect);
registerProfile('workflow-test', { id: 'workflow-witness', dialect: 'workflow-witness', label: 'Witness', vendor: 'Test', custom: true, defaultModel: 'witness', models: [{ slug: 'witness', label: 'Witness' }] });

async function until(check: () => boolean, what = 'workflow witness') {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`${what} timed out`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The engine must come back at once from a held-back start: a pass that waits in admission fails here. */
async function returnsSoon(pass: Promise<void>, what: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${what}: the engine still waits inside spawnAgent`)), 3000); });
  try { await Promise.race([pass, late]); } finally { clearTimeout(timer); }
}

const agentNode = (id: string, model: string, extra: Record<string, unknown> = {}) =>
  ({ id, type: 'agent', config: { identity: { instructions: 'Write documentation.', backend: 'workflow-witness', model }, input: 'Document the result.', ...extra } });

function seed(model = 'witness-child', docsConfig: Record<string, unknown> = {}, custom?: Record<string, unknown>) {
  const id = randomUUID();
  const definition = custom ?? { schemaVersion: 1, nodes: [
    { id: 'start', type: 'trigger.manual', config: {} },
    agentNode('docs', model, docsConfig),
    { id: 'output', type: 'output', config: { template: '{{nodes.docs.output.text}}' } },
  ], edges: [{ id: 'a', from: 'start', fromPort: 'out', to: 'docs' }, { id: 'b', from: 'docs', fromPort: 'done', to: 'output' }], variables: [], settings: {} };
  const agent = `pilot-${id.slice(0, 8)}`;
  upsertAgent({ name: agent, system_prompt: 'You pilot workflows.', config: { backend: 'workflow-witness' as never, model: 'witness', cwd: process.env.TIMON_HOME! } });
  const row = { id, slug: `witness-${id}`, name: 'Documentation workflow', description: null, project: null, owner_user_id: null, draft: JSON.stringify(definition), published_version: null, enabled: 1, created_at: Date.now(), updated_at: Date.now(), agent_name: agent };
  dbApi.insertWorkflow(row);
  return { row, agent };
}

const REFUSAL = { ok: false as const, code: 'low_memory' as const, reason: 'Low memory: 900 MB of RAM free.', nextStep: 'Running work continues; new starts wait.' };
/** Admits the first `free` starts, then holds every start back until released. */
function holdAfter(free: number): { release: () => void; refused: () => number } {
  let left = free; let refused = 0; let open = false;
  const remove = registerAdmissionSource('test-hold', () => {
    if (open) return { ok: true };
    if (left > 0) { left -= 1; return { ok: true }; }
    refused += 1;
    return REFUSAL;
  });
  return { release: () => { open = true; remove(); }, refused: () => refused };
}

const completeOnResult = (event: { kind: string; type?: string; missionId: string; payload?: unknown }): void => {
  if (event.kind === 'event' && event.type === 'result') completeWorkflowTurn(event.missionId, event.payload);
};
const docsRows = (runId: string) => dbApi.listWorkflowRunNodes(runId).filter((row) => row.node_id === 'docs');
const endMissions = (runId: string): void => { for (const mission of dbApi.listMissionsByTrace(runId)) killAgent(mission.id, { source: 'test' }); };

test('a pilot held back by admission leaves its run running with a row, and a cancelled run stays cancelled and never launches (wrong: wait inside spawnAgent, then failed, H3)', async () => {
  const { row } = seed();
  const hold = holdAfter(0);
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await returnsSoon(advance(run.id), 'pilot deferral');
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'running', 'a deferral is not a failure');
    assert.equal(dbApi.getWorkflowRun(run.id)?.error, null);
    assert.ok(dbApi.listWorkflowRunNodes(run.id).every((node) => node.status === 'pending'), 'no node skipped');
    assert.equal(launchDeferralOf('mission', run.id)?.code, 'low_memory', 'the held-back pilot has its row');
    assert.equal(dbApi.listMissionsByTrace(run.id).length, 0, 'nothing launched');
    assert.equal(cancelRun(run.id), true);
    hold.release();
    await reconcile();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'cancelled', 'never overwritten with failed');
    assert.ok(dbApi.listWorkflowRunNodes(run.id).every((node) => node.status === 'cancelled'));
    assert.equal(dbApi.listMissionsByTrace(run.id).length, 0, 'a cancelled run never retries');
    assert.equal(launchDeferralOf('mission', run.id), null, 'the row goes with the run');
  } finally { hold.release(); endMissions(runId); }
});

test('a pilot held back starts on a later tick and the run completes (wrong: the run fails on the refusal)', async () => {
  const { row } = seed();
  const hold = holdAfter(0);
  bus.on('event', completeOnResult);
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await returnsSoon(advance(run.id), 'pilot deferral');
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'running');
    hold.release();
    await reconcile();
    await until(() => dbApi.getWorkflowRun(run.id)?.status === 'completed', 'run after the pilot was admitted');
    assert.equal(launchDeferralOf('mission', run.id), null);
    assert.equal(JSON.parse(dbApi.getWorkflowRun(run.id)!.context).output, 'Documentation complete.');
  } finally { bus.off('event', completeOnResult); hold.release(); endMissions(runId); }
});

test('a node held back stays pending with a row, is not retried in a tight loop, and starts on a later tick (wrong: running without a mission for 15 minutes, H2)', async () => {
  const { row } = seed();
  const hold = holdAfter(1); // the pilot starts, its node is held back
  bus.on('event', completeOnResult);
  let runId = '';
  try {
    const base = pendingStartCount();
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => launchDeferralOf('mission', `${run.id}:docs`) !== null, 'docs deferral row');
    await until(() => docsRows(run.id)[0]?.status === 'pending', 'docs back to pending');
    const docs = docsRows(run.id);
    assert.equal(docs.length, 1, 'a deferral is no retry attempt');
    assert.deepEqual([docs[0]!.status, docs[0]!.mission_id, docs[0]!.started_at], ['pending', null, null], 'no timeout clock runs while it waits');
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'running');
    assert.equal(dbApi.listMissionsByTrace(run.id).length, 1, 'only the pilot runs');
    assert.equal(pendingStartCount(), base, 'a deferred node holds no slot');
    const refusedSoFar = hold.refused();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(hold.refused(), refusedSoFar, 'the engine waits for the next tick instead of spinning');
    hold.release();
    await reconcile();
    await until(() => dbApi.getWorkflowRun(run.id)?.status === 'completed', 'run after the node was admitted');
    const done = docsRows(run.id);
    assert.equal(done.length, 1);
    assert.equal(done[0]!.status, 'ok');
    assert.ok(done[0]!.mission_id);
    assert.equal(launchDeferralOf('mission', `${run.id}:docs`), null);
  } finally { bus.off('event', completeOnResult); hold.release(); endMissions(runId); }
});

test('a run cancelled while its node is held back launches nothing afterwards (wrong: the waiting start launches after the cancel)', async () => {
  const { row } = seed();
  const hold = holdAfter(1);
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => docsRows(run.id)[0]?.status === 'pending' && launchDeferralOf('mission', `${run.id}:docs`) !== null, 'docs held back');
    assert.equal(cancelRun(run.id), true);
    hold.release();
    await reconcile();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'cancelled');
    assert.equal(docsRows(run.id)[0]!.mission_id, null);
    assert.equal(dbApi.listMissionsByTrace(run.id).length, 1, 'only the pilot ever existed');
    assert.equal(launchDeferralOf('mission', `${run.id}:docs`), null);
  } finally { hold.release(); endMissions(runId); }
});

test('a launch whose attempt was superseded during preparation is stopped and never attached to the replacement (wrong: old mission written to MAX(attempt), H2)', async () => {
  const { row } = seed('supersede');
  // The production subscription: the stop of the superseded mission reaches the engine too.
  bus.on('event', workflowBusEvent);
  let runId = '';
  let first = '';
  duringPreparation = (missionId) => {
    // What the reconciler does when the node's deadline passes while its launch prepares: attempt 1 ends, attempt 2 is queued.
    first = missionId;
    const current = docsRows(runId).at(-1)!;
    dbApi.updateWorkflowRunNode(runId, 'docs', { status: 'error', error: 'node timeout', ended_at: Date.now() });
    dbApi.insertWorkflowRunNode({ ...current, attempt: current.attempt + 1, status: 'pending', mission_id: null, input: null, output: null, error: null, taken_port: null, started_at: null, ended_at: null, tokens_in: null, tokens_out: null });
  };
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => dbApi.getWorkflowRun(run.id)?.status === 'completed', 'run with a superseded attempt');
    assert.ok(first, 'the first launch reached its preparation');
    const [one, two] = docsRows(run.id);
    assert.equal(one!.mission_id, null);
    assert.equal(one!.status, 'error');
    assert.ok(two!.mission_id && two!.mission_id !== first, 'the replacement runs its own mission');
    assert.equal(two!.status, 'ok');
    await until(() => dbApi.getMission(first)?.status !== 'running', 'superseded mission stopped');
    assert.equal(dbApi.getMission(first)?.status, 'terminated');
  } finally { duringPreparation = null; bus.off('event', workflowBusEvent); endMissions(runId); }
});

test('the end of a superseded mission never fails or uses a retry of the newer attempt, through the production subscription (wrong: failWorkflowMission ends the latest attempt, r4 M1)', async () => {
  const { row } = seed('slow', { retries: 1, timeoutMs: 60_000 });
  bus.on('event', workflowBusEvent);
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => !!docsRows(run.id)[0]?.mission_id, 'attempt 1 mission');
    const first = docsRows(run.id)[0]!.mission_id!;
    // Its deadline passed: the reconciler ends attempt 1 and queues attempt 2.
    dbApi.updateWorkflowRunNode(run.id, 'docs', { started_at: Date.now() - 120_000 });
    await reconcile();
    await until(() => !!docsRows(run.id)[1]?.mission_id, 'attempt 2 mission');
    const second = docsRows(run.id)[1]!.mission_id!;
    assert.notEqual(second, first);
    killAgent(first, { source: 'test: superseded mission ends' });
    await until(() => dbApi.getMission(first)?.status !== 'running', 'first mission ended');
    await new Promise((resolve) => setTimeout(resolve, 100));
    // A late answer of the superseded mission is not the newer attempt's either.
    workflowBusEvent({ kind: 'event', type: 'result', missionId: first, payload: { subtype: 'success', is_error: false, result: 'Late.' } } as never);
    workflowBusEvent({ kind: 'event', type: 'turn_interrupted', missionId: first, payload: {} } as never);
    const rows = docsRows(run.id);
    assert.equal(rows.length, 2, 'no retry consumed by the old mission');
    assert.deepEqual([rows[1]!.status, rows[1]!.error, rows[1]!.mission_id], ['running', null, second], 'attempt 2 is untouched');
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'running');
    // The owner still ends its own attempt.
    workflowBusEvent({ kind: 'event', type: 'result', missionId: second, payload: { subtype: 'success', is_error: false, result: 'Second done.' } } as never);
    await until(() => dbApi.getWorkflowRun(run.id)?.status === 'completed', 'run completed by attempt 2');
    assert.equal(docsRows(run.id)[1]!.status, 'ok');
    assert.equal(JSON.parse(dbApi.getWorkflowRun(run.id)!.context).output, 'Second done.');
  } finally { bus.off('event', workflowBusEvent); endMissions(runId); }
});

test('an older launch that ends does not clear the reconcile guard of the newer attempt (wrong: guard keyed by run and node, "reconciled after restart", r4 M2)', async () => {
  const { row } = seed('gate');
  bus.on('event', workflowBusEvent);
  gates.length = 0;
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => gates.length === 1, 'attempt 1 preparing');
    const current = docsRows(run.id).at(-1)!;
    dbApi.updateWorkflowRunNode(run.id, 'docs', { status: 'error', error: 'node timeout', ended_at: Date.now() });
    dbApi.insertWorkflowRunNode({ ...current, attempt: current.attempt + 1, status: 'pending', mission_id: null, input: null, output: null, error: null, taken_port: null, started_at: null, ended_at: null, tokens_in: null, tokens_out: null });
    void advance(run.id);
    await until(() => gates.length === 2, 'attempt 2 preparing');
    const first = gates[0]!.missionId;
    gates[0]!.release();
    await until(() => dbApi.getMission(first)?.status === 'terminated', 'superseded launch stopped');
    await reconcile();
    const rows = docsRows(run.id);
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[1]!.status, rows[1]!.error], ['running', null], 'attempt 2 is still preparing, not lost');
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'running');
    gates[1]!.release();
    await until(() => dbApi.getWorkflowRun(run.id)?.status === 'completed', 'run completed by attempt 2');
    assert.equal(docsRows(run.id)[1]!.mission_id, gates[1]!.missionId);
  } finally { for (const gate of gates) gate.release(); gates.length = 0; bus.off('event', workflowBusEvent); endMissions(runId); }
});

test('a held-back agent does not use the only parallel slot: an independent approval opens (wrong: the agent is picked and deferred on every tick, r4 M3)', async () => {
  const { row } = seed('witness-child', {}, { schemaVersion: 1, nodes: [
    { id: 'start', type: 'trigger.manual', config: {} },
    agentNode('docs', 'witness-child'),
    { id: 'review', type: 'human', config: { question: 'Ship it?', options: ['approved', 'rejected'] } },
  ], edges: [{ id: 'a', from: 'start', fromPort: 'out', to: 'docs' }, { id: 'b', from: 'start', fromPort: 'out', to: 'review' }], variables: [], settings: { maxParallel: 1 } });
  const hold = holdAfter(1); // the pilot starts, the agent node is held back
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => launchDeferralOf('mission', `${run.id}:docs`) !== null, 'docs deferral row');
    const node = (id: string) => dbApi.listWorkflowRunNodes(run.id).filter((item) => item.node_id === id).at(-1)!;
    await until(() => node('review').status === 'waiting', 'approval card opened while the agent is held back');
    assert.deepEqual([node('docs').status, node('docs').mission_id], ['pending', null]);
    assert.equal(docsRows(run.id).length, 1);
    const refusedSoFar = hold.refused();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(hold.refused(), refusedSoFar, 'still no tight loop');
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'running');
  } finally { hold.release(); if (runId) cancelRun(runId); endMissions(runId); }
});

test('a run that fails on its cost limit takes its deferral rows with it (wrong: the held-back sibling keeps reporting waiting work, r4 N4)', async () => {
  const { row } = seed('slow', {}, { schemaVersion: 1, nodes: [
    { id: 'start', type: 'trigger.manual', config: {} },
    agentNode('one', 'slow'), agentNode('two', 'slow'),
  ], edges: [{ id: 'a', from: 'start', fromPort: 'out', to: 'one' }, { id: 'b', from: 'start', fromPort: 'out', to: 'two' }], variables: [], settings: { maxCostUsd: 0.5 } });
  const hold = holdAfter(2); // the pilot and one node start, the other node is held back
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    const agents = () => dbApi.listWorkflowRunNodes(run.id).filter((item) => item.node_id !== 'start');
    await until(() => agents().some((item) => item.mission_id) && agents().some((item) => launchDeferralOf('mission', `${run.id}:${item.node_id}`) !== null), 'one node running, one held back');
    const started = agents().find((item) => item.mission_id)!;
    const held = agents().find((item) => !item.mission_id)!;
    db.prepare('UPDATE missions SET total_cost_usd=? WHERE id=?').run(5, started.mission_id);
    workflowBusEvent({ kind: 'event', type: 'result', missionId: started.mission_id!, payload: { subtype: 'success', is_error: false, result: 'Expensive.' } } as never);
    assert.equal(dbApi.getWorkflowRun(run.id)?.status, 'failed');
    assert.equal(dbApi.getWorkflowRun(run.id)?.error, 'max cost exceeded');
    assert.equal(launchDeferralOf('mission', `${run.id}:${held.node_id}`), null, 'the row goes with the run');
    hold.release();
    await reconcile();
    assert.equal(dbApi.listMissionsByTrace(run.id).length, 2, 'nothing launches after the run failed');
  } finally { hold.release(); endMissions(runId); }
});

test('what a mission says while its own launch still returns is kept for its attempt (wrong: ignored as unowned, the node waits for the reconciler)', async () => {
  const { row } = seed('gate');
  gates.length = 0;
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => gates.length === 1, 'attempt 1 preparing');
    workflowBusEvent({ kind: 'mission_complete', missionId: gates[0]!.missionId, status: 'failed', exitCode: 1, reason: 'crash' } as never);
    assert.equal(docsRows(run.id)[0]!.status, 'running', 'not attached yet');
    gates[0]!.release();
    await until(() => docsRows(run.id)[0]!.status === 'error', 'node ended by its own mission');
    assert.equal(docsRows(run.id)[0]!.error, 'mission failed');
    assert.equal(docsRows(run.id)[0]!.mission_id, gates[0]!.missionId);
  } finally { for (const gate of gates) gate.release(); gates.length = 0; endMissions(runId); }
});

test('a sibling that fails in the batch of a held-back agent stops the run before any refill (wrong: the freed slot starts a third node into a failing run, r5 M1)', async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => { hits.push(req.url ?? ''); res.statusCode = req.url === '/boom' ? 500 : 200; res.end(req.url === '/boom' ? 'kaput' : 'ok'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const { row } = seed('witness-child', {}, { schemaVersion: 1, nodes: [
    { id: 'start', type: 'trigger.manual', config: {} },
    agentNode('docs', 'witness-child'),
    { id: 'boom', type: 'http', config: { url: `${base}/boom`, allowPrivateNetwork: true } },
    { id: 'third', type: 'http', config: { url: `${base}/third`, method: 'POST', body: '{}', allowPrivateNetwork: true } },
  ], edges: [
    { id: 'a', from: 'start', fromPort: 'out', to: 'docs' },
    { id: 'b', from: 'start', fromPort: 'out', to: 'boom' },
    { id: 'c', from: 'start', fromPort: 'out', to: 'third' },
  ], variables: [], settings: { maxParallel: 2 } });
  const hold = holdAfter(1); // the pilot starts, the agent node is held back
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => dbApi.getWorkflowRun(run.id)?.status === 'failed', 'run failed on the sibling');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(hits, ['/boom'], 'no further node was started into the failing run');
    const third = dbApi.listWorkflowRunNodes(run.id).filter((item) => item.node_id === 'third').at(-1)!;
    assert.equal(third.status, 'skipped');
  } finally { hold.release(); endMissions(runId); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('a late event of an attached, superseded attempt is never buffered while the retry prepares (wrong: kept in the early map for the daemon lifetime, r5 M2)', async () => {
  const { row } = seed('gate', { retries: 1, timeoutMs: 60_000 });
  gates.length = 0;
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => gates.length === 1, 'attempt 1 preparing');
    gates[0]!.release();
    await until(() => !!docsRows(run.id)[0]?.mission_id, 'attempt 1 attached');
    const first = docsRows(run.id)[0]!.mission_id!;
    // Its deadline passed: the reconciler ends attempt 1 and attempt 2 starts preparing.
    dbApi.updateWorkflowRunNode(run.id, 'docs', { started_at: Date.now() - 120_000 });
    void reconcile();
    await until(() => gates.length === 2, 'attempt 2 preparing');
    const before = earlyBufferedMissions();
    workflowBusEvent({ kind: 'event', type: 'result', missionId: first, payload: { subtype: 'success', is_error: false, result: 'Late.' } } as never);
    workflowBusEvent({ kind: 'mission_complete', missionId: first, status: 'failed', exitCode: 1, reason: 'late' } as never);
    assert.equal(earlyBufferedMissions(), before, 'nothing of the superseded mission is buffered');
    const rows = docsRows(run.id);
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[1]!.status, rows[1]!.error], ['running', null], 'attempt 2 is untouched');
  } finally { for (const gate of gates) gate.release(); gates.length = 0; endMissions(runId); }
});

test('a refill checks edge conditions against what the previous batch wrote (wrong: the cached readiness starts a node whose condition turned false, r6 M1)', async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => { hits.push(req.url ?? ''); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ approved: true })); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const { row } = seed('witness-child', {}, { schemaVersion: 1, nodes: [
    { id: 'start', type: 'trigger.manual', config: {} },
    agentNode('docs', 'witness-child'),
    { id: 'check', type: 'http', config: { url: `${base}/check`, allowPrivateNetwork: true } },
    { id: 'third', type: 'http', config: { url: `${base}/third`, method: 'POST', body: '{}', allowPrivateNetwork: true } },
  ], edges: [
    { id: 'a', from: 'start', fromPort: 'out', to: 'docs' },
    { id: 'b', from: 'start', fromPort: 'out', to: 'check' },
    { id: 'c', from: 'start', fromPort: 'out', to: 'third', condition: 'nodes.check.output.body.approved != true' },
  ], variables: [], settings: { maxParallel: 2 } });
  const hold = holdAfter(1); // the pilot starts, the agent node is held back
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    const node = (id: string) => dbApi.listWorkflowRunNodes(run.id).filter((item) => item.node_id === id).at(-1)!;
    await until(() => node('check').status === 'ok' && launchDeferralOf('mission', `${run.id}:docs`) !== null, 'check done, docs held back');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(hits, ['/check'], 'the guarded node never sent its POST');
    assert.notEqual(node('third').status, 'ok');
  } finally { hold.release(); if (runId) cancelRun(runId); endMissions(runId); await new Promise<void>((resolve) => server.close(() => resolve())); }
});

test('the end of a launch superseded during preparation is never buffered while the retry prepares (wrong: its mission_complete recreates the early entry, r6 M2)', async () => {
  const { row } = seed('gate');
  gates.length = 0;
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => gates.length === 1, 'attempt 1 preparing');
    const current = docsRows(run.id).at(-1)!;
    dbApi.updateWorkflowRunNode(run.id, 'docs', { status: 'error', error: 'node timeout', ended_at: Date.now() });
    dbApi.insertWorkflowRunNode({ ...current, attempt: current.attempt + 1, status: 'pending', mission_id: null, input: null, output: null, error: null, taken_port: null, started_at: null, ended_at: null, tokens_in: null, tokens_out: null });
    void advance(run.id);
    await until(() => gates.length === 2, 'attempt 2 preparing');
    const first = gates[0]!.missionId;
    gates[0]!.release();
    await until(() => dbApi.getMission(first)?.status === 'terminated', 'superseded launch stopped');
    const before = earlyBufferedMissions();
    workflowBusEvent({ kind: 'mission_complete', missionId: first, status: 'terminated', exitCode: null, reason: 'superseded' } as never);
    workflowBusEvent({ kind: 'event', type: 'result', missionId: first, payload: { subtype: 'success', is_error: false, result: 'Late.' } } as never);
    assert.equal(earlyBufferedMissions(), before, 'nothing of the superseded launch is buffered');
    assert.deepEqual([docsRows(run.id)[1]!.status, docsRows(run.id)[1]!.error], ['running', null]);
  } finally { for (const gate of gates) gate.release(); gates.length = 0; endMissions(runId); }
});

test('what a mission said before its launch was stopped is dropped when the launch rejects (wrong: kept in the early map for the daemon lifetime, r7 M1)', async () => {
  const { row } = seed('gate');
  gates.length = 0;
  let runId = '';
  try {
    const before = earlyBufferedMissions();
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    await until(() => gates.length === 1, 'attempt 1 preparing');
    const first = gates[0]!.missionId;
    // The user stops the mission while its provider still prepares: its end is buffered, the launch then rejects.
    db.prepare("UPDATE missions SET status='terminated', interrupted_reason='user_stop', ended_at=? WHERE id=?").run(Date.now(), first);
    workflowBusEvent({ kind: 'mission_complete', missionId: first, status: 'terminated', exitCode: null, reason: 'stopped' } as never);
    assert.equal(earlyBufferedMissions(), before + 1, 'buffered while its own launch returns');
    gates[0]!.release();
    await until(() => docsRows(run.id)[0]!.status !== 'running', 'the stopped launch settled');
    assert.equal(earlyBufferedMissions(), before, 'nothing kept once no launch of the node is under way');
  } finally { for (const gate of gates) gate.release(); gates.length = 0; if (runId) cancelRun(runId); endMissions(runId); }
});

test('a held-back node that becomes unreachable is skipped without its deferral row (wrong: doctor reports a skipped node as waiting for memory, r7 M2)', async () => {
  const server = createServer((_req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ approved: true })); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const { row } = seed('witness-child', {}, { schemaVersion: 1, nodes: [
    { id: 'start', type: 'trigger.manual', config: {} },
    agentNode('docs', 'witness-child'),
    { id: 'check', type: 'http', config: { url: `${base}/check`, allowPrivateNetwork: true } },
    { id: 'review', type: 'human', config: { question: 'Ship it?', options: ['approved', 'rejected'] } },
  ], edges: [
    { id: 'a', from: 'start', fromPort: 'out', to: 'docs', condition: 'nodes.check.output.body.approved != true' },
    { id: 'b', from: 'start', fromPort: 'out', to: 'check' },
    { id: 'c', from: 'start', fromPort: 'out', to: 'review' },
  ], variables: [], settings: { maxParallel: 2 } });
  const hold = holdAfter(1); // the pilot starts, the agent node is held back
  let runId = '';
  try {
    const run = startWorkflowRun(row.id, { trigger: { kind: 'api' }, draft: true });
    runId = run.id;
    const node = (id: string) => dbApi.listWorkflowRunNodes(run.id).filter((item) => item.node_id === id).at(-1)!;
    await until(() => node('check').status === 'ok', 'check done');
    await reconcile();
    await until(() => node('docs').status === 'skipped', 'docs skipped once its condition is false');
    assert.equal(launchDeferralOf('mission', `${run.id}:docs`), null, 'the skipped node leaves no deferral row');
  } finally { hold.release(); if (runId) cancelRun(runId); endMissions(runId); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
