/**
 * P16d-9: a real mission inside its Windows worker slot (`host/windows-slot-files.ts`,
 * `bind()` of the `windows-account` fence). A made-up Windows host: every path
 * of the mission is spelled as a Windows path and the file system is a map, so
 * these run the same on Linux CI. Only the request file is a real one, where
 * the daemon writes it.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LaunchRefusedError } from '../launch-boundary.js';
import { bindFencedLaunch, fenceMissionCommand, fencePolicyFile, type MissionFenceOutcome } from '../resources.js';
import { decodeWinfenceRun, normalizeWinPath } from './windows-fence-contract.js';
import { buildReadinessBinding, type WindowsFenceManifest } from './windows-fence-manifest.js';
import { createWindowsAccountFence, type HullRun, type WindowsAccountSettings } from './windows-fence.js';
import { clearSlotMirrors, slotCanRead, SlotLaunchRefusal, type SlotFs, type SlotReach } from './windows-slot-files.js';
import { runtimeScripts } from './windows-slot-runtime.js';
import { createWindowsSlots } from './windows-slots.js';
import { setSlotLaunchHook } from './windows-slot-launch.js';

/** Where the daemon writes its request files: a real folder of this machine. */
const RUN_HOME = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'winfence-slot-files-'))), '.timon');
mkdirSync(join(RUN_HOME, 'worktrees', 'task-1'), { recursive: true });

// The made-up Windows machine, as the brief measured the real one.
const HOME = 'D:\\timon-live-home';
const CODE = 'D:\\wt\\timon-live5\\orchestrator';
const BIN = `${CODE}\\bin`;
const OPERATOR = 'C:\\Users\\ahmad';
const SLOT_ROOT = 'W:\\w1';
const RUNTIME = 'W:\\runtime';
const SLOT_PROFILE = 'C:\\Users\\timon-w1';
const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const CLAUDE = `${OPERATOR}\\.local\\bin\\claude.exe`;
const MISSION = 'eeeeeeee-0000-4000-8000-000000000009';
const IN = `${SLOT_ROOT}\\missions\\${MISSION}\\in`;
const SCRATCH = `${HOME}\\provider-runs\\provider-claude\\${MISSION}`;
const PROMPT = `${SCRATCH}\\system-prompt.md`;
const MEMORY = `${HOME}\\agents\\jarvis\\memory`;
const TOKEN = 'timon-mission-token-0123456789abcdef';
const PROTECTED = ['D:\\wt\\main', HOME];

const MANIFEST: WindowsFenceManifest = {
  version: 1, windowsBuild: '26100', group: { name: 'timon-fence-deny', sid: 'S-1-5-21-1-2-3-2000' },
  slots: [
    { id: 'w1', account: 'timon-w1', sid: 'S-1-5-21-1-2-3-1001', root: SLOT_ROOT, profile: SLOT_PROFILE, task: { name: 'TimonWinfence-w1', guid: '{1}' }, capabilitySid: 'S-1-5-21-10-20-30-41' },
    { id: 'w2', account: 'timon-w2', sid: 'S-1-5-21-1-2-3-1002', root: 'W:\\w2', profile: 'C:\\Users\\timon-w2', task: { name: 'TimonWinfence-w2', guid: '{2}' }, capabilitySid: 'S-1-5-21-10-20-30-42' },
  ],
  launcher: { path: HULL, sha256: 'a'.repeat(64) }, policy: { path: 'C:\\Program Files\\Timon\\winfence\\policy', sha256: 'b'.repeat(64) },
  protectedPaths: PROTECTED, acls: [], runtime: RUNTIME, createdAt: '2026-11-30T00:00:00.000Z',
};
const OPERATOR_SID = 'S-1-5-21-1-2-3-1000';
/** The runtime folder as provisioning leaves it: SYSTEM and the administrators full, the operator modify, the worker group read and run. */
const RUNTIME_SDDL = `O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;${OPERATOR_SID})(A;OICI;0x1200a9;;;${MANIFEST.group.sid})`;
const BINDING = buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' });
const SETTINGS: WindowsAccountSettings = { enabled: true, slots: ['w1'], job: true, jobMemoryMb: 4096, maxProcesses: 64 };

const key = (path: string): string => normalizeWinPath(path).toUpperCase();

