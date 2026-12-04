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
const { requestPermission, listPending, taskEnvelopeReason, resolvePermission } = await import('./permissions.js');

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

async function codeMission(opts: { slot: boolean; branch: string | null; type?: 'code' | 'review' }): Promise<string> {
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'code — witness', AGENT, { type: opts.type ?? 'code', backendOverride: 'claude', modelOverride: 'opus' });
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
  assert.equal(npm(await codeMission({ slot: true, branch: 'timon/task/r', type: 'review' })), null, 'a review');
  const chat = await spawnAgent(AGENT, 'hello');
  setWorkerSlotFenceForTest(chat);
  assert.equal(npm(chat), null, 'a chat without a task');
});
