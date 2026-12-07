/**
 * P16d-7: a one-shot prompt (`summary.ts`) gives back the worker slot its fence
 * took exactly once, however it ends, and is not wrapped a second time around
 * the worker hull; under `TIMON_WINDOWS_UNATTENDED=block` without a fence it
 * starts nothing. The fence is a made-up Windows worker fence on the daemon's
 * host, so these run the same on Linux CI.
 *
 * Each test names the wrong variant it catches.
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
const { oneShotPrompt } = await import('./summary.js');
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

type FakeChild = ChildProcessWithoutNullStreams & { killed: boolean };

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4246;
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

type Run = {
  spawned: string[]; released: string[]; confined: number; wrapped: string[];
  policies: string[]; bound: Array<{ policyFile: string; missionId: string }>;
};

/**
 * Runs `fn` with the host's fence, spawn and confine replaced: the fence is a
 * ready Windows worker fence when `ready`, the CLI prints `lines` and exits
 * unless `hang`, and `spawnFails` throws at the start.
 */
async function withHost(
  opts: { ready: boolean; lines?: string[]; hang?: boolean; spawnFails?: boolean; bin?: (name: string) => string; bindFails?: Error },
  fn: (run: Run) => Promise<void>,
): Promise<void> {
  const host = getHost();
  const saved = { fence: host.fence, spawn: host.spawn, confine: host.confine, bin: host.bin };
  const run: Run = { spawned: [], released: [], confined: 0, wrapped: [], policies: [], bound: [] };
  const fence: HostFence = {
    mechanism: 'windows-account',
    probe: () => (opts.ready ? { available: true, abi: 0 } : { available: false, reason: 'no worker slot provisioned (test)', abi: 0 }),
    wrap: (_policy, cmd, args, policyFile) => {
      run.wrapped.push(cmd);
      run.policies.push(policyFile);
      return { cmd: HULL, args: ['run', '--request', policyFile, '--', cmd, ...args] };
    },
    witness: async () => ({ ran: true, status: 0, stderr: '' }),
    release: (policyFile) => { run.released.push(policyFile); },
    bind: (policyFile, binding) => {
      if (opts.bindFails) throw opts.bindFails;
      run.bound.push({ policyFile, missionId: binding.missionId });
    },
  };
  host.fence = fence;
  if (opts.bin) host.bin = opts.bin;
  host.confine = ((cmd: string, args: string[]) => { run.confined += 1; return { cmd, args }; }) as typeof host.confine;
  host.spawn = ((cmd: string) => {
    run.spawned.push(cmd);
    if (opts.spawnFails) throw new Error('spawn EPERM (test)');
    const child = fakeChild();
    setImmediate(() => {
      for (const line of opts.lines ?? []) child.stdout.write(`${line}\n`);
      if (!opts.hang) setImmediate(() => { if (!child.killed) { child.emit('exit', 0, null); child.emit('close', 0, null); } });
    });
    return child;
  }) as typeof host.spawn;
  try {
    await fn(run);
  } finally {
    host.fence = saved.fence;
    host.spawn = saved.spawn;
    host.confine = saved.confine;
    host.bin = saved.bin;
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

afterEach(() => {
  setSetting('TIMON_WINDOWS_UNATTENDED', null);
  invalidateSettingsCache();
});

test('a one-shot in the worker hull starts as the hull, and its slot goes back once when it ends', async () => {
  // Wrong: a job around the hull (Job-in-Job, refused by the broker), or the slot stays taken,
  // or the second `release` (done, then close) frees a slot another launch holds.
  await withHost({ ready: true, lines: ANSWER }, async (run) => {
    assert.equal(await oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), 'The summary.');
    await settle();
    assert.deepEqual(run.spawned, [HULL]);
    assert.equal(run.confined, 0, 'no job around the hull');
    assert.equal(run.released.length, 1, run.released.join('\n'));
  });
});

test('a fenced one-shot hands the fence the resolved CLI file, never its bare name', async () => {
  // Wrong (B7, App-Test 8): the bare `claude` reached the Windows worker fence, which maps only a
  // path of the operator's profile to the slot's own copy, and every lesson's wording was refused.
  const resolved = 'C:\\Users\\operator\\.local\\bin\\claude.exe';
  const bin = (name: string): string => {
    if (name === 'claude') return resolved;
    throw new Error(`binary "${name}" not found in PATH`);
  };
  await withHost({ ready: true, lines: ANSWER, bin }, async (run) => {
    assert.equal(await oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), 'The summary.');
    await settle();
    assert.deepEqual(run.wrapped, [resolved]);
  });
});

test('a fenced one-shot whose CLI does not resolve hands the fence its name unchanged', async () => {
  // Wrong: a throw before the fence, which then never names what is missing.
  const bin = (name: string): string => { throw new Error(`binary "${name}" not found in PATH`); };
  await withHost({ ready: true, lines: ANSWER, bin }, async (run) => {
    assert.equal(await oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), 'The summary.');
    await settle();
    assert.deepEqual(run.wrapped, ['claude']);
  });
});

test('a fenced one-shot is bound to its worker slot, so the files it names are copied where the slot reads them', async () => {
  // Wrong (C4, livetest 06.12.2026): the one-shot went through `wrap` only. Its
  // `--append-system-prompt-file` kept naming `provider-runs\…\summary-…\system-prompt.md` under the
  // Timon home, which the slot account cannot open: claude failed with EPERM and no lesson was written.
  await withHost({ ready: true, lines: ANSWER }, async (run) => {
    assert.equal(await oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), 'The summary.');
    await settle();
    assert.equal(run.bound.length, 1, 'bound once');
    assert.equal(run.bound[0]!.policyFile, run.policies[0]);
    assert.match(run.bound[0]!.missionId, /^summary-[0-9a-f]{8}$/);
  });
});

test('a fenced one-shot its slot refuses to bind starts nothing and gives its slot back once', async () => {
  // Wrong: the CLI starts anyway on paths the slot cannot read, or the slot stays taken.
  const refusal = new SlotLaunchRefusal('this launch names a file the worker slot w1 cannot read', 'run it outside the worker fence');
  await withHost({ ready: true, lines: ANSWER, bindFails: refusal }, async (run) => {
    await assert.rejects(oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), LaunchRefusedError);
    await settle();
    assert.deepEqual(run.spawned, []);
    assert.equal(run.released.length, 1);
  });
});

test('a one-shot whose start throws gives its slot back once', async () => {
  // Wrong: the slot stays taken when the spawn fails.
  await withHost({ ready: true, spawnFails: true }, async (run) => {
    await assert.rejects(oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), /spawn EPERM/);
    await settle();
    assert.equal(run.released.length, 1);
  });
});

test('a one-shot that runs into its time limit gives its slot back once', async () => {
  // Wrong: the slot stays taken by a killed one-shot, or goes back twice (timeout, then close).
  await withHost({ ready: true, hang: true }, async (run) => {
    await assert.rejects(oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.', undefined, 50), /oneShot timeout/);
    await settle();
    assert.equal(run.released.length, 1);
  });
});

test('an unattended one-shot without a fence under block is refused, and nothing starts', async () => {
  // Wrong: the one-shot starts although unattended launches are blocked.
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'block'), { ok: true });
  invalidateSettingsCache();
  await withHost({ ready: false, lines: ANSWER }, async (run) => {
    await assert.rejects(oneShotPrompt('acme.summarizer', claudeCfg, 'Summarize this.', 'Be brief.'), LaunchRefusedError);
    assert.deepEqual(run.spawned, []);
    assert.deepEqual(run.released, []);
  });
});