/** A file system held in a map, keyed by Windows paths; `links` are junctions. */
function fakeFs(files: Record<string, string>, links: readonly string[] = []): SlotFs & { files: Map<string, { path: string; data: Buffer }>; has(path: string): boolean; text(path: string): string } {
  const store = new Map<string, { path: string; data: Buffer }>();
  const dirs = new Map<string, string>();
  const linked = new Map(links.map((l) => [key(l), normalizeWinPath(l)]));
  for (const [path, data] of Object.entries(files)) store.set(key(path), { path: normalizeWinPath(path), data: Buffer.from(data) });
  const entries = (): string[] => [...[...store.values()].map((f) => f.path), ...dirs.values(), ...linked.values()];
  const kind: SlotFs['kind'] = (path) => {
    const k = key(path);
    if (linked.has(k)) return 'link';
    if (store.has(k)) return 'file';
    return dirs.has(k) || entries().some((e) => key(e).startsWith(`${k}\\`)) ? 'dir' : null;
  };
  return {
    files: store,
    has: (path) => store.has(key(path)),
    text: (path) => store.get(key(path))!.data.toString('utf8'),
    kind,
    list: (dir) => {
      const k = `${key(dir)}\\`;
      return [...new Set(entries().filter((e) => key(e).startsWith(k)).map((e) => e.slice(k.length).split('\\')[0]!))];
    },
    read: (path) => {
      const file = store.get(key(path));
      if (!file) throw new Error(`ENOENT ${path}`);
      return file.data;
    },
    write: (path, data) => { store.set(key(path), { path: normalizeWinPath(path), data: Buffer.from(data) }); },
    copy: (from, to) => { store.set(key(to), { path: normalizeWinPath(to), data: store.get(key(from))!.data }); },
    mkdir: (path) => { dirs.set(key(path), normalizeWinPath(path)); },
    remove: (path) => {
      const k = key(path);
      for (const map of [store, dirs, linked]) for (const e of [...map.keys()]) if (e === k || e.startsWith(`${k}\\`)) map.delete(e);
    },
  };
}

const MCP_SCRIPTS = ['timon-mcp.mjs', 'timon-mcp-catalog.mjs', 'permission-mcp.mjs', 'mcp-tools-question.mjs'];
const machine = (extra: Record<string, string> = {}, links: readonly string[] = []) => {
  const fs = fakeFs({
  [PROMPT]: 'System prompt witness.',
  ...Object.fromEntries(MCP_SCRIPTS.map((name) => [`${BIN}\\${name}`, `// ${name}`])),
  [`${BIN}\\timon`]: '#!/usr/bin/env node',
  [`${MEMORY}\\notes.md`]: 'memory',
  ...extra,
}, links);
  fs.mkdir(RUNTIME);
  return fs;
};
/** Where the daemon that runs from `binDir` publishes its MCP scripts. */
const published = (fs: SlotFs, binDir = BIN): string => `${RUNTIME}\\${runtimeScripts(binDir, fs).id}`;

