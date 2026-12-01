/**
 * A mission whose process the idle reap gives back after a clean turn has ENDED, it was
 * not cut (Kreislauf 4, 2026-12-01): with worker slots released 5 s after a turn, every
 * finished delegation read `terminated` / `killed` / liveness `interrupted` by the time its
 * General looked, and the General took a delivered result for an abort.
 *
 * The row itself keeps `terminated` / `killed`: the dispatcher and the closure rules
 * (TIM-0149) read those. Only what clients see changes. Each test names the wrong variant.
 *
 * Fake CLI, synthetic process tables, throwaway TIMON_HOME.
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
  spawnAgent, upsertAgent, reapStaleMissions, setProcessTableReaderForTest, setWorkerSlotFenceForTest, killAgent,
} = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { invalidateSettingsCache } = await import('./settings.js');
const { missionLiveness } = await import('./mission-liveness.js');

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

const AGENT = 'idle-release-witness';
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
const MCP: Row[] = [{ pid: 9001, ppid: CLI_PID, name: 'node' }];
const table: Row[] = [{ pid: CLI_PID, ppid: 1, name: 'claude' }, ...MCP];

/** A delegated mission in a worker slot whose single turn just ended, cleanly or not. */
// A failed turn stays outside a slot: in one, its error result is read for a fence refusal,
// which needs a real fence configuration and is not what this file is about.
async function delegatedMission(outcome: 'success' | 'error'): Promise<{ missionId: string; child: FakeChild }> {
  setProcessTableReaderForTest(async () => table);
  const missionId = await spawnAgent(AGENT, 'add two numbers');
  if (outcome === 'success') setWorkerSlotFenceForTest(missionId);
  const child = children[children.length - 1]!;
  child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: randomUUID(), tools: [], mcp_servers: [] })}\n`);
  await tick(40);
  child.stdout.write(`${JSON.stringify({
    type: 'result', subtype: outcome === 'success' ? 'success' : 'error_during_execution',
    is_error: outcome !== 'success', num_turns: 1, duration_ms: 900, total_cost_usd: 0.01,
    ...(outcome === 'success' ? { result: '4' } : {}),
    usage: { input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  })}\n`);
  await tick(60);
  return { missionId, child };
}

/** Past the slot idle time (5 s), or past the usual chat idle time outside a slot. */
async function reapIdle(afterMs = 6_500): Promise<void> {
  invalidateSettingsCache();
  await tick(10);
  reapStaleMissions(table, Date.now() + afterMs);
  await tick(60);
}

/** What GET /api/missions/:id answers for the row (same inputs as the route). */
function clientView(missionId: string): ReturnType<typeof missionLiveness> {
  const m = dbApi.getMission(missionId)!;
  return missionLiveness({
    status: m.status, process_alive: false, turn_active: false, turn_complete: dbApi.missionTurnEnded(missionId),
    interrupted_reason: m.interrupted_reason, released_after_turn: m.released_after_turn === 1,
  });
}

/**
 * Leave one span `running` so `finishMission` → `closeOpenSpans` has something to
 * close. A clean turn's own spans are already closed by the result event; the
 * bug is how leftover open spans are closed when the idle reaper stops the process.
 */
function leaveOpenSpan(missionId: string): string {
  const m = dbApi.getMission(missionId)!;
  const spanId = `witness-open-${randomUUID()}`;
  dbApi.upsertSpans([{
    op: 'open',
    id: spanId,
    trace_id: m.trace_id ?? missionId,
    mission_id: missionId,
    seq: Date.now(),
    kind: 'tool',
    name: 'witness-open',
    started_at: Date.now(),
  }]);
  return spanId;
}

test('a delegation released idle after a clean turn reads ended (wrong: interrupted / killed, which its General took for an abort)', async () => {
  const { missionId, child } = await delegatedMission('success');
  await reapIdle();
  assert.equal(child.killed, true, 'the slot was given back');
  const row = dbApi.getMission(missionId)!;
  // The row keeps the dispatcher's contract.
  assert.equal(row.status, 'terminated');
  assert.equal(row.interrupted_reason, 'killed');
  assert.equal(row.released_after_turn, 1);
  assert.deepEqual(clientView(missionId), { liveness: 'ended', interrupted_reason: null });
});

test('a turn that failed and was then released idle still reads interrupted (wrong: a failure is passed off as a clean end)', async () => {
  const { missionId, child } = await delegatedMission('error');
  await reapIdle(2 * 60 * 60_000);
  assert.equal(child.killed, true);
  assert.equal(dbApi.getMission(missionId)?.released_after_turn, 0);
  assert.equal(clientView(missionId).liveness, 'interrupted');
});

test('a kill by hand after a clean turn still reads interrupted (wrong: only the idle reap means the work was over)', async () => {
  const { missionId } = await delegatedMission('success');
  killAgent(missionId, { source: 'test: manual kill' });
  await tick(60);
  assert.equal(dbApi.getMission(missionId)?.released_after_turn, 0);
  assert.equal(clientView(missionId).liveness, 'interrupted');
});

test('a reopened mission loses the mark (wrong: its next death would be read as a clean end)', async () => {
  const { missionId } = await delegatedMission('success');
  await reapIdle();
  assert.equal(dbApi.getMission(missionId)?.released_after_turn, 1);
  dbApi.reopenMission(missionId);
  assert.equal(dbApi.getMission(missionId)?.released_after_turn, 0);
});

test('a cause the stream observed still wins over the mark (wrong: a quota death reads as a clean end)', () => {
  assert.deepEqual(
    missionLiveness({
      status: 'terminated', process_alive: false, turn_active: false, turn_complete: true,
      interrupted_reason: 'rate_limit', released_after_turn: true,
    }),
    { liveness: 'interrupted', interrupted_reason: 'rate_limit' },
  );
});

test('idle release after a clean turn stores exit_code 0 and closes open spans as ok (wrong: exit 1 from our SIGTERM, spans interrupted/killed)', async () => {
  const { missionId, child } = await delegatedMission('success');
  const spanId = leaveOpenSpan(missionId);
  await reapIdle();
  assert.equal(child.killed, true);
  const row = dbApi.getMission(missionId)!;
  assert.equal(row.status, 'terminated');
  assert.equal(row.interrupted_reason, 'killed');
  assert.equal(row.released_after_turn, 1);
  assert.equal(row.exit_code, 0, 'the reaper\'s own SIGTERM must not read as a failure');
  const span = dbApi.listSpans(missionId).find((s) => s.id === spanId);
  assert.ok(span, 'the witness span is still listed');
  assert.equal(span!.status, 'ok');
  assert.equal(span!.error, null);
  assert.ok(span!.ended_at != null, 'the open span was closed');
});

test('a failed turn released idle keeps exit_code 1 and closes open spans as interrupted (wrong: a failure is painted as a clean end)', async () => {
  const { missionId, child } = await delegatedMission('error');
  const spanId = leaveOpenSpan(missionId);
  await reapIdle(2 * 60 * 60_000);
  assert.equal(child.killed, true);
  const row = dbApi.getMission(missionId)!;
  assert.equal(row.released_after_turn, 0);
  assert.equal(row.exit_code, 1);
  const span = dbApi.listSpans(missionId).find((s) => s.id === spanId);
  assert.ok(span);
  assert.equal(span!.status, 'interrupted');
});

test('a kill by hand after a clean turn keeps open spans interrupted (wrong: only the idle reap means the work was over)', async () => {
  const { missionId } = await delegatedMission('success');
  const spanId = leaveOpenSpan(missionId);
  killAgent(missionId, { source: 'test: manual kill for span witness' });
  await tick(60);
  assert.equal(dbApi.getMission(missionId)?.released_after_turn, 0);
  const span = dbApi.listSpans(missionId).find((s) => s.id === spanId);
  assert.ok(span);
  assert.equal(span!.status, 'interrupted');
});
