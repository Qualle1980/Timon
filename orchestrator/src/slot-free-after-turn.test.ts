/**
 * A worker slot comes back once the work in it is done (Kreislauf 3, 2026-12-01): with three
 * Windows worker slots, a General, a finished Claude worker (idle up to 1 min) and an idle chat
 * (up to 10 min) held every slot, so the Codex review was refused after 90 s of waiting.
 * The maintainer's rule: a worker and a chat give their slot back as soon as all their work is done.
 *
 * Fake CLI, synthetic process tables, throwaway TIMON_HOME. Each test names the wrong variant.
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

const { getHost } = await import('./host/index.js');
await import('../tests/helpers/claude-provider.js');

const {
  spawnAgent, upsertAgent, reapStaleMissions, setProcessTableReaderForTest, setWorkerSlotFenceForTest, reapIdleLimits,
} = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { invalidateSettingsCache } = await import('./settings.js');

type FakeChild = ChildProcessWithoutNullStreams & { killed: boolean };
type Row = { pid: number; ppid: number; name: string };

const CLI_PID = process.pid; // alive for the reaper's liveness probe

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

const AGENT = 'slot-free-temoin';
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

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

const MCP: Row[] = [{ pid: 9001, ppid: CLI_PID, name: 'node' }, { pid: 9002, ppid: CLI_PID, name: 'grepai' }];
const TEST_RUN: Row[] = [{ pid: 9100, ppid: CLI_PID, name: 'bash' }, { pid: 9101, ppid: 9100, name: 'node' }];
const withTable = (...rows: Row[][]): Row[] => [{ pid: CLI_PID, ppid: 1, name: 'claude' }, ...rows.flat()];

/** A mission whose turn just ended; in a worker slot unless `slot` is false. */
async function finishedMission(kind: 'worker' | 'chat', slot = true): Promise<{ missionId: string; child: FakeChild }> {
  setProcessTableReaderForTest(async () => withTable(MCP));
  let missionId: string;
  if (kind === 'worker') {
    const taskId = randomUUID();
    dbApi.createTask(taskId, 'code — witness', AGENT, { type: 'code', backendOverride: 'claude', modelOverride: 'opus' });
    missionId = await spawnAgent(AGENT, `TASK_ID: ${taskId}`, { channel: 'dispatcher', meta: { task_id: taskId } });
    dbApi.assignTaskMission(taskId, missionId);
  } else {
    missionId = await spawnAgent(AGENT, 'hello');
  }
  // The fence is known from the launch on, before the CLI's init (where the baseline is taken).
  if (slot) setWorkerSlotFenceForTest(missionId);
  const child = children[children.length - 1]!;
  child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID(), tools: [], mcp_servers: [] })}\n`);
  await tick(40);
  child.stdout.write(`${JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 900, total_cost_usd: 0.01,
    usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  })}\n`);
  await tick(60);
  return { missionId, child };
}

async function sweepAt(table: Row[], afterMs: number): Promise<void> {
  invalidateSettingsCache();
  await tick(10);
  reapStaleMissions(table, Date.now() + afterMs);
}

test('the slot idle times are seconds, and a chat whose session cannot resume keeps the chat time (wrong: a finished worker keeps its slot a minute, a chat ten)', () => {
  const slotted = { fence: { state: 'fenced', mechanism: 'windows-account', slot: 'w2' } } as never;
  assert.deepEqual(reapIdleLimits(slotted), { autonomous: 5_000, chat: 5_000 });
  const resumable = { fence: { state: 'fenced', mechanism: 'windows-account', slot: 'w3' }, backend: { name: 'claude' } } as never;
  assert.deepEqual(reapIdleLimits(resumable), { autonomous: 5_000, chat: 5_000 });
  // The General's `wg` is windows-account too, but not a worker slot: normal limits (live 2026-12-02).
  const general = { fence: { state: 'fenced', mechanism: 'windows-account', slot: 'wg' }, backend: { name: 'claude' } } as never;
  assert.deepEqual(reapIdleLimits(general), { autonomous: 600_000, chat: 3_600_000 });
});

test('a finished worker in a slot gives it back seconds after its turn (wrong: it holds the slot for a minute)', async () => {
  const { missionId, child } = await finishedMission('worker');
  await sweepAt(withTable(MCP), 2_000);
  assert.equal(child.killed, false, 'not within the short idle time');
  await sweepAt(withTable(MCP), 6_500);
  assert.equal(child.killed, true, 'released once idle past 5 s');
  await tick(40);
  assert.notEqual(dbApi.getMission(missionId)?.status, 'running');
});

test('a chat in a slot gives it back once its work is done, the way the chat reap ends it (wrong: an idle chat holds a slot for ten minutes)', async () => {
  const { missionId, child } = await finishedMission('chat');
  await sweepAt(withTable(MCP), 2_000);
  assert.equal(child.killed, false, 'not within the short idle time');
  await sweepAt(withTable(MCP), 6_500);
  assert.equal(child.killed, true, 'the chat process stops');
  await tick(40);
  // As after the long chat reap: `terminated` with the neutral `killed` ("Prozess beendet"), never a
  // crash or a failure; the next message resumes the session (respawnWithResume).
  assert.equal(dbApi.getMission(missionId)?.status, 'terminated');
  assert.equal(dbApi.getMission(missionId)?.interrupted_reason, 'killed');
});

test('a chat in a slot with a job of its own keeps its slot (wrong: its test suite is killed with the chat process)', async () => {
  const { child } = await finishedMission('chat');
  await sweepAt(withTable(MCP, TEST_RUN), 6_500);
  assert.equal(child.killed, false, 'the job keeps it');
  await sweepAt(withTable(MCP), 7_000);
  assert.equal(child.killed, true, 'the job ended: the slot comes back');
});

test('a chat outside a worker slot keeps the usual chat idle time (wrong: every chat on any machine stops after 5 s)', async () => {
  const { child } = await finishedMission('chat', false);
  await sweepAt(withTable(MCP), 6_500);
  assert.equal(child.killed, false);
  child.kill('SIGTERM');
});