const hull = (): HullRun => ({ status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' });

function fenceOn(fs: SlotFs, over: { binDir?: string; warnings?: string[]; slots?: ReturnType<typeof createWindowsSlots>; manifest?: WindowsFenceManifest; sddl?: string | null } = {}) {
  return createWindowsAccountFence({
    settings: () => SETTINGS, timonHome: () => HOME, readManifest: () => over.manifest ?? MANIFEST, readBinding: () => BINDING,
    runtimeAcl: () => (over.sddl === null ? null : { operatorSid: OPERATOR_SID, sddl: over.sddl ?? RUNTIME_SDDL }), pidAlive: () => false,
    sha256File: () => 'a'.repeat(64), runHull: () => hull(),
    env: () => ({ PATH: 'C:\\Windows\\System32;C:\\Program Files\\nodejs', SystemRoot: 'C:\\Windows', USERPROFILE: OPERATOR, TIMON_HOME: HOME }),
    protectedPaths: () => PROTECTED, windowsBuild: () => '26100',
    fileExists: (path) => path.startsWith(SLOT_PROFILE),
    slotFs: fs, binDir: () => over.binDir ?? BIN, warn: (line) => { over.warnings?.push(line); },
    ...(over.slots ? { slots: over.slots } : {}),
  });
}

/** What the daemon spawns a claude mission with (`missionEnv` + the plugin's own variables). */
const launchEnv = (): Record<string, string> => ({
  PATH: 'C:\\Windows\\System32', TIMON_API_TOKEN: TOKEN, TIMON_MISSION_ID: MISSION, TIMON_AGENT: 'jarvis',
  TIMON_API: 'http://localhost:3000', TIMON_ORCH_URL: 'http://localhost:3000', TIMON_PROJECT: 'home',
  TIMON_HOME: HOME, TMPDIR: `${HOME}\\tmp\\m`, OPENAI_API_KEY: 'sk-vault-value', DISABLE_AUTOUPDATER: '1',
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000', BASH_MAX_OUTPUT_LENGTH: '12000', MAX_MCP_OUTPUT_TOKENS: '6000',
});
const CLAUDE_ENV = { CLAUDE_CONFIG_DIR: `${HOME}\\accounts\\claude`, CLAUDE_SECURESTORAGE_CONFIG_DIR: `${HOME}\\accounts\\claude`, CLAUDE_CODE_OAUTH_TOKEN: 'operator-long-lived', MAX_THINKING_TOKENS: '31999' };

const mcpConfig = (extra: Record<string, unknown> = {}): string => JSON.stringify({ mcpServers: {
  timon_ask: { command: 'node', args: [`${BIN}\\permission-mcp.mjs`], env: { TIMON_ORCH_URL: 'http://localhost:3000' } },
  timon: { command: 'node', args: [`${BIN}\\timon-mcp.mjs`], env: { TIMON_ORCH_URL: 'http://localhost:3000', TIMON_HOME: HOME } },
  ...extra,
} });

const reach = (): SlotReach => ({
  slot: MANIFEST.slots[0]!, systemDrive: 'C:', timonHome: HOME, binDir: BIN, runtimeRoot: RUNTIME, runtime: () => `${RUNTIME}\\0123456789abcdef`,
  closed: [OPERATOR, ...PROTECTED, 'W:\\w2', 'C:\\Users\\timon-w2'],
});

let unitSeq = 0;
const request = (): string => fencePolicyFile(RUN_HOME, `slot-files-${(unitSeq += 1)}`);
const sent = (policyFile: string) => decodeWinfenceRun(readFileSync(policyFile), PROTECTED);

test('what a slot account reads: its own folders and the system drive, never a data drive, the Timon home or another profile (wrong: a path it cannot open is handed over as it is)', () => {
  const r = reach();
  for (const open of [`${SLOT_ROOT}\\repo\\a.ts`, `${RUNTIME}\\0123456789abcdef\\timon-mcp.mjs`, `${SLOT_PROFILE}\\.claude\\x`, NODE, 'C:\\Windows\\System32\\cmd.exe', 'c:/program files/git/bin/git.exe']) {
    assert.equal(slotCanRead(open, r), true, open);
  }
  for (const closed of [PROMPT, `${BIN}\\timon-mcp.mjs`, 'D:\\Project-System\\codex\\codex.exe', `${OPERATOR}\\.ssh\\id_ed25519`, 'C:\\Users\\timon-w2\\.claude\\x',
    'W:\\w2\\repo', 'W:\\other', 'E:\\data', 'C:\\Users\\AHMAD_~1\\AppData\\Local\\Temp\\x', `${SLOT_ROOT}\\..\\w2`, 'relative\\path', '\\\\server\\share\\x']) {
    assert.equal(slotCanRead(closed, r), false, closed);
  }
});

test('the files a launch names under the Timon home are copied into the slot and the arguments point at the copies (wrong: the CLI is told to read D:\\timon-live-home and dies on EPERM)', () => {
  const fs = machine({ [`${SLOT_ROOT}\\missions\\old-mission\\in\\system-prompt.md`]: 'left over', [`${SLOT_ROOT}\\missions\\other\\work\\keep.txt`]: 'kept' });
  const warnings: string[] = [];
  const fence = fenceOn(fs, { warnings });
  const policyFile = request();
  fence.wrap({} as never, CLAUDE, ['--append-system-prompt-file', PROMPT, '--verbose', '--add-dir', MEMORY, '--resume', 'session-old'], policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: CLAUDE_ENV });

  const run = sent(policyFile);
  assert.deepEqual(run.args, ['--append-system-prompt-file', `${IN}\\system-prompt.md`, '--verbose', '--resume', 'session-old']);
  assert.equal(fs.text(`${IN}\\system-prompt.md`), 'System prompt witness.');
  assert.equal(fs.text(PROMPT), 'System prompt witness.', 'the original is never changed');
  assert.equal(run.program, `${SLOT_PROFILE}\\.local\\bin\\claude.exe`);
  assert.equal(run.args.some((a) => a.toUpperCase().includes(HOME.toUpperCase())), false, 'no argument names the Timon home any more');
  // A folder the account cannot enter is not opened to the tools: said, never copied (the agent would write into a copy).
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /memory is not opened to this launch/);
  // Whatever an earlier launch left in the slot is swept, another mission's work is not.
  assert.equal(fs.kind(`${SLOT_ROOT}\\missions\\old-mission`), null);
  assert.equal(fs.has(`${SLOT_ROOT}\\missions\\other\\work\\keep.txt`), true);

  // The launch is over: its copies go with the slot.
  fence.release(policyFile);
  assert.equal(fs.kind(`${SLOT_ROOT}\\missions\\${MISSION}`), null);
  assert.equal(fs.has(PROMPT), true);
});

