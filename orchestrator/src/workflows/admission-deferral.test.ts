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
const { startWorkflowRun, completeWorkflowTurn, advance, cancelRun, reconcile } = await import('./engine.js');

/** Runs once inside the launch preparation of the next `supersede` node. */
let duringPreparation: ((missionId: string) => void) | null = null;
const dialect: Dialect = {
  defaultCmd: WITNESS_CLI, persistentProcess: false, finishMissionOnExit: false,
  sessionResumable: true, sessionStore: 'global', permissionModel: 'none', rateLimitReporting: 'none', hostedConnectors: false,
  async buildSpawn(opts) {
    if (opts.cfg.model === 'supersede' && duringPreparation) { const hook = duringPreparation; duringPreparation = null; hook(opts.missionId); }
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

function seed(model = 'witness-child') {
  const id = randomUUID();
  const definition = { schemaVersion: 1, nodes: [
    { id: 'start', type: 'trigger.manual', config: {} },
    { id: 'docs', type: 'agent', config: { identity: { instructions: 'Write documentation.', backend: 'workflow-witness', model }, input: 'Document the result.' } },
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
  bus.on('event', completeOnResult);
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
  } finally { duringPreparation = null; bus.off('event', completeOnResult); endMissions(runId); }
});
