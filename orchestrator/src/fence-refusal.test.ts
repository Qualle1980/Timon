/**
 * A refusal of the mission fence, named: what a launch hands its CLI, what the
 * policy refuses of it, and what a bounced turn's output says it was refused.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { config } from './config/load.js';
import { resolveFence, systemWritableFolders, type FencePolicy } from './host/isolation.js';
import {
  fencePreflight, fenceRefusal, fenceRefusalInOutput, fenceRefusalMessage, fenceSuspicionMessage, isWindowsSlotBrokerPath, launchFenceNeeds,
  pathlessRefusalIn, toolResultTexts,
} from './fence-refusal.js';

const ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-fence-refusal-')));
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));
const HOME = join(ROOT, 'home');
const TH = join(HOME, '.timon');
const MISSION = '11111111-2222-3333-4444-555555555555';
const SCRATCH = join(TH, 'provider-runs', 'provider-codex', MISSION);
const PROJECT = join(HOME, 'project');
for (const dir of [SCRATCH, join(TH, 'run'), join(TH, 'tmp', 'missions', MISSION), join(HOME, '.ssh'), PROJECT]) mkdirSync(dir, { recursive: true });
writeFileSync(join(TH, 'daemon-token'), '');
writeFileSync(join(SCRATCH, 'config.toml'), '');

// The fence exists on Linux and macOS only: a Windows path escapes its backslashes in a JSON value, and a CLI's refusal names a POSIX path.
const POSIX_ONLY = { skip: process.platform === 'win32' && 'the fence exists on Linux and macOS only' };

/** The policy without the system folders every program writes to: this suite's homes sit in one of them. */
function policy(target: Partial<Parameters<typeof resolveFence>[1]> = {}): FencePolicy {
  const cfg = config();
  const system = systemWritableFolders('linux');
  const resolved = resolveFence({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, filesystem: 'auto' } } }, {
    timonHome: TH, home: HOME, platform: 'linux', cwd: PROJECT, missionId: MISSION, providerPlugin: 'provider-codex', backend: 'codex', ...target,
  });
  return { ...resolved, rw: resolved.rw.filter((path) => !system.includes(path)) };
}

test('the needs of a launch: Timon home paths of its arguments, environment and folder, state folders written', POSIX_ONLY, () => {
  const needs = launchFenceNeeds({
    cmd: '/usr/bin/codex',
    args: ['exec', '-c', `model_instructions_file="${join(SCRATCH, 'system-prompt.md')}"`, '--json', JSON.stringify({ path: join(TH, 'skills', 'x') }), '/elsewhere/file'],
    env: { CODEX_HOME: SCRATCH, TIMON_HOME: TH, PATH: `/usr/bin:${join(TH, 'bin')}` },
    cwd: PROJECT,
    workspace: 'rw',
  }, TH);
  const by = Object.fromEntries(needs.map((need) => [need.path, need.access]));
  assert.equal(by[join(SCRATCH, 'system-prompt.md')], 'read');
  assert.equal(by[join(TH, 'skills', 'x')], 'read', 'a path inside a JSON value');
  assert.equal(by[SCRATCH], 'write', 'a *_HOME variable names a folder the CLI writes');
  assert.equal(by[join(TH, 'bin')], 'read', 'each entry of a PATH-like value');
  assert.equal(by[TH], undefined, 'the Timon home itself is never a need');
  assert.equal(by['/elsewhere/file'], undefined, 'outside the Timon home: the fence reads the system anyway');
  assert.equal(by[PROJECT], undefined);
});

