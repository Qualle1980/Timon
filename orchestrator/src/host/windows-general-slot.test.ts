/**
 * The General's own Windows account and slot (`host.isolation.windows.generalSlot`, `windows-fence.ts`).
 * A made-up machine with three worker slots and the General's `wg`, a made-up hull and a file system held
 * in a map: no real account, no broker, so these run the same on Linux CI.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TimonConfigSchema } from '../config/schema.js';
import { fencePolicyFile } from '../resources.js';
import { decodeWinfenceRun, normalizeWinPath } from './windows-fence-contract.js';
import { buildReadinessBinding, WindowsFenceManifestSchema, type WindowsFenceManifest } from './windows-fence-manifest.js';
import { createWindowsAccountFence, type HullRun, type WindowsAccountSettings } from './windows-fence.js';
import { SlotLaunchRefusal, type SlotFs } from './windows-slot-files.js';
import { setGeneralMissionHook } from './windows-slot-launch.js';
import { createWindowsSlots } from './windows-slots.js';

const TH = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'winfence-general-'))), '.timon');
mkdirSync(join(TH, 'run', 'fence'), { recursive: true });
const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
// Windows paths only: on Linux CI the temporary home is a POSIX path the Windows path rules cannot place.
const PROTECTED = ['D:\\wt\\main', 'C:\\Users\\ahmad\\.timon'];
const GENERAL = 'aaaaaaaa-0000-4000-8000-00000000000a';
/** Shares the General's first eight characters: only its full id tells it apart. */
const LOOKALIKE = 'aaaaaaaa-1111-4000-8000-00000000000b';
const WORKERS = ['bbbbbbbb-0000-4000-8000-00000000000b', 'cccccccc-0000-4000-8000-00000000000c', 'dddddddd-0000-4000-8000-00000000000d', 'eeeeeeee-0000-4000-8000-00000000000e'];

type Slot = WindowsFenceManifest['slots'][number];
const slot = (id: Slot['id'], account: string, n: number): Slot => ({
  id, account, sid: `S-1-5-21-1-2-3-100${n}`, root: `W:\\${id}`, profile: `C:\\Users\\${account}`,
  task: { name: `TimonWinfence-${id}`, guid: `{${n}}` }, capabilitySid: `S-1-5-21-1-2-3-100${n}`,
});
const WORKER_SLOTS = [slot('w1', 'timon-w1', 1), slot('w2', 'timon-w2', 2), slot('w3', 'timon-w3', 3)];
const WG = slot('wg', 'timon-general', 4);
const manifestWith = (slots: readonly Slot[]): WindowsFenceManifest => ({
  version: 1, windowsBuild: '26100', group: { name: 'timon-workers', sid: 'S-1-5-21-1-2-3-2000' }, slots: [...slots],
  launcher: { path: HULL, sha256: 'a'.repeat(64) }, policy: { path: 'C:\\Program Files\\Timon\\winfence\\policy', sha256: 'b'.repeat(64) },
  protectedPaths: PROTECTED, acls: [], createdAt: '2026-12-01T00:00:00.000Z',
});
const FULL = manifestWith([...WORKER_SLOTS, WG]);
const SETTINGS: WindowsAccountSettings = { enabled: true, slots: ['w1', 'w2', 'w3'], generalSlot: 'wg', job: true, jobMemoryMb: 4096, maxProcesses: 64 };

/** Folders only, keyed by Windows paths: what `missionHome` makes and `wrap` lists. */
function folders(): SlotFs {
  const dirs = new Map<string, string>();
  const k = (path: string): string => normalizeWinPath(path).toUpperCase();
  return {
    kind: (path) => ([...dirs.keys()].some((d) => d === k(path) || d.startsWith(`${k(path)}\\`)) ? 'dir' : null),
    list: (dir) => [...new Set([...dirs.values()].filter((d) => k(d).startsWith(`${k(dir)}\\`)).map((d) => normalizeWinPath(d).slice(normalizeWinPath(dir).length + 1).split('\\')[0]!))],
    read: (path) => { throw new Error(`ENOENT ${path}`); },
    write: () => {},
    copy: () => {},
    mkdir: (path) => { dirs.set(k(path), normalizeWinPath(path)); },
    remove: (path) => { for (const d of [...dirs.keys()]) if (d === k(path) || d.startsWith(`${k(path)}\\`)) dirs.delete(d); },
  };
}

