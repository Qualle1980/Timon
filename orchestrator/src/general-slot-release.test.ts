/**
 * The General's own slot comes back on its own (the maintainer, 05/12/2026): a finished General kept
 * `wg`, and a new conversation with it was refused until someone hunted the old one down.
 * Rule: no turn for `TIMON_REAP_GENERAL_IDLE_MS` AND none of its work out (a live child, an
 * open task, a question). Workers still running keep it, even for an hour; a turn keeps it.
 * The release is the reaper's idle path: ended, resumable, never reported as a failure.
 *
 * Fake CLI, synthetic process tables, throwaway TIMON_HOME. Each test names the wrong variant.
 *
 * `npm test -- src/general-slot-release.test.ts`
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
process.env.TIMON_REAP_GENERAL_IDLE_MS = String(10 * 60_000);
// A child row with no process of its own stays `running` here: the orphan sweep must not end it first.
process.env.TIMON_REAP_ORPHAN_GRACE_MS = String(24 * 3_600_000);

const { getHost } = await import('./host/index.js');
await import('../tests/helpers/claude-provider.js');

const { spawnAgent, upsertAgent, reapStaleMissions, setProcessTableReaderForTest, setWorkerSlotFenceForTest } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { daemonMessage } = await import('./daemon-message.js');
const { invalidateSettingsCache } = await import('./settings.js');

type FakeChild = ChildProcessWithoutNullStreams & { killed: boolean };
const CLI_PID = process.pid;
const MIN = 60_000;

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  (child as { pid: number }).pid = CLI_PID;
  (child as { exitCode: number | null }).exitCode = null;
  (child as { signalCode: NodeJS.Signals | null }).signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = ((signal?: NodeJS.Signals | number) => {
    if (child.killed) return false;
    child.killed = true;
    setImmediate(() => {
      (child as { signalCode: NodeJS.Signals | null }).signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
      child.emit('exit', null, signal ?? 'SIGTERM');
      child.emit('close', null, signal ?? 'SIGTERM');
    });
    return true;
  }) as ChildProcessWithoutNullStreams['kill'];
  return child;
}

const AGENT = 'general-slot-witness';
upsertAgent({
  name: AGENT,
  system_prompt: 'witness — does nothing.',
  config: { backend: 'claude', model: 'opus', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const host = getHost();
const children: FakeChild[] = [];
host.spawn = (() => {
  const child = fakeChild();
  children.push(child);
  return child;
}) as typeof host.spawn;
setProcessTableReaderForTest(async () => [{ pid: CLI_PID, ppid: 1, name: 'claude' }]);

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A conversation in the General's slot `wg`; its turn ended unless `working`. */
async function general(working = false): Promise<{ missionId: string; child: FakeChild }> {
  const missionId = await spawnAgent(AGENT, 'hello');
  setWorkerSlotFenceForTest(missionId, 'wg');
  const child = children[children.length - 1]!;
  child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID(), tools: [], mcp_servers: [] })}\n`);
  await tick(40);
  if (!working) {
    child.stdout.write(`${JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 900, total_cost_usd: 0.01,
      usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    })}\n`);
    await tick(60);
  }
  return { missionId, child };
}

async function sweepAfter(ms: number): Promise<void> {
  invalidateSettingsCache();
  await tick(10);
  reapStaleMissions([{ pid: CLI_PID, ppid: 1, name: 'claude' }], Date.now() + ms);
}

test('an idle General with no work out gives wg back after the limit, ended and resumable (wrong: it holds wg for an hour)', async () => {
  const { missionId, child } = await general();
  await sweepAfter(9 * MIN);
  assert.equal(child.killed, false, 'not before the limit');
  await sweepAfter(11 * MIN);
  assert.equal(child.killed, true, 'released past the limit');
  await tick(60);
  const row = dbApi.getMission(missionId);
  assert.equal(row?.status, 'terminated');
  assert.equal(row?.released_after_turn, 1, 'wrong variant: reported as killed instead of idle-released');
  assert.equal(row?.exit_code, 0, 'wrong variant: the release reads as a failed exit to whoever watches');
});

test('a General whose child mission still runs keeps wg, even after an hour (wrong: the General is cut while workers work)', async () => {
  const { missionId, child } = await general();
  const helper = randomUUID();
  dbApi.createMission(helper, AGENT, 'build it', { channel: 'agent' });
  dbApi.setMissionLineage(helper, { parentMissionId: missionId, parentAgent: AGENT });
  await sweepAfter(65 * MIN);
  assert.equal(child.killed, false, 'its worker is still running');
  assert.equal(dbApi.getMission(helper)?.status, 'running', 'wrong variant: the worker was touched');
  dbApi.finishMission(helper, 'completed', 0, null);
  await sweepAfter(65 * MIN);
  assert.equal(child.killed, true, 'once the worker ended, the slot comes back');
});

test('a General with a queued task it created keeps wg (wrong: released while the Kanban still has its work)', async () => {
  const { missionId, child } = await general();
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'code — witness', AGENT, { type: 'code', creatorMissionId: missionId });
  await sweepAfter(30 * MIN);
  assert.equal(child.killed, false, 'its task is still queued');
  dbApi.setTaskStatusOnly(taskId, 'DONE', 'done');
  await sweepAfter(30 * MIN);
  assert.equal(child.killed, true);
});

test('a correction round held for the General keeps wg (wrong: released while review findings wait on it)', async () => {
  const { missionId, child } = await general();
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'code — correction', AGENT, { type: 'code', creatorMissionId: missionId });
  dbApi.updateTaskStatus(taskId, 'BLOCKED', {
    blockedReason: 'Review asked for changes. This correction waits for the General.',
    blockedReasonCode: daemonMessage('review_findings_for_general', { reviewId: 'r1', iteration: 2, max: 2 }),
  });
  await sweepAfter(30 * MIN);
  assert.equal(child.killed, false, 'the findings wait on the General');
  dbApi.setTaskStatusOnly(taskId, 'DONE', 'done');
  await sweepAfter(30 * MIN);
  assert.equal(child.killed, true);
});

test('a General inside a turn is never released by this rule (wrong: a working General loses its slot)', async () => {
  const { child } = await general(true);
  await sweepAfter(30 * MIN);
  assert.equal(child.killed, false);
  // Left running: a stub fence cannot read a turn cut mid-way, and nothing later sweeps past its limit.
});

test('a worker slot keeps its own rule: the General limit does not apply there (wrong: w1 waits ten minutes)', async () => {
  const missionId = await spawnAgent(AGENT, 'hello');
  setWorkerSlotFenceForTest(missionId, 'w1');
  const child = children[children.length - 1]!;
  child.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })}\n`);
  await tick(60);
  await sweepAfter(30_000);
  assert.equal(child.killed, true, 'the worker slot chat reap (seconds) still frees it');
  await tick(100);
});
