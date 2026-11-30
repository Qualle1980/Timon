/**
 * P16d-7: the Windows job and the slot release around a launch that goes
 * through `fenceMissionCommand` directly (one-shot prompts, the repository's
 * own check script). A made-up Windows host (the platform is passed in) and a
 * made-up launcher status, so these run the same on Linux CI.
 *
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TimonConfigSchema } from './config/schema.js';
import { createGenericHost, setHostForTest } from './host/index.js';
import type { HostFence, Host } from './host/types.js';
import type { WinfenceStatus } from './host/windows-fence-binary.js';
import { resetWindowsJobForTest, type WindowsJobDeps, type WindowsJobSettings } from './host/windows-job.js';
import type { FencePolicy } from './host/isolation.js';
import { TIMON_HOME } from './paths.js';
import { invalidateSettingsCache } from './settings.js';
import type { MissionFenceOutcome, MissionLaunch } from './resources.js';
import { confineOneShot, releaseOneShot, releaseOneShotWhenOver } from './launch-confine.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '1';
invalidateSettingsCache();

const LAUNCHER = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence-client.exe';
const CLI = 'C:\\Tools\\claude\\claude.exe';
const CWD = 'C:\\work\\task-1';
const READY: WinfenceStatus = { state: 'ready', binary: LAUNCHER, outerJob: false };
const FENCE_OFF: FencePolicy = { mode: 'off', enabled: false, ro: [], rw: [], exec: [], deny: [], denyUnderTimonHome: [], unixSockets: 'allow', ignored: [] };

let settings: WindowsJobSettings;
let confined: number;
let released: string[];

/** A Windows worker fence that only counts what it gives back. */
function slotFence(): HostFence {
  return {
    mechanism: 'windows-account',
    probe: () => ({ available: true, abi: 0 }),
    wrap: () => { throw new Error('not wrapped here'); },
    witness: async () => ({ ran: true, status: 0, stderr: '' }),
    release: (policyFile) => { released.push(policyFile); },
  };
}

/** A made-up host of `platform` with the job launcher ready; `confine` calls are counted. */
function fakeHost(platform: 'win32' | 'linux', over: Partial<Host> = {}): Host {
  const deps: Partial<WindowsJobDeps> = {
    settings: () => settings,
    status: () => READY,
    resolve: (cmd, args) => ({ file: cmd, args }),
    warn: () => undefined,
  };
  const host = createGenericHost(TimonConfigSchema.parse({ host: { docker: 'disabled', gui: 'disabled' } }), { platform }, () => ({}), deps);
  const confine = host.confine.bind(host);
  return {
    ...host,
    platform,
    fence: slotFence(),
    confine: (cmd, args, unit, target) => { confined += 1; return confine(cmd, args, unit, target); },
    ...over,
  };
}

function fencedOutcome(name: string): MissionFenceOutcome & { state: 'fenced' } {
  const dir = join(TIMON_HOME, 'run', 'fence');
  mkdirSync(dir, { recursive: true });
  const policyFile = join(dir, `${name}.policy`);
  writeFileSync(policyFile, 'x');
  return { state: 'fenced', mechanism: 'windows-account', policyFile, tmpDir: null, workspace: 'ro', packageCacheDir: null, credentialStoreWritable: false, policy: FENCE_OFF };
}

const UNFENCED: MissionFenceOutcome = {
  state: 'unfenced',
  warning: 'UNFENCED: this unattended run has no fence, because the Windows worker fence is not set up yet (TIMON_WINDOWS_UNATTENDED=warn).',
  tampered: false,
  label: 'UNFENCED',
};

beforeEach(() => {
  settings = { job: true, jobMemoryMb: 4096, maxProcesses: 256 };
  confined = 0;
  released = [];
  resetWindowsJobForTest();
});

afterEach(() => setHostForTest(null));