const READY: HullRun = { status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' };

function machine(manifest: WindowsFenceManifest = FULL, settings: WindowsAccountSettings = SETTINGS) {
  const slots = createWindowsSlots({ settings: () => settings, jobState: () => 'empty' });
  const fence = createWindowsAccountFence({
    settings: () => settings, timonHome: () => TH, readManifest: () => manifest,
    readBinding: () => buildReadinessBinding({ manifest, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-12-01T01:00:00.000Z' }),
    sha256File: () => 'a'.repeat(64), runHull: () => READY,
    env: () => ({ PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\ahmad' }),
    protectedPaths: () => PROTECTED, windowsBuild: () => '26100', fileExists: () => false, slotFs: folders(),
    binDir: () => 'C:\\Program Files\\Timon\\bin', warn: () => {}, slots,
  });
  return { fence, slots };
}

let seq = 0;
const request = (mission: string): string => fencePolicyFile(TH, `timon-mission-${mission.slice(0, 8)}-${(seq += 1).toString(36)}`);
const slotOfWrap = (args: readonly string[]): string => args[args.indexOf('--pipe') + 1]!.replace('timon-winfence-', '');
const phases = (slots: ReturnType<typeof createWindowsSlots>): Record<string, string> =>
  Object.fromEntries(slots.snapshot().slots.map((s) => [s.id, s.phase]));

/** The daemon's answer (`generalStore`): a full id, or the eight characters a request file names. */
const generalIs = (id: string) => (idOrPrefix: string): boolean => id.toLowerCase().startsWith(idOrPrefix.toLowerCase());

afterEach(() => { setGeneralMissionHook(null); });

test('a General mission runs in wg even while w1 is free, its own folder is made there, and wg holds no worker\'s place (wrong: the General takes w1 and its Claude transcripts sit in a worker profile)', () => {
  setGeneralMissionHook(generalIs(GENERAL));
  const { fence, slots } = machine();
  const file = request(GENERAL);
  const wrapped = fence.wrap({} as never, NODE, [], file);
  assert.equal(slotOfWrap(wrapped.args), 'wg');
  assert.equal(wrapped.args[wrapped.args.indexOf('--slot') + 1], WG.sid);
  assert.equal(decodeWinfenceRun(readFileSync(file), PROTECTED).cwd, 'W:\\wg');
  assert.deepEqual(phases(slots), { w1: 'free', w2: 'free', w3: 'free', wg: 'busy' });
  // Three workers stay three: the General's slot is no worker slot to the admission.
  assert.deepEqual(slots.admission(), { ok: true });
  fence.bind(file, { missionId: GENERAL, env: {}, providerEnv: {} });
  fence.release(file);
  assert.equal(phases(slots)['wg'] ?? 'free', 'free');
  // Its own folder (Claude's configuration and transcripts with claudeHome "mission") is made in wg too.
  assert.equal(fence.missionHome(GENERAL, 'provider-claude', 'open')!.slot.id, 'wg');
});

test('a mission that only shares the General\'s first characters is refused in wg at bind (wrong: the eight characters of a request file let a worker into the General\'s account)', () => {
  setGeneralMissionHook(generalIs(GENERAL));
  const { fence, slots } = machine();
  const file = request(LOOKALIKE);
  assert.equal(slotOfWrap(fence.wrap({} as never, NODE, [], file).args), 'wg');
  assert.throws(() => fence.bind(file, { missionId: LOOKALIKE, env: {}, providerEnv: {} }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /General's slot wg/.test(err.reason));
  assert.equal(existsSync(file), false, 'no request stays behind');
  assert.equal(phases(slots)['wg'] ?? 'free', 'free');
});

test('without wg in the manifest a General mission is refused with the provisioning step and never falls back to a worker slot (wrong: it quietly takes w1)', () => {
  setGeneralMissionHook(generalIs(GENERAL));
  const { fence, slots } = machine(manifestWith(WORKER_SLOTS));
  const file = request(GENERAL);
  assert.throws(() => fence.wrap({} as never, NODE, [], file),
    (err: unknown) => err instanceof SlotLaunchRefusal && !err.busy && /wg/.test(err.reason) && /provision-winfence\.ps1/.test(err.nextStep));
  assert.equal(existsSync(file), false);
  assert.deepEqual(phases(slots), { w1: 'free', w2: 'free', w3: 'free' });
  assert.throws(() => fence.missionHome(GENERAL, 'provider-claude', 'open'),
    (err: unknown) => err instanceof SlotLaunchRefusal && /provision-winfence\.ps1/.test(err.nextStep));
});

test('an ordinary mission never gets wg, even with w1..w3 taken: it waits as today (wrong: the free General slot becomes a fourth worker slot)', () => {
  setGeneralMissionHook(generalIs(GENERAL));
  const { fence, slots } = machine();
  const taken = WORKERS.slice(0, 3).map((id) => slotOfWrap(fence.wrap({} as never, NODE, [], request(id)).args));
  assert.deepEqual(taken.sort(), ['w1', 'w2', 'w3']);
  const fourth = request(WORKERS[3]!);
  assert.throws(() => fence.wrap({} as never, NODE, [], fourth),
    (err: unknown) => err instanceof SlotLaunchRefusal && err.busy && /All 3 Windows worker slot/.test(err.reason));
  assert.equal(existsSync(fourth), false);
  assert.equal(phases(slots)['wg'] ?? 'free', 'free');
  assert.notEqual(fence.missionHome(WORKERS[3]!, 'provider-grok', 'open')!.slot.id, 'wg');
  // The General still finds its own slot free.
  assert.equal(slotOfWrap(fence.wrap({} as never, NODE, [], request(GENERAL)).args), 'wg');
});

test('without generalSlot the General runs in a worker slot as before, and nobody runs in a provisioned wg (wrong: the setting is assumed, or wg joins the worker pool)', () => {
  setGeneralMissionHook(generalIs(GENERAL));
  const settings: WindowsAccountSettings = { ...SETTINGS, generalSlot: undefined };
  const { fence, slots } = machine(FULL, settings);
  assert.equal(slotOfWrap(fence.wrap({} as never, NODE, [], request(GENERAL)).args), 'w1');
  assert.equal(slotOfWrap(fence.wrap({} as never, NODE, [], request(WORKERS[0]!)).args), 'w2');
  assert.equal(phases(slots)['wg'] ?? 'free', 'free');
});

test('the config takes generalSlot "wg" only, and the manifest a slot wg but no unknown id (wrong: a typo names a worker slot, or any id parses)', () => {
  const windows = (extra: Record<string, unknown>) => TimonConfigSchema.safeParse({ host: { isolation: { windows: extra } } });
  assert.equal(windows({ generalSlot: 'wg' }).success, true);
  assert.equal(windows({}).success, true);
  for (const bad of ['w1', 'general', '']) assert.equal(windows({ generalSlot: bad }).success, false, bad);
  assert.equal(windows({ slots: ['w1', 'wg'] }).success, false, 'wg is no worker slot');
  assert.equal(WindowsFenceManifestSchema.safeParse(FULL).success, true);
  assert.equal(WindowsFenceManifestSchema.safeParse(manifestWith([...WORKER_SLOTS, { ...WG, id: 'w4' as never }])).success, false);
});

test('the slot overview names every slot the daemon uses, its phase, and leaves out what it does not use (slot bar)', () => {
  const { fence, slots } = machine(FULL, { ...SETTINGS, slots: ['w1', 'w2'] });
  const grant = slots.acquire('req-general', () => true, ['wg']);
  assert.equal(grant.ok, true);
  const overview = fence.slotOverview();
  assert.ok(overview);
  assert.equal(overview.generalSlot, 'wg');
  const byId = Object.fromEntries(overview.slots.map((s) => [s.id, s]));
  assert.equal(byId.wg?.phase, 'busy', 'wrong variant: the General\'s held slot reads free');
  assert.equal(byId.wg?.inUse, true);
  assert.equal(byId.w1?.phase, 'free');
  assert.equal(byId.w3?.inUse, false, 'wrong variant: a provisioned slot left out of host.isolation.windows.slots shows usable');
  assert.equal(machine(FULL, { ...SETTINGS, enabled: false }).fence.slotOverview(), null, 'wrong variant: an overview with the fence off');
});
