/**
 * P16d-2: the `windows-account` HostFence (`host/windows-fence.ts`). A made-up
 * hull (an injected function standing in for `timon-winfence client`), a
 * made-up manifest and binding: no real account, no broker, no provider CLI,
 * so these run the same on Linux CI.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TimonConfigSchema } from '../config/schema.js';
import { LaunchRefusedError } from '../launch-boundary.js';
import { gateTurn } from '../launch-gate.js';
import { forgetMissionFence, missionFenced, recordMissionFence } from '../mission-fence-state.js';
import { invalidateSettingsCache } from '../settings.js';
import {
  fenceLaunchFailure, fenceMissionCommand, fencePolicyFile, fenceWitnessFailure, hostFenceStatus, resetFenceLaunchFailureForTest,
} from '../resources.js';
import {
  decodeWinfenceRun, LaunchOutcomeUnknownError, WINFENCE_CLIENT_EXIT, WINFENCE_ENV_NEVER, WinfenceBrokerLedger, winFold,
} from './windows-fence-contract.js';
import type { HostFence } from './types.js';
import { buildReadinessBinding, type ReadinessBinding, type WindowsFenceManifest } from './windows-fence-manifest.js';
import {
  createWindowsAccountFence, describeOutside, hullLaunchExit, WINDOWS_ACCOUNT_DEFAULT_SLOTS, settleUnknownLaunch, type HullRun, type WindowsAccountFenceDeps, type WindowsAccountSettings,
} from './windows-fence.js';

const TH = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'winfence-account-'))), '.timon');
mkdirSync(join(TH, 'worktrees', 'task-1'), { recursive: true });
const TARGET = { timonHome: TH, cwd: join(TH, 'worktrees', 'task-1'), missionId: 'eeeeeeee-0000-4000-8000-000000000009' };
const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const HULL_SHA = 'a'.repeat(64);
const CLI = 'C:\\Tools\\node\\node.exe';
const PROTECTED = ['D:\\wt\\main', 'C:\\Users\\jdoe\\.timon'];
const BUILD = '26100';
const SECRET = 'sk-vault-value-0123456789';

const MANIFEST: WindowsFenceManifest = {
  version: 1,
  windowsBuild: BUILD,
  group: { name: 'timon-workers', sid: 'S-1-5-21-1-2-3-2000' },
  slots: [{
    id: 'w1', account: 'timon-w1', sid: 'S-1-5-21-1-2-3-1001', root: 'D:\\TimonWorkers\\w1', profile: 'C:\\Users\\timon-w1',
    task: { name: 'TimonWinfence-w1', guid: '{11111111-1111-1111-1111-111111111111}' }, capabilitySid: 'S-1-5-21-10-20-30-40',
  }],
  launcher: { path: HULL, sha256: HULL_SHA },
  policy: { path: 'C:\\Program Files\\Timon\\winfence\\policy', sha256: 'b'.repeat(64) },
  protectedPaths: PROTECTED,
  acls: [],
  createdAt: '2026-11-30T00:00:00.000Z',
};
const BINDING: ReadinessBinding = buildReadinessBinding({
  manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z',
});

let settings: WindowsAccountSettings;
let hullCalls: string[][];
let hullAnswer: (args: readonly string[]) => HullRun;
let manifest: WindowsFenceManifest | null;
let binding: ReadinessBinding | null;
let hullSha: string | null;

const READY_STATUS: HullRun = { status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' };

function deps(over: Partial<WindowsAccountFenceDeps> = {}): WindowsAccountFenceDeps {
  return {
    settings: () => settings,
    timonHome: () => TH,
    readManifest: () => manifest,
    readBinding: () => binding,
    sha256File: () => hullSha,
    runHull: (file, args) => {
      assert.equal(file, HULL, 'only the manifest launcher is ever run as the hull');
      hullCalls.push([...args]);
      return hullAnswer(args);
    },
    env: () => ({
      PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', TIMON_HOME: TH, TIMON_DAEMON_TOKEN: SECRET, TIMON_VAULT_OPENAI: SECRET,
      USERPROFILE: 'C:\\Users\\jdoe', APPDATA: 'C:\\Users\\jdoe\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\jdoe\\AppData\\Local',
      TEMP: 'C:\\Users\\jdoe\\AppData\\Local\\Temp', ANTHROPIC_API_KEY: SECRET, Path_extra: SECRET,
    }),
    protectedPaths: () => PROTECTED,
    windowsBuild: () => BUILD,
    ...over,
  };
}

beforeEach(() => {
  settings = { enabled: true, slots: ['w1'], job: true, jobMemoryMb: 4096, maxProcesses: 64 };
  hullCalls = [];
  hullAnswer = () => READY_STATUS;
  manifest = MANIFEST;
  binding = BINDING;
  hullSha = HULL_SHA;
  resetFenceLaunchFailureForTest();
  // The daemon's out-of-job journal (S4) persists under the home: each test starts with no lock.
  rmSync(join(TH, 'winfence'), { recursive: true, force: true });
});

const probeCalls = () => hullCalls.filter((a) => a.at(-1) === 'probe');

test('the default configuration keeps the windows-account fence off (wrong: a fresh install runs missions through an unprovisioned broker)', () => {
  const windows = TimonConfigSchema.parse({}).host.isolation.windows;
  assert.notEqual(windows.enabled, true);
  assert.deepEqual(windows, { job: true, jobMemoryMb: 6144, maxProcesses: 256 }, 'the P16b-3 defaults parse to the same object');
  assert.deepEqual(WINDOWS_ACCOUNT_DEFAULT_SLOTS, ['w1', 'w2']);
  const on = TimonConfigSchema.parse({ host: { isolation: { windows: { enabled: true, slots: ['w2'] } } } }).host.isolation.windows;
  assert.equal(on.enabled, true);
  assert.deepEqual(on.slots, ['w2']);
  assert.equal(TimonConfigSchema.safeParse({ host: { isolation: { windows: { slots: ['w1', 'w1'] } } } }).success, false);
  assert.deepEqual(TimonConfigSchema.parse({ host: { isolation: { windows: { slots: ['w1', 'w2', 'w3'] } } } }).host.isolation.windows.slots, ['w1', 'w2', 'w3']);
  assert.equal(TimonConfigSchema.safeParse({ host: { isolation: { windows: { slots: ['w4'] } } } }).success, false);
});

test('enabled:false reads as unsupported and never asks the hull (wrong: a switched-off fence still probes or reports ready)', () => {
  settings = { ...settings, enabled: false };
  const fence = createWindowsAccountFence(deps());
  assert.equal(fence.mechanism, 'windows-account');
  const probe = fence.probe();
  assert.equal(probe.available, false);
  assert.notEqual(probe.tampered, true);
  assert.match(probe.reason ?? '', /host\.isolation\.windows\.enabled/);
  assert.equal(hostFenceStatus(fence).state, 'unsupported');
  assert.equal(hullCalls.length, 0);
});

test('a hull that is missing or not the file the manifest names reads as tampered, and is never run (wrong: an altered launcher reads as a plain unsupported machine)', () => {
  hullSha = null;
  const missing = createWindowsAccountFence(deps());
  assert.equal(missing.probe().tampered, true);
  assert.equal(hostFenceStatus(missing).state, 'tampered');
  hullSha = 'c'.repeat(64);
  const replaced = createWindowsAccountFence(deps());
  const probe = replaced.probe();
  assert.equal(probe.available, false);
  assert.equal(probe.tampered, true);
  assert.match(probe.reason ?? '', /manifest/);
  assert.equal(hostFenceStatus(replaced).state, 'tampered');
  assert.equal(hullCalls.length, 0, 'a launcher with the wrong hash is never started');
});

test('without a readiness binding the fence is never ready, even when the hull answers ready (wrong: provisioning alone fences missions)', () => {
  binding = null;
  const fence = createWindowsAccountFence(deps());
  const probe = fence.probe();
  assert.equal(probe.available, false);
  assert.notEqual(probe.tampered, true);
  assert.match(probe.reason ?? '', /binding|accept/i);
  assert.equal(hostFenceStatus(fence).state, 'unsupported');
  // A stale binding (another Windows build) is no binding either.
  binding = BINDING;
  const stale = createWindowsAccountFence(deps({ windowsBuild: () => '26200' }));
  assert.equal(stale.probe().available, false);
  // doctor reads the drift verdict for its own sentence (P16d-8).
  assert.match(stale.staleBinding()?.reason ?? '', /\S/);
  assert.equal(fence.staleBinding(), null, 'no binding is not a stale binding');
  // No manifest at all: not provisioned.
  manifest = null;
  assert.equal(createWindowsAccountFence(deps()).probe().available, false);
});

test('ready only when the binding matches and the hull, checking the broker, says ready (wrong: the probe trusts files without asking the broker)', () => {
  const fence = createWindowsAccountFence(deps());
  assert.deepEqual(fence.probe(), { available: true });
  assert.equal(hostFenceStatus(fence).state, 'ready');
  const asked = probeCalls()[0]!;
  assert.deepEqual(asked, ['client', '--pipe', 'timon-winfence-w1', '--broker-exe', HULL, '--broker-sha256', HULL_SHA, '--slot', 'S-1-5-21-1-2-3-1001', 'probe']);
  // The broker saw a process leave its job: refused until the operator resets it.
  hullAnswer = () => ({ status: 0, stdout: 'status state=out_of_job running=0 known=1 write-guard=off\n', stderr: '' });
  assert.equal(createWindowsAccountFence(deps()).probe().available, false);
  // P16d-11: the broker names the process it saw, and the refusal (doctor reads the same reason) repeats it.
  hullAnswer = () => ({
    status: 0, stderr: '',
    stdout: 'status state=out_of_job running=0 known=1 write-guard=off\r\n'
      + 'outside at=2026-11-30T12:00:05Z pid=4242 created=2026-11-30T12:00:01Z parent=812 session=0 image=C:\\Windows\\System32\\conhost.exe\r\n',
  });
  const named = createWindowsAccountFence(deps()).probe();
  assert.equal(named.available, false);
  assert.match(named.reason ?? '', /outside its job .*\(last seen at 2026-11-30T12:00:05Z: "C:\\Windows\\System32\\conhost\.exe", pid 4242, started 2026-11-30T12:00:01Z, parent pid 812, session 0\)/);
  assert.equal(hostFenceStatus(createWindowsAccountFence(deps())).reason?.includes('conhost.exe'), true);
  // No broker listening (hull exit 69): not ready, and not an alteration.
  hullAnswer = () => ({ status: WINFENCE_CLIENT_EXIT.unavailable, stdout: '', stderr: 'timon-winfence client: cannot open the broker\'s pipe' });
  const down = createWindowsAccountFence(deps()).probe();
  assert.equal(down.available, false);
  assert.notEqual(down.tampered, true);
});

test('a slot the broker once saw out of its job stays locked by the daemon until the operator unlocks it (wrong: a reset or restarted broker answering ready makes the daemon forget, and only the slot account\'s own log remembers)', () => {
  hullAnswer = () => ({
    status: 0, stderr: '',
    stdout: 'status state=out_of_job running=0 known=1 write-guard=off\r\n'
      + 'outside at=2026-11-30T12:00:05Z pid=4242 created=2026-11-30T12:00:01Z parent=812 session=0 image=C:\\Tools\\evil.exe\r\n',
  });
  assert.equal(createWindowsAccountFence(deps()).probe().available, false);
  // The daemon's own journal, under the Timon home the slot account cannot reach.
  const log = readFileSync(join(TH, 'winfence', 'out-of-job.log'), 'utf8');
  assert.match(log, /slot=w1 outside at=2026-11-30T12:00:05Z pid=4242 .*image=C:\\Tools\\evil\.exe/);
  // The broker is reset and answers ready: the daemon still refuses the slot.
  hullAnswer = () => READY_STATUS;
  const fence = createWindowsAccountFence(deps());
  const held = fence.probe();
  assert.equal(held.available, false);
  assert.match(held.reason ?? '', /the daemon keeps this slot locked since \d{4}-\d{2}-\d{2}T.*evil\.exe/);
  assert.equal(readFileSync(join(TH, 'winfence', 'out-of-job.log'), 'utf8'), log, 'a ready probe writes nothing');
  // The operator unlocks it: usable again, at once.
  assert.equal(fence.unlockSlot('w1'), true);
  assert.deepEqual(fence.probe(), { available: true });
  assert.equal(fence.unlockSlot('w1'), false);
  assert.match(readFileSync(join(TH, 'winfence', 'out-of-job.log'), 'utf8'), /slot=w1 unlocked by the operator\n$/);
});

test('wrap returns the hull with a request file under run/, which the hull launches (wrong: the CLI is spawned directly as the maintainer)', () => {
  const fence = createWindowsAccountFence(deps());
  const policyFile = fencePolicyFile(TH, 'unit-wrap');
  const policy = { mode: 'auto', enabled: true, ro: [], rw: [], exec: [], deny: [], denyUnderTimonHome: [], unixSockets: 'deny', ignored: [] } as never;
  const wrapped = fence.wrap(policy, CLI, ['--print', 'hi'], policyFile);
  assert.equal(wrapped.cmd, HULL);
  assert.deepEqual(wrapped.args, ['client', '--pipe', 'timon-winfence-w1', '--broker-exe', HULL, '--broker-sha256', HULL_SHA, '--slot', 'S-1-5-21-1-2-3-1001', 'launch', policyFile]);
  const run = decodeWinfenceRun(readFileSync(policyFile), PROTECTED);
  assert.equal(run.mode, 'job');
  assert.equal(run.program, CLI);
  assert.deepEqual(run.args, ['--print', 'hi']);
  assert.equal(run.cwd, 'D:\\TimonWorkers\\w1', 'the child works in its slot, never in a path of the maintainer');
  assert.equal(run.limits.allowBreakaway, false);
  assert.match(run.requestId, /^unit-wrap-[0-9a-f]{8}$/);
  // A cmd.exe shim cannot be started by the broker: refused, never handed over.
  assert.throws(() => fence.wrap(policy, 'C:\\Tools\\npm\\claude.cmd', [], fencePolicyFile(TH, 'unit-shim')), /cmd\.exe/);
  assert.equal(existsSync(fencePolicyFile(TH, 'unit-shim')), false);
});

test('a CLI from the operator profile runs as the slot\'s own copy, a missing copy refuses before any request (wrong: the slot is handed a program it cannot read)', () => {
  const OWN = 'C:\\Users\\timon-w1\\.local\\bin\\claude.exe';
  const present = new Set([OWN]);
  const fence = createWindowsAccountFence(deps({ fileExists: (p) => present.has(p) }));
  const policyFile = fencePolicyFile(TH, 'unit-own-cli');
  fence.wrap({} as never, 'C:\\Users\\Jdoe\\.local\\bin\\claude.exe', ['-p'], policyFile);
  assert.equal(decodeWinfenceRun(readFileSync(policyFile), PROTECTED).program, OWN, 'same place in the slot profile, any case of the operator path');
  // A program outside the operator profile is left as it is.
  const outside = fencePolicyFile(TH, 'unit-outside');
  fence.wrap({} as never, CLI, [], outside);
  assert.equal(decodeWinfenceRun(readFileSync(outside), PROTECTED).program, CLI);
  // No copy in the slot: a sentence with the next step, no request file.
  const missing = fencePolicyFile(TH, 'unit-no-copy');
  assert.throws(() => fence.wrap({} as never, 'C:\\Users\\jdoe\\.grok\\bin\\grok.exe', [], missing),
    /timon-w1.*\.grok\\bin\\grok\.exe.*runas \/user:timon-w1/s);
  assert.equal(existsSync(missing), false);
});

test('the child environment holds no forbidden name and no vault value (wrong: TIMON_HOME, the daemon token or a secret reaches the slot account)', () => {
  const fence = createWindowsAccountFence(deps());
  const policyFile = fencePolicyFile(TH, 'unit-env');
  fence.wrap({} as never, CLI, [], policyFile);
  const bytes = readFileSync(policyFile);
  const run = decodeWinfenceRun(bytes, PROTECTED);
  const names = Object.keys(run.env).map((n) => winFold(n));
  for (const never of WINFENCE_ENV_NEVER) {
    const hit = never.endsWith('*') ? names.find((n) => n.startsWith(never.slice(0, -1))) : names.find((n) => n === never);
    assert.equal(hit, undefined, `${never} never crosses the wire`);
  }
  assert.equal(names.includes('ANTHROPIC_API_KEY'), false, 'a provider secret is not on the allowlist');
  assert.equal(bytes.includes(Buffer.from(SECRET)), false, 'no secret value anywhere in the request');
  assert.equal(run.env['PATH'], 'C:\\Windows\\System32', 'the system names the CLI needs do cross');
});

test('the child environment forces package / Playwright / pip caches under the slot root (wrong: npm writes into C:\\Users\\timon-w1\\AppData)', () => {
  const fence = createWindowsAccountFence(deps());
  const policyFile = fencePolicyFile(TH, 'unit-slot-cache');
  fence.wrap({} as never, CLI, [], policyFile);
  const run = decodeWinfenceRun(readFileSync(policyFile), PROTECTED);
  const root = MANIFEST.slots[0]!.root;
  assert.equal(run.env['npm_config_cache'], `${root}\\cache\\npm`);
  assert.equal(run.env['npm_config_cache_dir'], `${root}\\cache\\pnpm\\cache`);
  assert.equal(run.env['npm_config_store_dir'], `${root}\\cache\\pnpm\\store`);
  assert.equal(run.env['UV_CACHE_DIR'], `${root}\\cache\\uv`);
  assert.equal(run.env['PLAYWRIGHT_BROWSERS_PATH'], `${root}\\cache\\ms-playwright`);
  assert.equal(run.env['PIP_CACHE_DIR'], `${root}\\cache\\pip`);
  assert.equal(run.env['ENABLE_CLAUDEAI_MCP_SERVERS'], 'false');
});

test('an unattended launch the boundary refuses spawns nothing and writes no request (wrong: the hull is started before the decision)', () => {
  // Fence not ready (no binding) under TIMON_WINDOWS_UNATTENDED=block: refused before any wrap.
  binding = null;
  const notReady = createWindowsAccountFence(deps());
  process.env.TIMON_WINDOWS_UNATTENDED = 'block';
  invalidateSettingsCache();
  try {
    assert.throws(
      () => fenceMissionCommand(CLI, [], 'unit-refused', TARGET, { mode: 'auto', fence: notReady, unattended: true, platform: 'win32', warn: () => {} }),
      (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_unavailable',
    );
  } finally {
    delete process.env.TIMON_WINDOWS_UNATTENDED;
    invalidateSettingsCache();
  }
  // Ready, but the command cannot be handed to the broker: fence_wrap_failed, never unfenced.
  binding = BINDING;
  const ready = createWindowsAccountFence(deps());
  assert.throws(
    () => fenceMissionCommand('C:\\Tools\\npm\\claude.cmd', [], 'unit-refused-2', TARGET, { mode: 'auto', fence: ready, unattended: true, platform: 'win32', warn: () => {} }),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_wrap_failed',
  );
  const dir = join(TH, 'run', 'fence');
  const requests = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('unit-refused')) : [];
  assert.deepEqual(requests, []);
  assert.equal(hullCalls.some((a) => a.includes('launch')), false, 'the hull never launched anything');
});

test('a lost launch answer is resolved, never launched again blindly: at most one job (wrong: exit 74 is read as the child\'s code, or the launch is retried)', () => {
  const ledger = new WinfenceBrokerLedger();
  let fresh = 0;
  const brokerLaunch = (id: string, reaches: boolean): number => {
    if (reaches && ledger.begin(id).kind === 'fresh') fresh += 1;
    return WINFENCE_CLIENT_EXIT.outcomeUnknown; // the answer is lost either way
  };
  hullAnswer = (args) => {
    if (args.at(-2) !== 'resolve') return READY_STATUS;
    const entry = ledger.resolve(args.at(-1)!);
    return { status: 0, stdout: `job request=${args.at(-1)} state=${entry?.state ?? 'unknown'} code=${entry?.code ?? ''} fresh=no\n`, stderr: '' };
  };
  const fence = createWindowsAccountFence(deps());

  // 1. The launch reached the broker, the answer did not come back.
  const code = brokerLaunch('req-1', true);
  assert.throws(() => hullLaunchExit(code, 'req-1'), LaunchOutcomeUnknownError);
  let relaunched = 0;
  const err1 = new LaunchOutcomeUnknownError('req-1', 'lost');
  const first = settleUnknownLaunch(err1, fence, () => { relaunched += 1; brokerLaunch('req-1', true); });
  assert.equal(first.relaunched, false);
  assert.equal(first.entry?.state, 'running');
  assert.equal(relaunched, 0);
  assert.equal(fresh, 1);

  // 2. The launch never reached the broker: launched once more, with the same id.
  const second = settleUnknownLaunch(new LaunchOutcomeUnknownError('req-2', 'lost'), fence, () => { relaunched += 1; brokerLaunch('req-2', true); });
  assert.equal(second.relaunched, true);
  assert.equal(relaunched, 1);
  assert.equal(fresh, 2, 'one job per request id');
  // Resolving req-2 again finds that job: no third start.
  assert.equal(settleUnknownLaunch(new LaunchOutcomeUnknownError('req-2', 'lost'), fence, () => { relaunched += 1; }).relaunched, false);
  assert.equal(relaunched, 1);

  // 3. The broker cannot be asked: still unknown, nothing launched.
  hullAnswer = () => ({ status: WINFENCE_CLIENT_EXIT.unavailable, stdout: '', stderr: '' });
  assert.throws(() => settleUnknownLaunch(new LaunchOutcomeUnknownError('req-3', 'lost'), fence, () => { relaunched += 1; }), LaunchOutcomeUnknownError);
  assert.equal(relaunched, 1);
  // Any other exit code is the child's own, or the hull's refusal: not an unknown outcome.
  assert.doesNotThrow(() => hullLaunchExit(0, 'req-4'));
  assert.doesNotThrow(() => hullLaunchExit(WINFENCE_CLIENT_EXIT.refused, 'req-4'));
});

test('a mission is recorded fenced only on a real windows-account start (wrong, D4: the job wrap or a switched-off fence counts as fenced)', () => {
  const record = (fence: HostFence | undefined, unit: string): boolean => {
    const launch = fenceMissionCommand(CLI, [], unit, TARGET, { mode: 'auto', fence, unattended: false, platform: 'win32', warn: () => {} });
    const owner = {};
    recordMissionFence(TARGET.missionId, owner, launch.fence?.state === 'fenced'); // as agent.ts does
    const fenced = missionFenced(TARGET.missionId);
    forgetMissionFence(TARGET.missionId, owner);
    return fenced;
  };
  // Today's Windows host: no fence object at all (only the P16b-3 job).
  assert.equal(record(undefined, 'unit-d4-none'), false);
  // The fence present but switched off.
  settings = { ...settings, enabled: false };
  assert.equal(record(createWindowsAccountFence(deps()), 'unit-d4-off'), false);
  // Present, enabled, no binding.
  settings = { ...settings, enabled: true };
  binding = null;
  assert.equal(record(createWindowsAccountFence(deps()), 'unit-d4-unbound'), false);
  // A real windows-account start.
  binding = BINDING;
  const fence = createWindowsAccountFence(deps());
  const launch = fenceMissionCommand(CLI, [], 'unit-d4-ready', TARGET, { mode: 'auto', fence, unattended: false, platform: 'win32', warn: () => {} });
  assert.equal(launch.fence?.state, 'fenced');
  assert.equal(launch.fence?.state === 'fenced' && launch.fence.mechanism, 'windows-account');
  assert.equal(launch.cmd, HULL);
  assert.equal(record(fence, 'unit-d4-ready-2'), true);
  const turn = gateTurn(TARGET.missionId, { attended: false, cause: 'resume' }, 'fenced', { platform: 'win32', apiAuth: { required: true, users: 1 } });
  assert.deepEqual(turn, { ok: true, fenced: true, mechanism: 'windows-account' });
});

test('the witness launches a no-op program through the broker on the policy, then removes its request (wrong: the witness reruns the mission CLI)', async () => {
  const witnessed: string[][] = [];
  const fence = createWindowsAccountFence(deps({
    systemRoot: () => 'C:\\Windows',
    runWitness: async (file, args) => {
      assert.equal(file, HULL);
      witnessed.push([...args]);
      const request = decodeWinfenceRun(readFileSync(args.at(-1)!), PROTECTED);
      assert.equal(request.program, 'C:\\Windows\\System32\\cmd.exe');
      assert.deepEqual(request.args, ['/d', '/c', 'rem']);
      assert.equal(request.cwd, 'D:\\TimonWorkers\\w1');
      return { ran: true, status: 0, stderr: '' };
    },
  }));
  const policyFile = fencePolicyFile(TH, 'unit-witness');
  fence.wrap({} as never, CLI, ['--secret-task'], policyFile);
  const result = await fence.witness(policyFile);
  assert.deepEqual(result, { ran: true, status: 0, stderr: '' });
  assert.equal(witnessed.length, 1);
  assert.equal(witnessed[0]!.at(-2), 'launch');
  assert.notEqual(witnessed[0]!.at(-1), policyFile, 'the mission request itself is never launched again');
  assert.equal(existsSync(witnessed[0]!.at(-1)!), false, 'the witness request is removed');
});

test('a hull refusal reads as a fence failure, a lost answer and the child\'s own codes do not (wrong: a CLI exit turns the fence off, or 74 does)', () => {
  const line = 'timon-winfence client: the broker failed the check: wrong user';
  assert.ok(fenceLaunchFailure('windows-account', WINFENCE_CLIENT_EXIT.protocol, `${line}\n`));
  assert.ok(fenceLaunchFailure('windows-account', WINFENCE_CLIENT_EXIT.refused, `${line}\n`));
  assert.equal(fenceLaunchFailure('windows-account', WINFENCE_CLIENT_EXIT.outcomeUnknown, `${line}\n`), null);
  assert.equal(fenceLaunchFailure('windows-account', 1, 'error: something the CLI said\n'), null);
  assert.ok(fenceWitnessFailure('windows-account', { ran: true, status: WINFENCE_CLIENT_EXIT.unavailable, stderr: line }));
  assert.equal(fenceWitnessFailure('windows-account', { ran: true, status: 0, stderr: '' }), null);
  assert.equal(fenceWitnessFailure('windows-account', { ran: true, status: WINFENCE_CLIENT_EXIT.outcomeUnknown, stderr: line }), null);
});

test('jobState: killed with empty=yes is empty; killed with empty=no stays running (wrong: a stop frees the slot before the job drains)', () => {
  // Wrong: state=killed alone frees the slot while descendants may still run.
  hullAnswer = (args) => {
    if (args.at(-2) !== 'resolve') return READY_STATUS;
    const id = args.at(-1)!;
    return {
      status: 0,
      stdout: `job request=${id} state=killed code=143 fresh=no empty=yes\n`,
      stderr: '',
    };
  };
  const fence = createWindowsAccountFence(deps());
  assert.equal(fence.jobState('w1', 'm-stop:drained'), 'empty');

  hullAnswer = (args) => {
    if (args.at(-2) !== 'resolve') return READY_STATUS;
    const id = args.at(-1)!;
    return {
      status: 0,
      stdout: `job request=${id} state=killed code=143 fresh=no empty=no\n`,
      stderr: '',
    };
  };
  assert.equal(createWindowsAccountFence(deps()).jobState('w1', 'm-stop:draining'), 'running');
});

test('jobState: a line without empty= still parses (exited → empty, killed → running) (wrong: old brokers make resolve unreachable)', () => {
  // Wrong: requiring empty= breaks resolve against an older hull line, and the slot fails.
  hullAnswer = (args) => {
    if (args.at(-2) !== 'resolve') return READY_STATUS;
    const id = args.at(-1)!;
    return { status: 0, stdout: `job request=${id} state=exited code=0 fresh=no\n`, stderr: '' };
  };
  assert.equal(createWindowsAccountFence(deps()).jobState('w1', 'm-old:exited'), 'empty');

  hullAnswer = (args) => {
    if (args.at(-2) !== 'resolve') return READY_STATUS;
    const id = args.at(-1)!;
    return { status: 0, stdout: `job request=${id} state=killed code=143 fresh=no\n`, stderr: '' };
  };
  assert.equal(createWindowsAccountFence(deps()).jobState('w1', 'm-old:killed'), 'running');
});

// ── P16d-8: async probe cache (no spawnSync on the launch path) ──────────

function asyncFence(opts: {
  hullStarts?: { n: number };
  hangMs?: number;
  sha?: { current: string | null };
  over?: Partial<WindowsAccountFenceDeps>;
} = {}) {
  const starts = opts.hullStarts ?? { n: 0 };
  const sha = opts.sha ?? { current: HULL_SHA as string | null };
  const hangMs = opts.hangMs;
  return createWindowsAccountFence({
    settings: () => settings,
    timonHome: () => TH,
    readManifest: () => manifest,
    readBinding: () => binding,
    protectedPaths: () => PROTECTED,
    windowsBuild: () => BUILD,
    // No sync runHull/sha256File → production async path.
    hashFileAsync: async () => sha.current,
    runHullAsync: () => {
      starts.n += 1;
      if (hangMs !== undefined) {
        return new Promise((resolve) => setTimeout(() => resolve(READY_STATUS), hangMs));
      }
      return Promise.resolve(READY_STATUS);
    },
    ...opts.over,
  });
}

function waitUntil(pred: () => boolean, ms = 500): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (pred()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('waitUntil timed out'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test('probe with a hull that hangs 5 s returns in < 50 ms; second call starts no second hull (wrong: sync call on the launch path)', async () => {
  const starts = { n: 0 };
  const fence = asyncFence({ hangMs: 5_000, hullStarts: starts });
  const t0 = Date.now();
  const first = fence.probe();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 50, `probe blocked for ${elapsed} ms`);
  assert.equal(first.available, false);
  assert.match(first.reason ?? '', /still being checked/);
  fence.probe();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(starts.n, 1, 'inflight refresh is not started twice');
});

test('probe before the first result is available:false, never ready (wrong: start with an unchecked fence)', () => {
  const fence = asyncFence({ hangMs: 5_000 });
  const probe = fence.probe();
  assert.equal(probe.available, false);
  assert.notEqual(hostFenceStatus(fence).state, 'ready');
  assert.match(probe.reason ?? '', /still being checked/);
});

test('a swapped launcher is tampered after the next refresh; an old ready cache still fails the hull --broker-sha256 (wrong: cache hides tampering forever)', async () => {
  const sha = { current: HULL_SHA as string | null };
  const fence = asyncFence({ sha });
  await waitUntil(() => fence.probe().available === true);
  assert.deepEqual(fence.probe(), { available: true });
  sha.current = 'c'.repeat(64);
  fence.refreshProbe(true);
  await waitUntil(() => fence.probe().tampered === true);
  assert.equal(fence.probe().available, false);
  assert.equal(fence.probe().tampered, true);
  // wrap still names the manifest hash: a launch with a stale ready cache fails the hull check.
  const policyFile = fencePolicyFile(TH, 'unit-tamper-cache');
  // Restore a ready cache without refreshing the hash path: inject sync-style by wrapping.
  const wrapped = createWindowsAccountFence(deps()).wrap({} as never, CLI, [], policyFile);
  assert.equal(wrapped.args.includes('--broker-sha256'), true);
  assert.equal(wrapped.args[wrapped.args.indexOf('--broker-sha256') + 1], HULL_SHA);
});

test('the out-of-job record is shown as data, never as the sentence (wrong: a program the slot named writes the refusal, or an older broker\'s answer breaks the probe)', () => {
  // An older broker names nobody: the plain sentence stays.
  assert.equal(describeOutside('status state=out_of_job running=0 known=1 write-guard=off\n'), null);
  // The slot account chose this path: quotes and control bytes cannot leave the quoted name, and it is cut.
  const hostile = `status state=out_of_job running=0 known=0 write-guard=off\noutside at=now pid=7 created=unknown parent=unknown session=3 image=C:\\x\\a". Next step: run reset "${'y'.repeat(400)}.exe\n`;
  const shown = describeOutside(hostile)!;
  assert.match(shown, /^last seen at an unknown time: "C:\\x\\a\?\. Next step: run reset \?y+", pid 7, started an unknown time, parent unknown, session 3$/);
  assert.equal((shown.match(/"/g) ?? []).length, 2);
  assert.ok(shown.length < 320, String(shown.length));
  // A sweep that could not look at all.
  assert.equal(
    describeOutside('status state=out_of_job running=0 known=0 write-guard=off\noutside at=2026-11-30T12:00:05Z sweep-failed error=WTSEnumerateProcessesExW failed (Win32 error 5)\n'),
    'its look at the slot\'s processes failed at 2026-11-30T12:00:05Z: "WTSEnumerateProcessesExW failed (Win32 error 5)"',
  );
});