test('a link planted in the slot never steers the daemon\'s copies elsewhere (wrong: the mission folder is a junction and the prompt lands in a folder of the operator)', () => {
  const fs = machine({}, [`${SLOT_ROOT}\\missions`]);
  const fence = fenceOn(fs);
  const policyFile = request();
  fence.wrap({} as never, CLAUDE, ['--append-system-prompt-file', PROMPT], policyFile);
  assert.throws(() => fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {} }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /not a plain folder/.test(err.reason) && err.nextStep.length > 0);
  assert.equal([...fs.files.keys()].some((k) => k.startsWith(key(`${SLOT_ROOT}\\missions\\`))), false, 'nothing was written through the link');
  assert.equal(existsSync(policyFile), false, 'no request stays behind');
  // clearSlotMirrors leaves a link alone too.
  clearSlotMirrors(SLOT_ROOT, fs);
  assert.equal(fs.kind(`${SLOT_ROOT}\\missions`), 'link');
});

test('Timon\'s MCP servers start from the slot and reach the daemon by URL and mission token, without TIMON_HOME (wrong: node is handed a script on D:\\ and a home it cannot read)', () => {
  const fs = machine();
  const warnings: string[] = [];
  const fence = fenceOn(fs, { warnings });
  const policyFile = request();
  const browser = { browser: { command: 'node', args: ['C:\\Program Files\\chrome-mcp\\index.js', '--user-data-dir', `${HOME}\\browser\\home`] }, relay: { type: 'http', url: 'http://127.0.0.1:3000/mcp-relay/r/jarvis', headers: { 'x-timon-relay': 'r' } } };
  fence.wrap({} as never, CLAUDE, ['--mcp-config', mcpConfig(browser), '--permission-prompt-tool', 'mcp__timon_ask__request', '--settings', '{"sandbox":{"enabled":false}}'], policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: CLAUDE_ENV });

  const run = sent(policyFile);
  const config = JSON.parse(run.args[1]!) as { mcpServers: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string }> };
  const set = published(fs);
  assert.deepEqual(config.mcpServers['timon']!.args, [`${set}\\timon-mcp.mjs`]);
  assert.deepEqual(config.mcpServers['timon_ask']!.args, [`${set}\\permission-mcp.mjs`]);
  assert.deepEqual(config.mcpServers['timon']!.env, { TIMON_ORCH_URL: 'http://localhost:3000' }, 'TIMON_HOME is not in the configuration');
  // The scripts import each other: the whole set is published, from the daemon that launches. No other file of `bin`.
  for (const name of MCP_SCRIPTS) assert.equal(fs.text(`${set}\\${name}`), `// ${name}`);
  assert.equal(fs.has(`${set}\\timon`), false);
  // P16d-11: no script of Timon's lies where the slot account writes, so the agent cannot rewrite its permission tool.
  assert.equal([...fs.files.keys()].some((k) => k.startsWith(`${key(SLOT_ROOT)}\\`) && k.endsWith('.MJS')), false, 'no MCP script inside the slot');
  assert.equal(fs.kind(`${IN}\\bin`), null);
  // A server of the user's whose files the slot cannot read is left out and named; the relay on loopback stays.
  assert.equal(config.mcpServers['browser'], undefined);
  assert.equal(config.mcpServers['relay']!.url, 'http://127.0.0.1:3000/mcp-relay/r/jarvis');
  assert.match(warnings.join('\n'), /MCP server "browser" is left out/);
  assert.equal(run.args[5], '{"sandbox":{"enabled":false}}', 'another JSON argument is untouched');

  // The mission's identity and token are in the child's environment, and only there.
  assert.equal(run.env['TIMON_API_TOKEN'], TOKEN);
  assert.equal(run.env['TIMON_MISSION_ID'], MISSION);
  assert.equal(run.env['TIMON_AGENT'], 'jarvis');
  assert.equal(run.env['TIMON_ORCH_URL'], 'http://localhost:3000');
  // B6: the slot commits under its own name, no `git -c` needed and no personal identity.
  assert.match(run.env['GIT_AUTHOR_NAME'] ?? '', /^timon-w\d$/);
  assert.equal(run.env['GIT_AUTHOR_EMAIL'], `${run.env['GIT_AUTHOR_NAME']}@timon.local`);
  assert.equal(run.env['GIT_COMMITTER_NAME'], run.env['GIT_AUTHOR_NAME']);
  assert.equal(run.env['GIT_COMMITTER_EMAIL'], run.env['GIT_AUTHOR_EMAIL']);
  assert.equal(run.env['MAX_THINKING_TOKENS'], '31999', 'the backend\'s own setting crosses');
  // App test 8: the General's context limit was dropped here, and it never compacted at its limit.
  assert.equal(run.env['CLAUDE_CODE_AUTO_COMPACT_WINDOW'], '400000', 'the General\'s context limit crosses the fence');
  // LT8 L8-6: the General's output ceilings cross too, or the slot runs on the CLI defaults.
  assert.equal(run.env['BASH_MAX_OUTPUT_LENGTH'], '12000');
  assert.equal(run.env['MAX_MCP_OUTPUT_TOKENS'], '6000');
  assert.equal(run.env['PATH'], 'C:\\Windows\\System32;C:\\Program Files\\nodejs', 'the system names still come from the daemon');
  // P16d-11: the slot is signed in to the operator's claude.ai account; its connectors are never fetched there.
  assert.equal(run.env['ENABLE_CLAUDEAI_MCP_SERVERS'], 'false');
  for (const never of ['TIMON_HOME', 'TMPDIR', 'OPENAI_API_KEY', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'USERPROFILE']) {
    assert.equal(never in run.env, false, `${never} stays with the operator`);
  }
  assert.equal(JSON.stringify(run).toUpperCase().includes(HOME.toUpperCase()), false, 'the Timon home is named nowhere in the request');
  for (const file of fs.files.values()) assert.equal(file.data.includes(TOKEN), false, `${file.path} holds no token`);
  assert.equal(warnings.join('\n').includes(TOKEN), false, 'the token is in no log line');
});