test('a path inside a permission rule is a pattern the CLI matches, never a file it reads', POSIX_ONLY, () => {
  const secrets = join(TH, 'secrets.env');
  const banned = [`Read(${secrets})`, `Read(${secrets}*)`, `Edit(/${join(TH, 'timon.config.json')})`, `Bash(cat ${join(TH, 'daemon-token')}:*)`, 'mcp__timon__agent_delete'];
  const launch = (args: string[]) => launchFenceNeeds({ args, workspace: 'rw' }, TH);
  // The launch of the tester's agent (macOS, 0.1.12): its bans were read as needs, and every launch was cancelled.
  assert.deepEqual(launch(['-p', '--disallowedTools', banned.join(',')]), []);
  assert.deepEqual(launch([`--disallowedTools=${banned.join(' ')}`]), []);
  assert.deepEqual(launch(['--settings', JSON.stringify({ permissions: { deny: banned } })]), [], 'a rule of a JSON configuration');
  assert.equal(fencePreflight(policy(), launch(['--disallowedTools', banned.join(',')])), null);
  // The rest is still checked: a bare path, one beside the rules, one in code that only looks like a call.
  const bare = launch(['--disallowedTools', `Read(${secrets})`, secrets]);
  assert.deepEqual(bare.map((need) => need.path), [secrets]);
  assert.equal(fencePreflight(policy(), bare)?.path, secrets, 'a path the CLI is told to read is refused at launch');
  assert.deepEqual(launch([`Read(${secrets}) ${join(TH, 'run', 'a')}`]).map((need) => need.path), [join(TH, 'run', 'a')], 'after a closed rule');
  assert.deepEqual(launch([`require("${join(TH, 'run', 'b')}")`]).map((need) => need.path), [join(TH, 'run', 'b')], 'a quoted call');
  assert.deepEqual(launch([`(${join(TH, 'run', 'c')})`]).map((need) => need.path), [join(TH, 'run', 'c')], 'a parenthesis with no tool name');
  assert.deepEqual(launch([`x/Read(${join(TH, 'run', 'd')})`]).map((need) => need.path), [join(TH, 'run', 'd')], 'a name glued to a path');
  assert.deepEqual(launch([`Read(${join(TH, 'run', 'e')}`]).map((need) => need.path), [join(TH, 'run', 'e')], 'a rule never closed');
  const env = launchFenceNeeds({ args: [], env: { CODEX_HOME: SCRATCH }, cwd: join(TH, 'run'), workspace: 'rw' }, TH);
  assert.deepEqual(env.map((need) => need.path).sort(), [join(TH, 'run'), SCRATCH].sort(), 'the environment and the working folder');
});

test('the preflight passes a launch whose folders the fence opens', () => {
  const needs = launchFenceNeeds({ args: [], env: { CODEX_HOME: SCRATCH, TMPDIR: join(TH, 'tmp', 'missions', MISSION) }, workspace: 'rw' }, TH);
  assert.equal(needs.length, 2);
  assert.equal(fencePreflight(policy(), needs), null);
});

test('the preflight names a refused path, and why the fence dropped its own grant', () => {
  const refused = fencePreflight(policy(), launchFenceNeeds({ args: ['--config', join(TH, 'run', 'x.toml')], workspace: 'rw' }, TH));
  assert.equal(refused?.path, join(TH, 'run', 'x.toml'));
  assert.equal(refused?.access, 'read');
  // A mission folder that was not made before the fence was computed: a silent hole until now.
  const other = '99999999-2222-3333-4444-555555555555';
  const missing = join(TH, 'provider-runs', 'provider-codex', other);
  const dropped = fencePreflight(policy({ missionId: other }), launchFenceNeeds({ args: [], env: { CODEX_HOME: missing }, workspace: 'rw' }, TH));
  assert.equal(dropped?.path, missing);
  assert.equal(dropped?.access, 'write');
  assert.match(dropped?.dropped ?? '', /does not resolve to an existing file or folder/);
});

test('a refusal in a CLI\'s output is the fence\'s only when the policy refuses it and the OS would not', POSIX_ONLY, () => {
  const p = policy();
  const yes = () => true;
  const token = join(TH, 'daemon-token');
  assert.deepEqual(fenceRefusalInOutput(`Error: EACCES: permission denied, open '${token}'`, p, { osAllows: yes }), { path: token, access: 'read' });
  const dotfile = join(HOME, '.gitconfig');
  assert.deepEqual(fenceRefusalInOutput(`fatal: could not lock config file ${dotfile}: Operation not permitted`, p, { osAllows: yes }), { path: dotfile, access: 'write' });
  assert.equal(fenceRefusalInOutput(`EACCES: permission denied, mkdir '/usr/lib/x'`, p, { osAllows: () => false }), null, 'the OS refuses it anyway');
  assert.equal(fenceRefusalInOutput('Error: Operation not permitted (os error 1)', p, { osAllows: yes }), null, 'no path, nothing guessed');
  assert.equal(fenceRefusalInOutput(`wrote ${token}`, p, { osAllows: yes }), null, 'no refusal words');
  assert.equal(fenceRefusalInOutput(`permission denied: ${join(PROJECT, 'a')}`, p, { osAllows: yes }), null, 'the fence opens the working folder');
});

