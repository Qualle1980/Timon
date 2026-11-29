/**
 * P16b slice 3: the Windows job around every mission launch, as wiring.
 * A made-up Windows host (the platform is passed in) and a made-up launcher
 * status, so these run the same on Linux CI. The real launcher's tree and
 * memory behaviour through this wiring is in resources-winjob.win.test.ts.
 *
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TimonConfigSchema } from './config/schema.js';
import { createGenericHost, setHostForTest } from './host/index.js';
import type { Host } from './host/types.js';
import type { WinfenceStatus } from './host/windows-fence-binary.js';
import { decodeWinfenceRun } from './host/windows-fence-contract.js';
import {
  confineInWindowsJob, resetWindowsJobForTest, windowsJobRequestDir, type WindowsJobDeps, type WindowsJobSettings,
} from './host/windows-job.js';
import { gateTurn } from './launch-gate.js';
import { forgetMissionFence, missionFenced, recordMissionFence } from './mission-fence-state.js';
import { TIMON_HOME } from './paths.js';
import { invalidateSettingsCache } from './settings.js';
import { releaseMissionLaunchWhenOver, wrapMissionLaunch } from './resources.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '1';
invalidateSettingsCache();

const LAUNCHER = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const CLI = 'C:\\Tools\\claude\\claude.exe';
const CWD = 'C:\\work\\task-1';
const MISSION = 'dddddddd-0000-4000-8000-000000000003';
const READY: WinfenceStatus = { state: 'ready', binary: LAUNCHER, outerJob: false };
const MISSING: WinfenceStatus = { state: 'unsupported', reason: 'no Windows fence launcher built for this checkout' };

let settings: WindowsJobSettings;
let status: WinfenceStatus;
let statusCalls: number;
let warnings: string[];

/** A made-up host of `platform` whose job launcher answers `status`; `cmd.exe` shims resolve to null. */
function fakeHost(platform: 'win32' | 'linux' | 'darwin', over: Partial<WindowsJobDeps> = {}): Host {
  const deps: Partial<WindowsJobDeps> = {
    settings: () => settings,
    status: () => { statusCalls += 1; return status; },
    resolve: (cmd, args) => (cmd.endsWith('.cmd') ? null : { file: cmd, args }),
    warn: (line) => warnings.push(line),
    ...over,
  };
  const host = createGenericHost(TimonConfigSchema.parse({ host: { docker: 'disabled', gui: 'disabled' } }), { platform }, () => ({}), deps);
  return { ...host, platform };
}

function requestOf(file: string) {
  return decodeWinfenceRun(readFileSync(file), []);
}

beforeEach(() => {
  settings = { job: true, jobMemoryMb: 4096, maxProcesses: 256 };
  status = READY;
  statusCalls = 0;
  warnings = [];
  resetWindowsJobForTest();
});

afterEach(() => setHostForTest(null));

test('without a launcher a Windows mission starts as before, with one warning line', () => {
  // Wrong: the missing launcher fails the start (resources.ts: the spawn must never fail because of the guard),
  // or it is silent, or it says so at every turn of every mission.
  status = MISSING;
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch(CLI, ['-p', 'hi'], MISSION, { cwd: CWD });
  assert.equal(launch.cmd, CLI);
  assert.deepEqual(launch.args, ['-p', 'hi']);
  assert.equal(launch.release, undefined);
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0]!, /without a Windows job: no Windows fence launcher/);
  wrapMissionLaunch(CLI, ['-p', 'again'], MISSION, { cwd: CWD });
  assert.equal(warnings.length, 1, 'once per cause and daemon life');
});

test('with a launcher the command is the launcher, and the request refuses breakaway', () => {
  // Wrong: the CLI is still started directly, or through a job that lets a grandchild break away,
  // or the request lies somewhere a mission can reach.
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch(CLI, ['-p', 'hi'], MISSION, { cwd: CWD });
  assert.equal(launch.cmd, LAUNCHER);
  assert.equal(launch.args.length, 3);
  assert.deepEqual(launch.args.slice(0, 2), ['run', '--request']);
  const file = launch.args[2]!;
  assert.equal(dirname(file), windowsJobRequestDir(TIMON_HOME));
  const run = requestOf(file);
  assert.equal(run.mode, 'job');
  assert.equal(run.limits.allowBreakaway, false);
  assert.equal(run.limits.killOnClose, true);
  assert.equal(run.limits.killAtMemoryLimit, true);
  assert.equal(run.program, CLI);
  assert.deepEqual(run.args, ['-p', 'hi']);
  assert.equal(run.cwd, CWD);
  assert.equal(run.capabilitySid, null);
  assert.equal(run.limits.jobMemoryBytes, 4096 * 1024 * 1024);
  assert.equal(run.limits.activeProcesses, 256);
  // Wrong: the mission's environment (its token, the vault's secrets) is written to disk.
  assert.deepEqual(run.env, {});
  assert.deepEqual(warnings, []);
  launch.release?.();
});