test('a launch in the worker hull is started as the hull, with no second job around it', () => {
  // Wrong: a job around the hull nests a job in the job the broker made (it refuses breakaway, the start fails).
  setHostForTest(fakeHost('win32'));
  const launch: MissionLaunch = { cmd: HULL, args: ['run', '--request', 'x'], fence: fencedOutcome('hull') };
  const out = confineOneShot(launch, 'timon-oneshot-1', { cwd: CWD });
  assert.equal(out, launch);
  assert.equal(out.cmd, HULL);
  assert.equal(confined, 0);
});

test('an unattended one-shot without a fence under warn runs in a job, still labelled UNFENCED', () => {
  // Wrong: today's state, a child without a job (a stop does not reach its tree), or the label lost.
  setHostForTest(fakeHost('win32'));
  const out = confineOneShot({ cmd: CLI, args: ['-p', 'hi'], fence: UNFENCED }, 'timon-oneshot-2', { cwd: CWD });
  assert.equal(confined, 1);
  assert.equal(out.cmd, LAUNCHER);
  assert.deepEqual(out.args.slice(0, 2), ['run', '--request']);
  assert.equal(out.fence?.state, 'unfenced');
  assert.equal(out.fence?.state === 'unfenced' ? out.fence.label : null, 'UNFENCED');
  const request = out.args[2]!;
  assert.ok(existsSync(request));
  releaseOneShot(out);
  assert.ok(!existsSync(request), 'the job request goes with the launch');
});

test('an attended one-shot stays unfenced, but runs in a job on Windows', () => {
  // Wrong: summaries a person asked for run without a job.
  setHostForTest(fakeHost('win32'));
  // A cwd is given: without one the launcher takes process.cwd(), not a Windows path on Linux CI.
  const out = confineOneShot({ cmd: CLI, args: [], fence: null }, 'timon-oneshot-3', { cwd: CWD });
  assert.equal(confined, 1);
  assert.equal(out.cmd, LAUNCHER);
  assert.equal(out.fence, null);
  releaseOneShot(out);
});

test('off Windows the launch is returned as it is', () => {
  // Wrong: a Linux/macOS one-shot is wrapped a second time (the fence already is the innermost layer).
  setHostForTest(fakeHost('linux'));
  const launch: MissionLaunch = { cmd: '/usr/bin/claude', args: [], fence: UNFENCED };
  assert.equal(confineOneShot(launch, 'timon-oneshot-4'), launch);
  assert.equal(confined, 0);
});

test('a one-shot that ends gives its slot back exactly once', () => {
  // Wrong: the slot stays taken, or a second release frees a slot another launch holds by then.
  setHostForTest(fakeHost('win32'));
  const fence = fencedOutcome('ends');
  const launch = confineOneShot({ cmd: HULL, args: [], fence }, 'timon-oneshot-5');
  const proc = new EventEmitter();
  releaseOneShotWhenOver(proc, launch);
  proc.emit('close', 0, null);
  proc.emit('error', new Error('late'));
  releaseOneShot(launch);
  assert.deepEqual(released, [fence.policyFile]);
  assert.ok(!existsSync(fence.policyFile), 'the policy is removed');
});

test('a one-shot that never starts gives its slot back exactly once', () => {
  // Wrong: a spawn error (ENOENT) without `close` leaves the slot taken.
  setHostForTest(fakeHost('win32'));
  const fence = fencedOutcome('never');
  const launch = confineOneShot({ cmd: HULL, args: [], fence }, 'timon-oneshot-6');
  const proc = new EventEmitter();
  releaseOneShotWhenOver(proc, launch);
  proc.emit('error', new Error('spawn ENOENT'));
  assert.deepEqual(released, [fence.policyFile]);
});

test('a job that cannot be built gives the fence back before the error goes up', () => {
  // Wrong: the confine error leaves the fence's slot taken.
  setHostForTest(fakeHost('win32', { confine: () => { throw new Error('no job here'); } }));
  const fence = { ...fencedOutcome('confine-fails'), mechanism: 'landlock' as const };
  // A landlock outcome under a host whose fence is the Windows one: the policy goes, the slot is not asked.
  assert.throws(() => confineOneShot({ cmd: CLI, args: [], fence }, 'timon-oneshot-7'), /no job here/);
  assert.ok(!existsSync(fence.policyFile));
  assert.deepEqual(released, []);
});