/** A policy that refuses every path: enough to assert mapping without a real Windows fence. */
function refusingAll(): FencePolicy {
  return {
    mode: 'auto',
    enabled: true,
    ro: [],
    rw: [],
    exec: [],
    deny: [],
    denyUnderTimonHome: [],
    unixSockets: 'deny',
    ignored: [],
  };
}

test('on Windows, Git Bash MSYS drive paths map to the drive letter; other POSIX roots are skipped', () => {
  const p = refusingAll();
  const yes = () => true;
  // Identity realpath: the mapped path need not exist on this host.
  const realpath = (path: string) => path;
  const win = { platform: 'win32' as const, osAllows: yes, realpath };
  assert.deepEqual(
    fenceRefusalInOutput('Error: EACCES: permission denied, open \'/w/wg/x\'', p, win),
    { path: 'W:\\wg\\x', access: 'read' },
    'Git Bash /w/wg/x is the W: drive',
  );
  assert.equal(
    fenceRefusalInOutput('permission denied: /tmp/x', p, win),
    null,
    '/tmp has no drive letter: resolving it would invent C:\\tmp',
  );
  assert.deepEqual(
    fenceRefusalInOutput('Operation not permitted: /cygdrive/d/a', p, win),
    { path: 'D:\\a', access: 'read' },
    'Cygwin /cygdrive/d/a is D:\\a',
  );
  assert.deepEqual(
    fenceRefusalInOutput('permission denied, open \'/mnt/c/Users/x\'', p, win),
    { path: 'C:\\Users\\x', access: 'read' },
    'WSL /mnt/c/… is the C: drive',
  );
  assert.equal(
    fenceRefusalInOutput('permission denied: /timon-live-home/worktrees/x', p, win),
    null,
    'a rootless POSIX path must not resolve against the current drive',
  );
});

test('on Linux, /w/wg stays a POSIX path the policy can refuse', () => {
  const p = refusingAll();
  const yes = () => true;
  const realpath = (path: string) => path;
  assert.deepEqual(
    fenceRefusalInOutput('Error: EACCES: permission denied, open \'/w/wg\'', p, { platform: 'linux', osAllows: yes, realpath }),
    { path: '/w/wg', access: 'read' },
    'Linux keeps /w/wg as a real absolute path',
  );
});