test('an MCP configuration written as a file is rewritten in its copy, and a daemon moved to another checkout copies its own scripts (wrong: the copy still names the old worktree or holds a token)', () => {
  const live6 = 'D:\\wt\\timon-live6\\orchestrator\\bin';
  const file = `${SCRATCH}\\mcp-config.json`;
  const original = JSON.stringify({ mcpServers: {
    timon: { command: 'node', args: [`${live6}\\timon-mcp.mjs`], env: { TIMON_HOME: HOME, TIMON_API_TOKEN: TOKEN, TIMON_ORCH_URL: 'http://localhost:3010' } },
    notion: { command: 'npx', args: ['-y', 'notion-mcp'], env: { NOTION_KEY: 'user-secret' } },
  } });
  const fs = machine({ [file]: original, [`${live6}\\timon-mcp.mjs`]: '// live6', [`${live6}\\timon-mcp-catalog.mjs`]: '// live6 catalog' });
  const fence = fenceOn(fs, { binDir: live6 });
  const policyFile = request();
  fence.wrap({} as never, CLAUDE, ['--mcp-config', file], policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {} });

  assert.deepEqual(sent(policyFile).args, ['--mcp-config', `${IN}\\mcp-config.json`]);
  const copy = JSON.parse(fs.text(`${IN}\\mcp-config.json`)) as { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> };
  assert.deepEqual(copy.mcpServers['timon'], { command: 'node', args: [`${published(fs, live6)}\\timon-mcp.mjs`], env: { TIMON_ORCH_URL: 'http://localhost:3010' } });
  assert.deepEqual(copy.mcpServers['notion']!.env, { NOTION_KEY: 'user-secret' }, 'the user\'s own server keeps its variables');
  assert.equal(fs.text(`${published(fs, live6)}\\timon-mcp.mjs`), '// live6', 'the scripts of the daemon that launches, not of the checkout provisioning saw');
  assert.equal(fs.text(file), original, 'the original is never changed');
});

test('a backend whose program the slot cannot read is refused before anything is written, to a person too (wrong: codex on D:\\ is started and dies in the broker, or runs as the operator instead)', () => {
  const fs = machine();
  const settings: WindowsAccountSettings = { ...SETTINGS, slots: ['w1', 'w2'] };
  let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
  const slots = createWindowsSlots({ settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder) });
  fence = fenceOn(fs, { slots });
  const codex = 'D:\\Project-System\\codex\\codex.exe';
  const policyFile = request();
  assert.throws(() => fence!.wrap({} as never, codex, ['exec'], policyFile),
    (err: unknown) => err instanceof SlotLaunchRefusal && /cannot run D:\\Project-System\\codex\\codex\.exe/.test(err.reason) && /C:\\Program Files/.test(err.nextStep));
  assert.equal(existsSync(policyFile), false);
  assert.equal(slots.snapshot().slots.every((s) => s.phase === 'free'), true, 'the slot is free again at once');

  // Through the launch boundary: a refusal with its sentence, attended or not; never the unfenced path.
  const target = { timonHome: RUN_HOME, cwd: join(RUN_HOME, 'worktrees', 'task-1'), missionId: MISSION };
  for (const unattended of [false, true]) {
    assert.throws(
      () => fenceMissionCommand(codex, ['exec'], `slot-files-codex-${unattended}`, target, { mode: 'auto', fence: fence!, unattended, platform: 'win32', warn: () => {} }),
      (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_wrap_failed' && /codex\.exe/.test(err.reason) && /Program Files/.test(err.nextStep),
      unattended ? 'unattended' : 'attended',
    );
  }
});

