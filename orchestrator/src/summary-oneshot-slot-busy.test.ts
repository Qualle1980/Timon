/**
 * G / C4: a one-shot that finds every worker slot busy waits briefly and
 * retries, then gives up with today's refusal — never an unfenced run.
 */
import './test-home.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { HostFence } from './host/types.js';

await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '1';

const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
await mountOfficialProviders();
const { getHost } = await import('./host/index.js');
const {
  oneShotPrompt,
  withOneShotSlotBusyRetry,
  setOneShotSlotBusyWaitForTest,
  ONE_SHOT_SLOT_BUSY_ATTEMPTS,
  ONE_SHOT_SLOT_BUSY_BACKOFF_MS,
} = await import('./summary.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { SlotLaunchRefusal } = await import('./host/windows-slot-files.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
type AgentConfig = import('./agent.js').AgentConfig;
invalidateSettingsCache();

const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence-client.exe';
const ANSWER = [
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'The summary.' }] } }),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'The summary.' }),
];
const claudeCfg = { backend: 'claude', model: 'sonnet', cwd: tmpdir() } as AgentConfig;

afterEach(() => {
  setOneShotSlotBusyWaitForTest({});
  setSetting('TIMON_WINDOWS_UNATTENDED', null);
  invalidateSettingsCache();
});

test('withOneShotSlotBusyRetry: refuses twice then succeeds, with the default backoff waits', async () => {
  let n = 0;
  const sleeps: number[] = [];
  const out = await withOneShotSlotBusyRetry(() => {
    n += 1;
    if (n <= 2) throw new LaunchRefusedError('slot_busy', 'All worker slots are taken.', 'Wait.');
    return 'ok';
  }, { sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(out, 'ok');
  assert.equal(n, 3);
  assert.deepEqual(sleeps, [...ONE_SHOT_SLOT_BUSY_BACKOFF_MS]);
});

test('withOneShotSlotBusyRetry: always slot_busy gives up after N with no unfenced path', async () => {
  let n = 0;
  await assert.rejects(
    () => withOneShotSlotBusyRetry(() => {
      n += 1;
      throw new LaunchRefusedError('slot_busy', 'All worker slots are taken.', 'Wait.');
    }, { sleep: async () => {}, attempts: ONE_SHOT_SLOT_BUSY_ATTEMPTS }),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'slot_busy',
  );
  assert.equal(n, ONE_SHOT_SLOT_BUSY_ATTEMPTS);
});

test('withOneShotSlotBusyRetry: a non-slot_busy refusal is not retried', async () => {
  let n = 0;
  await assert.rejects(
    () => withOneShotSlotBusyRetry(() => {
      n += 1;
      throw new LaunchRefusedError('fence_unavailable', 'Fence down.', 'Repair.');
    }, { sleep: async () => { assert.fail('must not sleep'); } }),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_unavailable',
  );
  assert.equal(n, 1);
});

type FakeChild = ChildProcessWithoutNullStreams & { killed: boolean };

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4247;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = ((signal?: NodeJS.Signals | number) => {
    if (child.killed) return true;
    child.killed = true;
    setImmediate(() => { child.emit('exit', null, signal ?? null); child.emit('close', null, signal ?? null); });
    return true;
  }) as ChildProcessWithoutNullStreams['kill'];
  return child;
}

type Run = { spawned: string[]; released: string[]; bound: number };

/**
 * Host fence whose bind refuses with busy for the first `busyFails` calls,
 * then succeeds — the injected launcher the one-shot retries against.
 */
async function withBusyBind(
  busyFails: number,
  fn: (run: Run) => Promise<void>,
): Promise<void> {
  const host = getHost();
  const saved = { fence: host.fence, spawn: host.spawn, confine: host.confine };
  const run: Run = { spawned: [], released: [], bound: 0 };
  let failsLeft = busyFails;
  const fence: HostFence = {
    mechanism: 'windows-account',
    probe: () => ({ available: true, abi: 0 }),
    wrap: (_policy, cmd, args, policyFile) => ({
      cmd: HULL, args: ['run', '--request', policyFile, '--', cmd, ...args],
    }),
    witness: async () => ({ ran: true, status: 0, stderr: '' }),
    release: (policyFile) => { run.released.push(policyFile); },
    bind: () => {
      run.bound += 1;
      if (failsLeft > 0) {
        failsLeft -= 1;
        throw new SlotLaunchRefusal('all 3 Windows worker slots are taken', 'wait for a free slot', true);
      }
    },
  };
  host.fence = fence;
  host.confine = ((cmd: string, args: string[]) => ({ cmd, args })) as typeof host.confine;
  host.spawn = ((cmd: string) => {
    run.spawned.push(cmd);
    const child = fakeChild();
    setImmediate(() => {
      for (const line of ANSWER) child.stdout.write(`${line}\n`);
      setImmediate(() => { if (!child.killed) { child.emit('exit', 0, null); child.emit('close', 0, null); } });
    });
    return child;
  }) as typeof host.spawn;
  try {
    await fn(run);
  } finally {
    host.fence = saved.fence;
    host.spawn = saved.spawn;
    host.confine = saved.confine;
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a one-shot whose slot is busy twice then free succeeds after the waits', async () => {
  const sleeps: number[] = [];
  setOneShotSlotBusyWaitForTest({ sleep: async (ms) => { sleeps.push(ms); } });
  await withBusyBind(2, async (run) => {
    assert.equal(await oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), 'The summary.');
    await settle();
    assert.equal(run.bound, 3, 'bind tried three times');
    assert.deepEqual(run.spawned, [HULL], 'CLI started once, after a free slot');
    // Two busy attempts free their fence hold before retrying; the successful hold is freed at the end.
    assert.equal(run.released.length, 3, run.released.join('\n'));
    assert.deepEqual(sleeps, [...ONE_SHOT_SLOT_BUSY_BACKOFF_MS]);
  });
});

test('a one-shot that stays slot_busy gives up after N and never starts unfenced', async () => {
  const sleeps: number[] = [];
  setOneShotSlotBusyWaitForTest({ sleep: async (ms) => { sleeps.push(ms); } });
  await withBusyBind(99, async (run) => {
    await assert.rejects(
      oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'),
      (err: unknown) => err instanceof LaunchRefusedError && err.code === 'slot_busy',
    );
    await settle();
    assert.equal(run.bound, ONE_SHOT_SLOT_BUSY_ATTEMPTS);
    assert.deepEqual(run.spawned, [], 'never started, fenced or not');
    assert.equal(run.released.length, ONE_SHOT_SLOT_BUSY_ATTEMPTS, 'each busy attempt frees its fence hold');
    assert.equal(sleeps.length, ONE_SHOT_SLOT_BUSY_ATTEMPTS - 1);
  });
});