test('the structured refusal: Timon home and credentials are never grantable, the rest is', () => {
  const p = policy();
  const base = { stage: 'run' as const, policy: p, mechanism: 'seatbelt' as const, missionId: MISSION, agent: 'a', backend: 'codex', timonHome: TH, home: HOME };
  const inHome = fenceRefusal({ ...base, path: join(TH, 'daemon-token'), access: 'read' });
  assert.equal(inHome.timonHome, true);
  assert.equal(inHome.grantable, false);
  assert.equal(inHome.workerSlot, false);
  assert.equal(inHome.display, join('~', '.timon', 'daemon-token'));
  // Met by a turn while running (`timon doctor --report` in a mission): the protection working, not a defect.
  assert.equal(inHome.kept, true);
  assert.match(fenceRefusalMessage(inHome), /This is intended/);
  assert.match(fenceRefusalMessage(inHome), /Seatbelt/);
  const configRefusal = fenceRefusal({ ...base, path: join(TH, 'timon.config.json'), access: 'read' });
  assert.equal(configRefusal.kept, true);
  const config = fenceRefusalMessage(configRefusal);
  // The path is shown with the host's separator: `\` on Windows.
  assert.match(config, /read ~[\\/]\.timon[\\/]timon\.config\.json/);
  assert.match(config, /keeps Timon's own files/);
  assert.doesNotMatch(config, /defect of Timon|Off/, 'never offers to turn the fence off');
  assert.equal(fenceRefusal({ ...base, path: join(TH, 'timon.config.json.bak-1'), access: 'read' }).kept, true, 'a copy a prefix catches');
  // The Timon home itself, met while running: kept on purpose (deny lists it), never a defect.
  const homeItself = fenceRefusal({ ...base, path: TH, access: 'read' });
  assert.equal(homeItself.timonHome, true);
  assert.equal(homeItself.kept, true);
  assert.equal(homeItself.grantable, false);
  assert.match(fenceRefusalMessage(homeItself), /This is intended/);
  assert.doesNotMatch(fenceRefusalMessage(homeItself), /defect of Timon|Off/);
  // A hole in the folders the fence reopens, met while running: still a defect of Timon.
  const hole = fenceRefusal({ ...base, path: join(TH, 'provider-runs', 'x', 'y'), access: 'write' });
  assert.equal(hole.timonHome, true);
  assert.equal(hole.kept, false);
  assert.match(fenceRefusalMessage(hole), /defect of Timon/);
  assert.match(fenceRefusalMessage(hole), /Mission isolation to Off/);
  // Handed to the CLI by Timon at launch: a defect, with the workaround, even on an entry kept on purpose.
  for (const path of [join(TH, 'run', 'x.toml'), join(TH, 'secrets.env')]) {
    const atLaunch = fenceRefusalMessage(fenceRefusal({ ...base, stage: 'launch', path, access: 'read' }));
    assert.match(atLaunch, /Mission not started/);
    assert.match(atLaunch, /defect of Timon/);
    assert.match(atLaunch, /Mission isolation to Off/);
  }
  const ssh = fenceRefusal({ ...base, path: join(HOME, '.ssh', 'id_ed25519'), access: 'read' });
  assert.equal(ssh.timonHome, false);
  assert.equal(ssh.grantable, false, 'a credential folder stays closed');
  assert.equal(ssh.kept, false);
  assert.match(fenceRefusalMessage(ssh), /always keeps this folder from missions/);
  const cache = fenceRefusal({ ...base, path: join(HOME, '.cache', 'tool'), access: 'write' });
  assert.equal(cache.grantable, true);
  assert.match(fenceRefusalMessage(cache), /writable exceptions in Settings › System › Security/);
  assert.deepEqual(cache.setting, { category: 'system', tab: 'security' });
});

test('a whole disk or the whole home is too wide: no exception is suggested for it', () => {
  const base = { stage: 'run' as const, policy: policy(), mechanism: 'windows-account' as const, missionId: MISSION, agent: 'a', backend: 'claude', timonHome: TH, home: HOME };
  for (const path of [parse(resolve(PROJECT)).root, HOME]) {
    const refusal = fenceRefusal({ ...base, path, access: 'read' });
    assert.equal(refusal.tooWide, true, path);
    assert.equal(refusal.grantable, false, path);
    const message = fenceRefusalMessage(refusal);
    assert.match(message, /never opened to a mission/);
    assert.match(message, /nothing needs to change/);
    assert.doesNotMatch(message, /exceptions/, 'a disk or home cannot be granted, so none is offered');
  }
  // A folder inside is no longer too wide; under the Windows worker account it is a matter of
  // that account's Windows permissions, which no exception changes (L13-10).
  const inside = fenceRefusal({ ...base, path: join(HOME, '.cache', 'tool'), access: 'write' });
  assert.equal(inside.tooWide, false);
  assert.equal(inside.accountRights, true);
  assert.equal(inside.grantable, false);
});

test('the Windows worker account fence: no exception is offered, its Windows permissions are named (L13-10)', () => {
  const base = { stage: 'run' as const, policy: policy(), missionId: MISSION, agent: 'a', backend: 'claude', timonHome: TH, home: HOME };
  const path = join(HOME, 'Videos', 'clip.mp4');
  const account = fenceRefusal({ ...base, mechanism: 'windows-account', path, access: 'read' });
  assert.equal(account.accountRights, true);
  assert.equal(account.grantable, false, 'an exception would open nothing: the fence never reads it');
  const message = fenceRefusalMessage(account);
  assert.match(message, /its own Windows permissions/);
  assert.match(message, /Properties › Security/);
  assert.doesNotMatch(message, /writable exceptions/);
  // The same folder under another fence still takes an exception.
  const seatbelt = fenceRefusal({ ...base, mechanism: 'seatbelt', path, access: 'read' });
  assert.equal(seatbelt.accountRights, false);
  assert.equal(seatbelt.grantable, true);
  // What stays closed on purpose keeps its own sentence, whatever the fence.
  const ssh = fenceRefusal({ ...base, mechanism: 'windows-account', path: join(HOME, '.ssh', 'id_ed25519'), access: 'read' });
  assert.equal(ssh.accountRights, false);
  assert.match(fenceRefusalMessage(ssh), /always keeps this folder from missions/);
  const home = fenceRefusal({ ...base, mechanism: 'windows-account', path: join(TH, 'daemon-token'), access: 'read' });
  assert.equal(home.accountRights, false);
});

test('a Windows slot broker folder (`<slot>\\in`) is kept on purpose: never a defect nor a grant', () => {
  assert.equal(isWindowsSlotBrokerPath('W:\\w1\\in'), true);
  assert.equal(isWindowsSlotBrokerPath('W:\\w1\\in\\base.bundle'), true);
  assert.equal(isWindowsSlotBrokerPath('W:\\wg\\in'), true);
  assert.equal(isWindowsSlotBrokerPath('W:\\w1\\out'), false, 'out is the mission\'s delivery folder');
  assert.equal(isWindowsSlotBrokerPath('W:\\w1\\repo'), false);
  assert.equal(isWindowsSlotBrokerPath('W:\\w1\\missions\\x\\in'), false, 'per-mission mirrors are not the broker hand-off');
  const p = policy();
  const base = {
    stage: 'run' as const, policy: p, mechanism: 'windows-account' as const,
    missionId: MISSION, agent: 'a', backend: 'codex', timonHome: TH, home: HOME,
  };
  const broker = fenceRefusal({ ...base, path: 'W:\\w1\\in', access: 'read' });
  assert.equal(broker.timonHome, false);
  assert.equal(broker.workerSlot, true);
  assert.equal(broker.kept, true);
  assert.equal(broker.grantable, false);
  const message = fenceRefusalMessage(broker);
  assert.match(message, /Windows worker account/);
  assert.match(message, /This is intended/);
  assert.match(message, /broker's hand-off/);
  assert.doesNotMatch(message, /defect of Timon|Off|writable exceptions/);
  // At launch too: never a defect (unlike a kept Timon-home entry handed to the CLI).
  const atLaunch = fenceRefusalMessage(fenceRefusal({ ...base, stage: 'launch', path: 'W:\\w2\\in\\base.bundle', access: 'write' }));
  assert.match(atLaunch, /This is intended/);
  assert.doesNotMatch(atLaunch, /defect of Timon|Off/);
});

test('the text of each tool result of a normalised user event, as a string or as text blocks', () => {
  const payload = {
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: 'cat: /x: Permission denied' },
        { type: 'text', text: 'not a tool output' },
        { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'one' }, { type: 'image', source: {} }, { type: 'text', text: 'two' }] },
        { type: 'tool_result', tool_use_id: 'c', content: '' },
      ],
    },
  };
  assert.deepEqual(toolResultTexts(payload), ['cat: /x: Permission denied', 'one\ntwo']);
  assert.deepEqual(toolResultTexts(null), []);
  assert.deepEqual(toolResultTexts({ message: { content: 'plain' } }), []);
  assert.equal(toolResultTexts({ message: { content: [{ type: 'tool_result', content: 'x'.repeat(300_000) }] } })[0]?.length, 200_000);
});

test('a refusal naming no path is a suspicion; one naming a path is left to the policy check', () => {
  assert.equal(pathlessRefusalIn('Error: Operation not permitted (os error 1)\n'), 'Error: Operation not permitted (os error 1)');
  assert.equal(pathlessRefusalIn('starting\nfailed: EPERM\n'), 'failed: EPERM');
  assert.equal(pathlessRefusalIn('cat: /home/me/x: Operation not permitted'), null, 'a path: fenceRefusalInOutput decides');
  assert.equal(pathlessRefusalIn("open '/etc/x': os error 1"), null);
  assert.equal(pathlessRefusalIn('all good'), null);
  assert.equal(pathlessRefusalIn(''), null);
  assert.equal(pathlessRefusalIn(`Operation not permitted ${'x'.repeat(400)}`)?.length, 200);
  const message = fenceSuspicionMessage({
    missionId: MISSION, agent: 'a', backend: 'codex', mechanism: 'seatbelt', stage: 'run',
    said: 'Operation not permitted (os error 1)', setting: { category: 'system', tab: 'security' },
  });
  assert.match(message, /the macOS sandbox \(Seatbelt\)/);
  assert.match(message, /Settings › System › Security/);
  assert.match(message, /extra folders/);
});