test('a launch the slot cannot serve is refused at bind with a sentence and the slot is freed (wrong: grok starts without its mission home, or a closed path reaches the CLI)', () => {
  const fs = machine({ 'D:\\Projects\\notes\\brief.md': 'brief' });
  const settings: WindowsAccountSettings = { ...SETTINGS, slots: ['w1', 'w2'] };
  let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
  const slots = createWindowsSlots({ settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder) });
  fence = fenceOn(fs, { slots });
  const free = (): boolean => slots.snapshot().slots.every((s) => s.phase === 'free');

  // grok keeps config, rules, sessions and sign-in in one per-mission folder of the Timon home.
  const grokHome = `${HOME}\\provider-runs\\provider-grok\\${MISSION}`;
  const grok = request();
  fence.wrap({} as never, `${OPERATOR}\\.grok\\bin\\grok.exe`, ['--no-auto-update'], grok);
  assert.equal(free(), false);
  assert.throws(() => fence!.bind(grok, { missionId: MISSION, env: launchEnv(), providerEnv: { GROK_HOME: grokHome, HOME: `${grokHome}\\home`, USERPROFILE: `${grokHome}\\home` } }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /GROK_HOME/.test(err.reason) && /claude/.test(err.nextStep));
  assert.equal(existsSync(grok), false, 'no request stays behind');
  assert.equal(free(), true, 'nothing was launched: the slot is free at once');

  // A file outside the Timon home on a data drive cannot be copied: refused, by name.
  const closed = request();
  fence.wrap({} as never, CLAUDE, ['--append-system-prompt-file', 'D:\\Projects\\notes\\brief.md'], closed);
  assert.throws(() => fence!.bind(closed, { missionId: MISSION, env: launchEnv(), providerEnv: {} }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /D:\\Projects\\notes\\brief\.md/.test(err.reason));
  assert.equal(free(), true);

  // Timon's own MCP server on a Node the slot cannot read: the launch is refused, not started without its permission tool.
  const node = request();
  fence.wrap({} as never, CLAUDE, ['--mcp-config', JSON.stringify({ mcpServers: { timon: { command: `${OPERATOR}\\AppData\\Roaming\\nvm\\node.exe`, args: [`${BIN}\\timon-mcp.mjs`] } } })], node);
  assert.throws(() => fence!.bind(node, { missionId: MISSION, env: launchEnv(), providerEnv: {} }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /Timon's MCP server "timon"/.test(err.reason) && /Node\.js machine-wide/.test(err.nextStep));

  // The daemon's side: the refusal is the launch boundary's, recorded and not retried as is.
  const viaDaemon = request();
  fence.wrap({} as never, `${OPERATOR}\\.grok\\bin\\grok.exe`, [], viaDaemon);
  const outcome = { state: 'fenced', mechanism: 'windows-account', policyFile: viaDaemon } as MissionFenceOutcome;
  assert.throws(() => bindFencedLaunch(outcome, { missionId: MISSION, env: launchEnv(), providerEnv: { GROK_HOME: grokHome } }, fence!),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_wrap_failed' && /GROK_HOME/.test(err.reason) && /claude/.test(err.nextStep));
  assert.equal(free(), true);
});

test('P16d-11: without a runtime folder the slots only read, a launch with Timon\'s MCP servers is refused, never served from a copy in the slot (wrong: the scripts are copied where the agent rewrites its own permission tool)', () => {
  const launchWith = (over: Parameters<typeof fenceOn>[1], fs = machine()) => {
    const settings: WindowsAccountSettings = { ...SETTINGS, slots: ['w1', 'w2'] };
    let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
    const slots = createWindowsSlots({ settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder) });
    fence = fenceOn(fs, { ...over, slots });
    const policyFile = request();
    fence.wrap({} as never, CLAUDE, ['--mcp-config', mcpConfig()], policyFile);
    let refusal: SlotLaunchRefusal | null = null;
    try { fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {} }); } catch (err) {
      assert.ok(err instanceof SlotLaunchRefusal, String(err));
      refusal = err;
    }
    return { refusal, fs, policyFile, free: slots.snapshot().slots.every((s) => s.phase === 'free') };
  };
  const noScriptInSlot = (fs: ReturnType<typeof machine>): boolean => ![...fs.files.keys()].some((k) => k.startsWith(`${key(SLOT_ROOT)}\\`) && k.endsWith('.MJS'));

  // A fence provisioned before P16d-11: its manifest names no runtime folder.
  const { runtime: _none, ...old } = MANIFEST;
  const unprovisioned = launchWith({ manifest: old });
  assert.match(unprovisioned.refusal?.reason ?? '', /no protected folder for Timon's MCP servers/);
  assert.match(unprovisioned.refusal?.nextStep ?? '', /move-winfence-slot-root\.ps1/);
  assert.equal(unprovisioned.free, true, 'nothing was launched: the slot is free at once');
  assert.equal(existsSync(unprovisioned.policyFile), false, 'no request stays behind');
  assert.equal(noScriptInSlot(unprovisioned.fs), true);

  // A runtime folder a worker account could change: the worker group may write it.
  const writable = launchWith({ sddl: RUNTIME_SDDL.replace('0x1200a9', '0x1301bf') });
  assert.match(writable.refusal?.reason ?? '', /W:\\runtime.* is not safe to use: S-1-5-21-1-2-3-2000 may change it/);
  // One the slots cannot read: their MCP servers would die the way they did on D:\.
  const unreadable = launchWith({ sddl: RUNTIME_SDDL.replace(`(A;OICI;0x1200a9;;;${MANIFEST.group.sid})`, '') });
  assert.match(unreadable.refusal?.reason ?? '', /the worker accounts have no right to read and run/);
  // Permissions that cannot be read are not assumed right.
  assert.match(launchWith({ sddl: null }).refusal?.reason ?? '', /cannot read the permissions of W:\\runtime/);
  // A folder the daemon cannot write.
  const sealed = machine();
  const write = sealed.write;
  sealed.write = (path, data) => {
    if (key(path).startsWith(key(RUNTIME))) throw new Error('EPERM: operation not permitted');
    write(path, data);
  };
  const unwritable = launchWith({}, sealed);
  assert.match(unwritable.refusal?.reason ?? '', /Timon cannot write its MCP scripts into W:\\runtime\\[0-9a-f]{16} \(EPERM/);
  assert.match(unwritable.refusal?.nextStep ?? '', /right to change W:\\runtime/);
  for (const refused of [writable, unreadable, unwritable]) {
    assert.equal(refused.free, true);
    assert.equal(noScriptInSlot(refused.fs), true);
  }
  // The provisioned folder serves the launch.
  assert.equal(launchWith({}).refusal, null);
});

test('P16d-11: every child of a slot is told not to fetch claude.ai connectors, whatever the daemon or a provider says (wrong: a provider variable or the daemon\'s own environment turns them back on)', () => {
  const fs = machine();
  const fence = createWindowsAccountFence({
    settings: () => SETTINGS, timonHome: () => HOME, readManifest: () => MANIFEST, readBinding: () => BINDING,
    sha256File: () => 'a'.repeat(64), runHull: () => hull(),
    // The operator's own shell says otherwise: the name is not on the allowlist, and the fence's value stands.
    env: () => ({ PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', USERPROFILE: OPERATOR, ENABLE_CLAUDEAI_MCP_SERVERS: 'true' }),
    protectedPaths: () => PROTECTED, windowsBuild: () => '26100', fileExists: (path) => path.startsWith(SLOT_PROFILE),
    slotFs: fs, binDir: () => BIN, warn: () => {},
  });
  const policyFile = request();
  fence.wrap({} as never, CLAUDE, ['--verbose'], policyFile);
  // Before the mission's environment is bound (a witness launch) the variable is there already.
  assert.equal(sent(policyFile).env['ENABLE_CLAUDEAI_MCP_SERVERS'], 'false');
  fence.bind(policyFile, { missionId: MISSION, env: { ...launchEnv(), ENABLE_CLAUDEAI_MCP_SERVERS: 'true' }, providerEnv: { enable_claudeai_mcp_servers: '1', MAX_THINKING_TOKENS: '1' } });
  const env = sent(policyFile).env;
  const named = Object.entries(env).filter(([name]) => name.toUpperCase() === 'ENABLE_CLAUDEAI_MCP_SERVERS');
  assert.deepEqual(named, [['ENABLE_CLAUDEAI_MCP_SERVERS', 'false']]);
  assert.equal(env['MAX_THINKING_TOKENS'], '1');
});

test('P16d-11: a launch that names none of Timon\'s scripts needs no runtime folder (wrong: the acceptance witness, a plain command, is refused on a fence without one)', () => {
  const { runtime: _none, ...old } = MANIFEST;
  const fence = fenceOn(machine(), { manifest: old });
  const policyFile = request();
  fence.wrap({} as never, 'C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'whoami'], policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {} });
  assert.deepEqual(sent(policyFile).args, ['/d', '/c', 'whoami']);
});

test('a worker commits as the project repository identity when the daemon names it (wrong: it commits as timon-w1 and the outbox holds the PR for good, plan test run 07/12/2026)', () => {
  const fence = fenceOn(machine());
  const policyFile = request();
  setSlotLaunchHook(() => ({ gitIdentity: { name: 'Pat Example', email: 'pat@example.invalid' } }));
  try {
    fence.wrap({} as never, 'C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'whoami'], policyFile);
  } finally {
    setSlotLaunchHook(null);
  }
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {} });
  const env = sent(policyFile).env;
  assert.equal(env['GIT_AUTHOR_NAME'], 'Pat Example');
  assert.equal(env['GIT_AUTHOR_EMAIL'], 'pat@example.invalid');
  assert.equal(env['GIT_COMMITTER_NAME'], 'Pat Example');
  assert.equal(env['GIT_COMMITTER_EMAIL'], 'pat@example.invalid');
});

test('a launch with only the daemon\'s fallback identity names it as its global git configuration, never as GIT_AUTHOR_* (wrong: the General commits as timon-wg, or the daemon\'s identity overrides a repository\'s own)', () => {
  const fs = machine();
  const fence = fenceOn(fs);
  const policyFile = request();
  setSlotLaunchHook(() => ({ fallbackGitIdentity: { name: 'Dana Daemon', email: 'dana@example.invalid' } }));
  try {
    fence.wrap({} as never, 'C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'whoami'], policyFile);
  } finally {
    setSlotLaunchHook(null);
  }
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {} });
  const env = sent(policyFile).env;
  for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) assert.equal(env[name], undefined, name);
  const file = env['GIT_CONFIG_GLOBAL'] ?? '';
  assert.ok(key(file).startsWith(key(`${SLOT_ROOT}\\missions\\${MISSION}\\in\\`)), file);
  const text = fs.text(file);
  assert.match(text, /\[user\]\n\tname = "Dana Daemon"\n\temail = "dana@example\.invalid"/);
  assert.ok(text.indexOf('[include]') < text.indexOf('[user]'), 'the slot account\'s own files come first, the fallback identity over them');
});

test('the project identity wins over the fallback: it is sent as GIT_AUTHOR_*, and no configuration file is written (wrong: the outbox holds a worker PR again)', () => {
  const fs = machine();
  const fence = fenceOn(fs);
  const policyFile = request();
  setSlotLaunchHook(() => ({ gitIdentity: { name: 'Pat Example', email: 'pat@example.invalid' }, fallbackGitIdentity: { name: 'Dana Daemon', email: 'dana@example.invalid' } }));
  try {
    fence.wrap({} as never, 'C:\\Windows\\System32\\cmd.exe', ['/d', '/c', 'whoami'], policyFile);
  } finally {
    setSlotLaunchHook(null);
  }
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {} });
  const env = sent(policyFile).env;
  assert.equal(env['GIT_AUTHOR_NAME'], 'Pat Example');
  assert.equal(env['GIT_CONFIG_GLOBAL'], undefined);
});

test('a worker slot child gets PSExecutionPolicyPreference=RemoteSigned unless the operator chose one, and never from a provider (wrong: the allowlist drops it and npm.ps1 cannot start)', () => {
  const build = (daemon: Record<string, string>) => {
    const fence = createWindowsAccountFence({
      settings: () => SETTINGS, timonHome: () => HOME, readManifest: () => MANIFEST, readBinding: () => BINDING,
      sha256File: () => 'a'.repeat(64), runHull: () => hull(),
      env: () => ({ PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', USERPROFILE: OPERATOR, ...daemon }),
      protectedPaths: () => PROTECTED, windowsBuild: () => '26100', fileExists: (path) => path.startsWith(SLOT_PROFILE),
      slotFs: machine(), binDir: () => BIN, warn: () => {},
    });
    const policyFile = request();
    fence.wrap({} as never, CLAUDE, ['--verbose'], policyFile);
    return { fence, policyFile };
  };
  const policyOf = (env: Record<string, string>): string[] =>
    Object.entries(env).filter(([name]) => name.toUpperCase() === 'PSEXECUTIONPOLICYPREFERENCE').map(([, value]) => value);
  // Before the bind (the witness launch) and after it, with nothing set anywhere.
  const plain = build({});
  assert.deepEqual(policyOf(sent(plain.policyFile).env), ['RemoteSigned']);
  plain.fence.bind(plain.policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: CLAUDE_ENV });
  assert.deepEqual(policyOf(sent(plain.policyFile).env), ['RemoteSigned']);
  // The operator's own choice (mission env) is kept; a provider's value never wins over it nor over the default.
  const chosen = build({});
  chosen.fence.bind(chosen.policyFile, { missionId: MISSION, env: { ...launchEnv(), PSExecutionPolicyPreference: 'AllSigned' }, providerEnv: { psexecutionpolicypreference: 'Bypass' } });
  assert.deepEqual(policyOf(sent(chosen.policyFile).env), ['AllSigned']);
  const provider = build({});
  provider.fence.bind(provider.policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: { PSExecutionPolicyPreference: 'Bypass' } });
  assert.deepEqual(policyOf(sent(provider.policyFile).env), ['RemoteSigned']);
  // The daemon's own choice crosses before the bind.
  const daemon = build({ PSExecutionPolicyPreference: 'AllSigned' });
  assert.deepEqual(policyOf(sent(daemon.policyFile).env), ['AllSigned']);
});