test('the request file is removed once the launched process is over, and only then', () => {
  // Wrong: requests pile up under run/winfence, or the file is gone before the launcher read it.
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch(CLI, [], MISSION, { cwd: CWD });
  const file = launch.args[2]!;
  const proc = new EventEmitter();
  releaseMissionLaunchWhenOver(proc, launch);
  assert.ok(existsSync(file), 'still there while the process runs');
  proc.emit('spawn');
  assert.ok(existsSync(file));
  proc.emit('close', 0, null);
  assert.ok(!existsSync(file), 'removed at close');

  // A spawn that fails (ENOENT) reports `error`: the file goes as well.
  const failed = wrapMissionLaunch(CLI, [], MISSION, { cwd: CWD });
  const failedProc = new EventEmitter();
  releaseMissionLaunchWhenOver(failedProc, failed);
  failedProc.emit('error', new Error('spawn ENOENT'));
  assert.ok(!existsSync(failed.args[2]!));
});

test('a request left by an earlier daemon is swept before the first new one is written', () => {
  // Wrong: a crash leaves request files forever.
  mkdirSync(windowsJobRequestDir(TIMON_HOME), { recursive: true });
  const stale = join(windowsJobRequestDir(TIMON_HOME), 'old-unit.request');
  writeFileSync(stale, 'x');
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch(CLI, [], MISSION, { cwd: CWD });
  assert.ok(!existsSync(stale));
  assert.deepEqual(readdirSync(windowsJobRequestDir(TIMON_HOME)), [launch.args[2]!.split(/[\\/]/).at(-1)]);
  launch.release?.();
});

test('host.isolation.windows.job: false starts the next mission without the job, no restart needed', () => {
  // Wrong: the switch is read once at boot, so turning the job off needs a daemon restart.
  setHostForTest(fakeHost('win32'));
  const first = wrapMissionLaunch(CLI, [], MISSION, { cwd: CWD });
  assert.equal(first.cmd, LAUNCHER);
  first.release?.();
  settings = { ...settings, job: false };
  const second = wrapMissionLaunch(CLI, ['x'], MISSION, { cwd: CWD });
  assert.equal(second.cmd, CLI);
  assert.deepEqual(second.args, ['x']);
  assert.equal(statusCalls, 1, 'the launcher is not even probed once the job is off');
});

test('jobMemoryMb null is a job without a memory limit; maxProcesses reaches the request', () => {
  // Wrong: null turns into a limit of 0 bytes, which ends every mission at once, or the process limit is ignored.
  settings = { job: true, jobMemoryMb: null, maxProcesses: 12 };
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch(CLI, [], MISSION, { cwd: CWD });
  const run = requestOf(launch.args[2]!);
  assert.equal(run.limits.jobMemoryBytes, null);
  assert.equal(run.limits.activeProcesses, 12);
  launch.release?.();
});

test('D4: the job is no fence, missionFenced stays false and an unattended turn still says UNFENCED', () => {
  // Wrong: a mission in a job is recorded as fenced, so gateTurn admits unattended turns as protected,
  // and TIMON_WINDOWS_UNATTENDED=block stops holding them back.
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch(CLI, [], MISSION, { cwd: CWD, timonHome: TIMON_HOME });
  assert.equal(launch.cmd, LAUNCHER, 'the job applies');
  assert.notEqual(launch.fence?.state, 'fenced');
  const owner = {};
  // As agent.ts records it after the spawn.
  recordMissionFence(MISSION, owner, launch.fence?.state === 'fenced');
  assert.equal(missionFenced(MISSION), false);
  const live = missionFenced(MISSION) ? 'fenced' : 'unfenced';
  const authed = { required: true, users: 1 };
  const unattended = { attended: false, cause: 'dispatcher' } as const;
  assert.deepEqual(gateTurn(MISSION, unattended, live, { platform: 'win32', windowsUnattended: 'warn', apiAuth: authed }),
    { ok: true, fenced: false, label: 'UNFENCED' });
  assert.equal(gateTurn(MISSION, unattended, live, { platform: 'win32', windowsUnattended: 'block', apiAuth: authed }).ok, false);
  forgetMissionFence(MISSION, owner);
  launch.release?.();
});

