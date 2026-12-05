/**
 * Never more than three worker places at once (04/12/2026, for the machine's RAM and CPU):
 * a task mission, a helper or a woken worker takes one; a chat a person opened does not, and
 * the General's own wake passes through (`placeExempt`). Fake CLI processes, as in
 * admission-evict.test.ts: nothing is spawned for real.
 *
 * `npm test -- src/worker-places.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
// A person asking for more than the machine allows still gets three.
process.env.TIMON_MAX_WORKER_PLACES = '7';
// The day profile caps live missions at 4: two chats and three workers would hit that cap first
// and the test would measure the time of day, not the worker places.
process.env.TIMON_DAY_MAX_LIVE_MISSIONS = '12';
process.env.TIMON_MAX_LIVE_MISSIONS = '12';

const { getHost } = await import('./host/index.js');
await import('../tests/helpers/claude-provider.js');
const { spawnAgent, upsertAgent, canSpawnMission, liveWorkerPlaceCount } = await import('./agent.js');
const { workerPlaces } = await import('./worker-places.js');

type FakeChild = ChildProcessWithoutNullStreams & { killed: boolean };

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  (child as { pid: number }).pid = process.pid;
  (child as { exitCode: number | null }).exitCode = null;
  (child as { signalCode: NodeJS.Signals | null }).signalCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = (() => { child.killed = true; return true; }) as ChildProcessWithoutNullStreams['kill'];
  return child;
}

const AGENT = 'places-witness';
upsertAgent({
  name: AGENT,
  system_prompt: 'witness — does nothing.',
  config: { backend: 'claude', model: 'opus', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE', role: 'worker' },
});

const host = getHost();
host.spawn = (() => fakeChild()) as typeof host.spawn;

const spawn = (channel: string): Promise<string> =>
  spawnAgent(AGENT, 'hello', { channel, meta: { parent_agent: AGENT } });

test('a setting above three still opens only three places', () => {
  assert.equal(workerPlaces(), 3);
});

test('chats do not take a place; the fourth worker start waits; the General still wakes', async () => {
  await spawn('web');
  await spawn('web');
  assert.equal(liveWorkerPlaceCount(), 0, 'chats a person opened take no worker place');

  for (let i = 0; i < 3; i += 1) await spawn('wake');
  assert.equal(liveWorkerPlaceCount(), 3, 'three worker missions take three places');

  const refused = canSpawnMission();
  assert.equal(refused.ok, false, 'a fourth worker start is held back');
  assert.match(refused.reason ?? '', /worker places full \(3\/3\)/);
  assert.equal(refused.refusal?.code, 'slot_busy');

  const general = canSpawnMission({ placeExempt: true });
  assert.doesNotMatch(general.reason ?? '', /worker places/, "the General's own turn is not held by the worker places");
});