test('a command only cmd.exe can start runs as before, with a warning', () => {
  // Wrong: the launcher is handed a .cmd shim, which CreateProcess cannot run with verbatim arguments.
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch('C:\\npm\\codex.cmd', ['exec'], MISSION, { cwd: CWD });
  assert.equal(launch.cmd, 'C:\\npm\\codex.cmd');
  assert.equal(warnings.length, 1);
});

test('a path the wire refuses (a short name) runs as before, with a warning, never a failed start', () => {
  // Wrong: a WinfenceContractError escapes and the mission fails to start.
  setHostForTest(fakeHost('win32'));
  const launch = wrapMissionLaunch(CLI, [], MISSION, { cwd: 'C:\\Users\\AHMAD_~1\\work' });
  assert.equal(launch.cmd, CLI);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /path_short_name/);
});

test('the resource guard switched off leaves Windows missions without the job', () => {
  // Wrong: TIMON_RESOURCE_GUARD_ENABLED=0, which turns every confinement off, is ignored on Windows.
  setHostForTest(fakeHost('win32'));
  process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
  invalidateSettingsCache();
  try {
    const launch = wrapMissionLaunch(CLI, [], MISSION, { cwd: CWD });
    assert.equal(launch.cmd, CLI);
    assert.equal(statusCalls, 0);
  } finally {
    process.env.TIMON_RESOURCE_GUARD_ENABLED = '1';
    invalidateSettingsCache();
  }
});

test('Linux and macOS launches are unchanged: no launcher probed, no request written', () => {
  // Wrong: the Windows job leaks into another platform's launch chain.
  for (const platform of ['linux', 'darwin'] as const) {
    const host = fakeHost(platform);
    assert.deepEqual(host.confine('/usr/bin/claude', ['-p'], 'unit', { cwd: '/work' }), { cmd: '/usr/bin/claude', args: ['-p'] });
    setHostForTest(host);
    const launch = wrapMissionLaunch('/usr/bin/claude', ['-p'], MISSION, { cwd: '/work' });
    if (launch.cmd !== 'systemd-run') {
      assert.equal(launch.cmd, '/usr/bin/claude');
      assert.deepEqual(launch.args, ['-p']);
    }
    assert.equal(launch.release, undefined);
  }
  assert.equal(statusCalls, 0);
  assert.deepEqual(warnings, []);
});

test('a Windows host reports the job-object capability only while the launcher is ready and the job on', () => {
  // Wrong: doctor and the boot line claim the job where no launcher runs it.
  const host = fakeHost('win32');
  assert.ok(host.capabilities().includes('job-object'));
  status = MISSING;
  assert.ok(!host.capabilities().includes('job-object'));
  status = READY;
  settings = { ...settings, job: false };
  assert.ok(!host.capabilities().includes('job-object'));
  assert.ok(!fakeHost('linux').capabilities().includes('job-object'));
});

test('the settings: job on, 6144 MiB, 256 processes by default; null memory accepted; a typo refused', () => {
  // Wrong: the job is off by default, null is refused, a misspelt key is silently dropped, or the
  // default is too tight for a mission that runs a `next build` (~3 GB) next to its CLI.
  const parsed = TimonConfigSchema.parse({});
  assert.deepEqual(parsed.host.isolation.windows, { job: true, jobMemoryMb: 6144, maxProcesses: 256 });
  assert.equal(TimonConfigSchema.parse({ host: { isolation: { windows: { jobMemoryMb: null } } } }).host.isolation.windows.jobMemoryMb, null);
  assert.equal(TimonConfigSchema.safeParse({ host: { isolation: { windows: { jobMemoryMB: 10 } } } }).success, false);
  assert.equal(TimonConfigSchema.safeParse({ host: { isolation: { windows: { maxProcesses: 0 } } } }).success, false);
});

test('confineInWindowsJob on its own: a launcher that is not ready never throws', () => {
  // Wrong: a tampered launcher status throws inside the spawn path.
  const deps: WindowsJobDeps = {
    settings: () => settings,
    status: () => ({ state: 'tampered', reason: 'the launcher is no longer the file the release signed' }),
    timonHome: () => TIMON_HOME,
    resolve: (cmd, args) => ({ file: cmd, args }),
    warn: (line) => warnings.push(line),
  };
  assert.deepEqual(confineInWindowsJob(CLI, ['a'], 'u-1', { cwd: CWD }, deps), { cmd: CLI, args: ['a'] });
  assert.match(warnings[0]!, /looks altered/);
});
