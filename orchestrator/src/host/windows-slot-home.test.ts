/**
 * P16d-10: grok and codex inside a Windows worker slot (`host/windows-slot-home.ts`,
 * `missionHome`/`wrap`/`bind` of the `windows-account` fence). A made-up Windows
 * host, as measured on the real one: slot roots on `D:\TimonWorkers`, profiles on
 * `C:\Users`, the operator's codex an npm package on a data drive. Every path of
 * a mission is spelled as a Windows path and the file system is a map, so these
 * run the same on Linux CI. Only the request file is a real one, where the
 * daemon writes it.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serializeCodexMcpToml, serializeGrokMcpToml, type McpLaunchServer } from '../backends/mcp-serialize.js';
import { TimonConfigSchema } from '../config/schema.js';
import { LaunchRefusedError } from '../launch-boundary.js';
import { bindFencedLaunch, fenceMissionCommand, fencePolicyFile, type MissionFenceOutcome } from '../resources.js';
import { decodeWinfenceRun, normalizeWinPath } from './windows-fence-contract.js';
import { buildReadinessBinding, type WindowsFenceManifest } from './windows-fence-manifest.js';
import { createWindowsAccountFence, slotProgram, windowsClaudeHome, type HullRun, type WindowsAccountFence, type WindowsAccountSettings } from './windows-fence.js';
import { SlotLaunchRefusal, type SlotFs, type SlotReach } from './windows-slot-files.js';
import { runtimeScripts } from './windows-slot-runtime.js';
import { foreignFolderCount, slotMcpServers, slotProfileText } from './windows-slot-home.js';
import { createWindowsSlots } from './windows-slots.js';

/** Where the daemon writes its request files: a real folder of this machine. */
const RUN_HOME = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'winfence-slot-home-'))), '.timon');
mkdirSync(join(RUN_HOME, 'worktrees', 'task-1'), { recursive: true });

// The made-up Windows machine, as the live one was measured (30.11.2026).
const HOME = 'D:\\timon-live-home';
const BIN = 'D:\\wt\\timon-live5\\orchestrator\\bin';
const OPERATOR = 'C:\\Users\\ahmad';
const W1 = 'D:\\TimonWorkers\\w1';
const W2 = 'D:\\TimonWorkers\\w2';
// P16d-11: Timon's MCP scripts lie on the worker drive, where the slots only read them.
const RUNTIME = 'W:\\runtime';
const RUNTIME_SDDL = 'D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;S-1-5-21-1-2-3-1000)(A;OICI;0x1200a9;;;S-1-5-21-1-2-3-2000)';
const P1 = 'C:\\Users\\timon-w1';
const P2 = 'C:\\Users\\timon-w2';
const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
/** grok installs into the operator's profile; the slot has its copy at the same place. */
const GROK = `${OPERATOR}\\.grok\\bin\\grok.exe`;
/** codex is an npm package on a data drive: what the daemon starts is the native build inside it. */
const CODEX = 'D:\\Project-System\\NPM\\global\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
const SLOT_CODEX = (profile: string): string => `${profile}\\.local\\codex\\bin\\codex.exe`;
const MISSION = 'aaaaaaaa-0000-4000-8000-00000000000a';
const OTHER = 'bbbbbbbb-0000-4000-8000-00000000000b';
const GROK_PLUGIN = 'provider-grok';
const CODEX_PLUGIN = 'provider-codex';
const TOKEN = 'timon-mission-token-0123456789abcdef';
const OPERATOR_SIGN_IN = 'OPERATOR-SIGN-IN-never-in-a-slot';
const PROTECTED = ['D:\\wt\\main', HOME];
const homeDir = (root: string, mission: string, plugin: string): string => `${root}\\missions\\${mission}\\home\\${plugin}`;

const MANIFEST: WindowsFenceManifest = {
  version: 1, windowsBuild: '26100', group: { name: 'timon-fence-deny', sid: 'S-1-5-21-1-2-3-2000' },
  slots: [
    { id: 'w1', account: 'timon-w1', sid: 'S-1-5-21-1-2-3-1001', root: W1, profile: P1, task: { name: 'TimonWinfence-w1', guid: '{1}' }, capabilitySid: 'S-1-5-21-10-20-30-41' },
    { id: 'w2', account: 'timon-w2', sid: 'S-1-5-21-1-2-3-1002', root: W2, profile: P2, task: { name: 'TimonWinfence-w2', guid: '{2}' }, capabilitySid: 'S-1-5-21-10-20-30-42' },
  ],
  launcher: { path: HULL, sha256: 'a'.repeat(64) }, policy: { path: 'C:\\Program Files\\Timon\\winfence\\policy', sha256: 'b'.repeat(64) },
  protectedPaths: PROTECTED, acls: [], runtime: RUNTIME, createdAt: '2026-11-30T00:00:00.000Z',
};
const BINDING = buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' });
const SETTINGS: WindowsAccountSettings = { enabled: true, slots: ['w1', 'w2'], job: true, jobMemoryMb: 4096, maxProcesses: 64 };

const key = (path: string): string => normalizeWinPath(path).toUpperCase();

type FakeFs = SlotFs & {
  has(path: string): boolean;
  text(path: string): string;
  linkOf(path: string): string | null;
  paths(): string[];
  /** Every file the daemon read, in order. */
  readonly reads: string[];
  touch(path: string, data: string): void;
};

/** A file system held in a map, keyed by Windows paths. `links: false`: the account may make no symbolic links. */
function fakeFs(files: Record<string, string>, options: { links?: boolean; junctions?: readonly string[]; unreadable?: readonly string[]; unlistable?: readonly string[] } = {}): FakeFs {
  const unlistable = new Set((options.unlistable ?? []).map(key));
  const store = new Map<string, { path: string; data: Buffer; at: number }>();
  const dirs = new Map<string, string>();
  const linked = new Map<string, { path: string; target: string }>();
  for (const junction of options.junctions ?? []) linked.set(key(junction), { path: normalizeWinPath(junction), target: 'D:\\Projects' });
  const unreadable = new Set((options.unreadable ?? []).map(key));
  let clock = 1_000;
  const put = (path: string, data: Buffer | string): void => { store.set(key(path), { path: normalizeWinPath(path), data: Buffer.from(data), at: (clock += 1) }); };
  for (const [path, data] of Object.entries(files)) put(path, data);
  const entries = (): string[] => [...[...store.values()].map((f) => f.path), ...dirs.values(), ...[...linked.values()].map((l) => l.path)];
  const reads: string[] = [];
  const fs: FakeFs = {
    reads,
    has: (path) => store.has(key(path)),
    text: (path) => store.get(key(path))!.data.toString('utf8'),
    linkOf: (path) => linked.get(key(path))?.target ?? null,
    paths: () => entries(),
    touch: put,
    kind(path) {
      const k = key(path);
      if (linked.has(k)) return 'link';
      if (store.has(k)) return 'file';
      return dirs.has(k) || entries().some((e) => key(e).startsWith(`${k}\\`)) ? 'dir' : null;
    },
    list(dir) {
      if (unlistable.has(key(dir))) throw new Error(`EPERM: operation not permitted, scandir '${dir}'`);
      const k = `${key(dir)}\\`;
      return [...new Set(entries().filter((e) => key(e).startsWith(k)).map((e) => e.slice(k.length).split('\\')[0]!))];
    },
    read(path) {
      reads.push(normalizeWinPath(path));
      const file = store.get(key(path));
      if (!file || unreadable.has(key(path))) throw new Error(`EPERM: operation not permitted, open '${path}'`);
      return file.data;
    },
    write: put,
    copy(from, to) {
      reads.push(normalizeWinPath(from));
      put(to, store.get(key(from))!.data);
    },
    mkdir: (path) => { dirs.set(key(path), normalizeWinPath(path)); },
    remove(path) {
      const k = key(path);
      for (const map of [store, dirs, linked] as Array<Map<string, unknown>>) for (const e of [...map.keys()]) if (e === k || e.startsWith(`${k}\\`)) map.delete(e);
    },
    link(target, path) {
      if (options.links === false) throw new Error('EPERM: operation not permitted, symlink');
      linked.set(key(path), { path: normalizeWinPath(path), target: normalizeWinPath(target) });
    },
    modified: (path) => store.get(key(path))?.at ?? null,
  };
  return fs;
}

const MCP_SCRIPTS = ['timon-mcp.mjs', 'timon-mcp-catalog.mjs', 'permission-mcp.mjs', 'mcp-tools-question.mjs'];
/** Both slots carry their own copies of the CLIs and their own sign-ins, as provisioned. `without` leaves paths out. */
function machine(options: Parameters<typeof fakeFs>[1] & { without?: readonly string[]; extra?: Record<string, string> } = {}): FakeFs {
  const files: Record<string, string> = {
    ...Object.fromEntries(MCP_SCRIPTS.map((name) => [`${BIN}\\${name}`, `// ${name}`])),
    [`${RUNTIME}\\.keep`]: '',
    [`${OPERATOR}\\.grok\\auth.json`]: OPERATOR_SIGN_IN,
    [`${OPERATOR}\\.codex\\auth.json`]: OPERATOR_SIGN_IN,
    ...Object.fromEntries([P1, P2].flatMap((profile, i) => [
      [`${profile}\\.grok\\bin\\grok.exe`, 'grok'],
      [SLOT_CODEX(profile), 'codex'],
      [`${profile}\\.local\\codex\\codex-path\\rg.exe`, 'rg'],
      [`${profile}\\.grok\\auth.json`, `slot-w${i + 1}-grok-sign-in`],
      [`${profile}\\.codex\\auth.json`, `slot-w${i + 1}-codex-sign-in`],
    ])),
    ...(options.extra ?? {}),
  };
  for (const path of options.without ?? []) delete files[path];
  return fakeFs(files, options);
}

/** Where the daemon of the made-up machine publishes its MCP scripts. */
const published = (fs: SlotFs): string => `${RUNTIME}\\${runtimeScripts(BIN, fs).id}`;

const hull = (): HullRun => ({ status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' });

/** The fence of the made-up machine, with the slot allocator a daemon gives it. A job is empty as soon as its launch is released. */
function fenceOn(fs: FakeFs, warnings: string[] = [], settings: WindowsAccountSettings = SETTINGS): { fence: WindowsAccountFence; slots: ReturnType<typeof createWindowsSlots> } {
  const slots = createWindowsSlots({ settings: () => settings, jobState: () => 'empty' });
  const fence = createWindowsAccountFence({
    settings: () => settings, timonHome: () => HOME, readManifest: () => MANIFEST, readBinding: () => BINDING,
    sha256File: () => 'a'.repeat(64), runHull: () => hull(),
    env: () => ({ PATH: 'C:\\Windows\\System32;C:\\Program Files\\nodejs', SystemRoot: 'C:\\Windows', USERPROFILE: OPERATOR, TIMON_HOME: HOME }),
    protectedPaths: () => PROTECTED, windowsBuild: () => '26100',
    fileExists: (path) => fs.kind(path) === 'file',
    slotFs: fs, binDir: () => BIN, warn: (line) => { warnings.push(line); }, slots,
    runtimeAcl: () => ({ operatorSid: 'S-1-5-21-1-2-3-1000', sddl: RUNTIME_SDDL }), pidAlive: () => false,
  });
  return { fence, slots };
}

/** What the daemon spawns a mission with (`missionEnv`): the mission's own names, and what must stay with the operator. */
const launchEnv = (mission = MISSION): Record<string, string> => ({
  PATH: 'C:\\Windows\\System32', TIMON_API_TOKEN: TOKEN, TIMON_MISSION_ID: mission, TIMON_AGENT: 'jarvis',
  TIMON_API: 'http://localhost:3000', TIMON_ORCH_URL: 'http://localhost:3000', TIMON_PROJECT: 'home',
  TIMON_HOME: HOME, TMPDIR: `${HOME}\\tmp\\m`, OPENAI_API_KEY: 'sk-vault-value', DISABLE_AUTOUPDATER: '1',
  CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: 'D:\\Project-System\\NPM\\global\\node_modules\\@openai\\codex',
});

/** The reference a provider gets for the mission's token (`launch-seal.ts`); the value never reaches a plugin. */
const TOKEN_REF = '\u0000timon-seal:token\u0000';
/** The servers the daemon composes for a mission (`providerMcpPlan`), with one of the user's on a data drive and the relay. */
const planServers = (mission = MISSION): Array<McpLaunchServer & { role: string }> => {
  const identity = { TIMON_ORCH_URL: 'http://localhost:3000', TIMON_MISSION_ID: mission, TIMON_AGENT: 'jarvis', TIMON_API_TOKEN: TOKEN_REF };
  return [
    { role: 'timon', type: 'stdio', name: 'timon', command: 'node', args: [`${BIN}\\timon-mcp.mjs`], env: { ...identity, TIMON_HOME: HOME } },
    { role: 'forms', type: 'stdio', name: 'timon_ask', command: NODE, args: [`${BIN}\\permission-mcp.mjs`], env: { ...identity, TIMON_ASK_FORMS_ONLY: '1' } },
    { role: 'user', type: 'stdio', name: 'files', command: 'node', args: ['D:\\Projects\\mcp\\files.js'], env: { ROOT: 'D:\\Projects' } },
    { role: 'user', type: 'http', name: 'relay', url: 'http://127.0.0.1:3000/mcp-relay/r/jarvis', headers: { 'x-timon-relay': 'r' } },
  ];
};
/** What a provider does with the plan before it writes it: the token is asked for by name, never written. */
const withoutToken = <T extends McpLaunchServer>(servers: readonly T[]): T[] => servers.map((server) => (server.type === 'stdio'
  ? { ...server, env: Object.fromEntries(Object.entries(server.env).filter(([, value]) => value !== TOKEN_REF)) }
  : server));

let unitSeq = 0;
/** A request file named as the daemon names a mission's (`<instance>-mission-<8 chars>-<seq>.policy`). */
const request = (mission = MISSION): string => fencePolicyFile(RUN_HOME, `timon-mission-${mission.slice(0, 8)}-${(unitSeq += 1)}`);
const sent = (policyFile: string) => decodeWinfenceRun(readFileSync(policyFile), PROTECTED);
const never = (text: string, what: string, where: string): void => assert.equal(text.toUpperCase().includes(what.toUpperCase()), false, `${where} must not hold ${what}`);
const GROK_SIGN_IN = { name: 'auth.json', profilePath: '.grok\\auth.json', provider: 'Grok (xAI)', signInCommand: 'grok login' };
const CODEX_SIGN_IN = { name: 'auth.json', profilePath: '.codex\\auth.json', provider: 'Codex (GPT)', signInCommand: 'codex login' };

test('a grok mission is built inside its slot: its folder, its configuration and the slot\'s own sign-in (wrong: GROK_HOME stays under D:\\timon-live-home and the launch is refused, or the operator\'s auth.json is linked into the slot)', () => {
  const fs = machine();
  const warnings: string[] = [];
  const { fence } = fenceOn(fs, warnings);

  // Before the provider builds its command, the mission's folder is made in the slot its launch is about to take.
  const home = fence.missionHome(MISSION, GROK_PLUGIN, 'open')!;
  assert.equal(home.dir, homeDir(W1, MISSION, GROK_PLUGIN));
  assert.equal(home.slot.id, 'w1');
  assert.equal(fs.kind(home.dir), 'dir');
  assert.equal(home.dir.toUpperCase().startsWith(HOME.toUpperCase()), false, 'the folder is not under the Timon home');
  assert.equal(home.cacheDir, `${W1}\\cache\\provider-cache`);

  // What the provider writes there: the daemon's plan for the slot, then grok's own table with the user's home for the agent's shell.
  const servers = slotMcpServers(planServers(), { missionId: MISSION, reach: home.reach, operatorProfile: OPERATOR }, (line) => { warnings.push(line); });
  const realHome = { HOME: OPERATOR, USERPROFILE: OPERATOR, APPDATA: `${OPERATOR}\\AppData\\Roaming`, LOCALAPPDATA: `${OPERATOR}\\AppData\\Local` };
  const shell = `[shell_environment_policy]\nset = { ${Object.entries(realHome).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')} }\n`;
  const withHome = withoutToken(servers).map((server) => (server.type === 'stdio' ? { ...server, env: { ...realHome, ...server.env } } : server));
  const config = slotProfileText([shell, serializeGrokMcpToml(withHome)].join('\n'), OPERATOR, home.slot);
  fs.write(`${home.dir}\\config.toml`, config);
  fs.write(`${home.dir}\\rules\\timon.md`, 'System prompt witness.');
  fs.write(`${home.dir}\\prompt.txt`, 'Bitte lies C:\\Users\\ahmad\\notes.txt');

  const inBin = published(fs);
  assert.equal(config.includes(`[mcp_servers.timon]
command = "node"
args = [${JSON.stringify(`${inBin}\\timon-mcp.mjs`)}]`), true, config);
  never(config, `\\\\in\\\\bin`, 'config.toml');
  assert.equal(config.includes(JSON.stringify(`${inBin}\\permission-mcp.mjs`)), true);
  never(config, 'timon-live-home', 'config.toml');
  never(config, 'TIMON_HOME', 'config.toml');
  never(config, 'timon-live5', 'config.toml');
  never(config, 'TIMON_API_TOKEN', 'config.toml');
  never(config, 'Users\\\\ahmad', 'config.toml');
  assert.match(config, /set = \{ HOME = "C:\\\\Users\\\\timon-w1", USERPROFILE = "C:\\\\Users\\\\timon-w1", APPDATA = "C:\\\\Users\\\\timon-w1\\\\AppData\\\\Roaming"/, 'the agent\'s shell gets the slot account\'s own profile');
  assert.match(config, /TIMON_ORCH_URL = "http:\/\/localhost:3000"/);
  assert.match(config, /TIMON_MISSION_ID = "aaaaaaaa-/);
  // A server of the user's the slot cannot read is left out and named; the daemon's relay on loopback stays.
  assert.equal(config.includes('[mcp_servers.files]'), false);
  assert.equal(config.includes('[mcp_servers.relay]'), true);
  assert.match(warnings.join('\n'), /MCP server "files" is left out/);

  // The launch: grok's own arguments name the folder in the slot, and nothing is copied or rewritten for them.
  const policyFile = request();
  const args = ['--output-format', 'streaming-messages-json', '--prompt-file', `${home.dir}\\prompt.txt`];
  fence.wrap({} as never, GROK, args, policyFile);
  fence.bind(policyFile, {
    missionId: MISSION, env: launchEnv(),
    providerEnv: { GROK_HOME: home.dir, HOME: `${home.dir}\\home`, USERPROFILE: `${home.dir}\\home`, APPDATA: `${home.dir}\\home\\AppData\\Roaming`, LOCALAPPDATA: `${home.dir}\\home\\AppData\\Local` },
    home: { dir: home.dir, signIns: [GROK_SIGN_IN] },
  });

  const run = sent(policyFile);
  assert.equal(run.program, `${P1}\\.grok\\bin\\grok.exe`, 'the slot runs its own copy of grok');
  assert.deepEqual(run.args, args);
  assert.equal(run.cwd, W1);
  assert.equal(run.env['GROK_HOME'], home.dir);
  assert.equal(run.env['TIMON_API_TOKEN'], TOKEN, 'the token crosses in the environment');
  assert.equal(run.env['TIMON_MISSION_ID'], MISSION);
  // The slot account's profile is the CLI's home: a private HOME beside it would only split its tools.
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TIMON_HOME', 'TMPDIR', 'OPENAI_API_KEY']) assert.equal(name in run.env, false, `${name} stays out of the request`);
  never(JSON.stringify(run), 'timon-live-home', 'the request');
  // Timon's scripts are where the configuration names them, from the daemon that launches.
  for (const name of MCP_SCRIPTS) assert.equal(fs.text(`${inBin}\\${name}`), `// ${name}`);

  // The sign-in: a link to the slot account's own file. The operator's is neither read nor copied.
  assert.equal(fs.linkOf(`${home.dir}\\auth.json`), `${P1}\\.grok\\auth.json`);
  assert.equal(fs.reads.some((path) => path.toUpperCase().startsWith(OPERATOR.toUpperCase())), false, 'no file of the operator\'s profile is read');
  for (const path of fs.paths().filter((p) => p.toUpperCase().startsWith('D:\\TIMONWORKERS') && fs.kind(p) === 'file')) {
    never(fs.text(path), TOKEN, path);
    never(fs.text(path), OPERATOR_SIGN_IN, path);
  }
  assert.equal(fs.text(`${home.dir}\\prompt.txt`), 'Bitte lies C:\\Users\\ahmad\\notes.txt', 'the person\'s own words are never rewritten');
  never(warnings.join('\n'), TOKEN, 'the log');
});

test('a codex mission runs on the slot\'s own copy of the npm build, with CODEX_HOME in the slot and the token asked for by name (wrong: codex on D:\\ is refused, or started from a drive the slot cannot read; the token is written into config.toml)', () => {
  const fs = machine();
  const { fence } = fenceOn(fs);
  const home = fence.missionHome(MISSION, CODEX_PLUGIN, 'open')!;
  assert.equal(home.dir, homeDir(W1, MISSION, CODEX_PLUGIN));

  const servers = slotMcpServers(planServers(), { missionId: MISSION, reach: home.reach, operatorProfile: OPERATOR }, () => {});
  const config = slotProfileText(['[windows]\nsandbox = "unelevated"\n', serializeCodexMcpToml(withoutToken(servers), {
    forward: (server) => ((server as { role?: string }).role === 'user' ? [] : ['TIMON_API_TOKEN']),
  })].join('\n'), OPERATOR, home.slot);
  fs.write(`${home.dir}\\config.toml`, config);
  never(config, 'timon-live-home', 'config.toml');
  never(config, 'TIMON_HOME', 'config.toml');
  never(config, TOKEN, 'config.toml');
  never(config, 'timon-seal', 'config.toml');
  assert.match(config, /env_vars = \["TIMON_API_TOKEN"/, 'the token is asked for by its name');
  assert.equal(config.includes(JSON.stringify(`${published(fs)}\\timon-mcp.mjs`)), true);
  assert.equal(config.includes(`command = ${JSON.stringify(NODE)}`), true, 'a machine-wide Node stays as it is');

  const image = `${home.dir}\\images\\turn.png`;
  fs.write(image, 'png');
  const policyFile = request();
  const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'danger-full-access', 'resume', 'thread-1', '-', '-i', image];
  fence.wrap({} as never, CODEX, args, policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: { CODEX_HOME: home.dir }, home: { dir: home.dir, signIns: [CODEX_SIGN_IN] } });

  const run = sent(policyFile);
  assert.equal(run.program, SLOT_CODEX(P1), 'the native build in the slot\'s own profile, not the npm package on D:\\');
  assert.deepEqual(run.args, args);
  assert.equal(run.env['CODEX_HOME'], home.dir);
  assert.equal(run.env['TIMON_API_TOKEN'], TOKEN);
  for (const name of ['CODEX_MANAGED_BY_NPM', 'CODEX_MANAGED_PACKAGE_ROOT', 'OPENAI_API_KEY']) assert.equal(name in run.env, false, `${name} stays with the operator`);
  never(JSON.stringify(run), 'Project-System', 'the request');
  assert.equal(fs.linkOf(`${home.dir}\\auth.json`), `${P1}\\.codex\\auth.json`, 'one sign-in file per slot, shared by link: a refreshed token reaches every mission');
  assert.equal(fs.reads.some((path) => path.toUpperCase().startsWith(OPERATOR.toUpperCase())), false);

  // The program by itself: any other program on a data drive is still not the slot's (P16d-9), and a slot without its copy says what to run.
  const reads = (path: string): boolean => path.toUpperCase().startsWith('C:\\PROGRAM FILES') || path.toUpperCase().startsWith(P1.toUpperCase());
  const slot = MANIFEST.slots[0]!;
  assert.equal(slotProgram('D:\\Project-System\\codex\\codex.exe', OPERATOR, slot, () => true, reads), 'D:\\Project-System\\codex\\codex.exe');
  assert.equal(slotProgram(NODE, OPERATOR, slot, () => true, reads), NODE);
  assert.throws(() => slotProgram(CODEX, OPERATOR, slot, () => false, reads),
    (err: unknown) => err instanceof SlotLaunchRefusal && /no own copy of codex at C:\\Users\\timon-w1\\\.local\\codex\\bin\\codex\.exe/.test(err.reason) && /winfence-slot-cli\.ps1 -Apply/.test(err.nextStep));
});

test('the second turn finds the same folder in the same slot, and what the CLI wrote in it (wrong: the allocator hands the mission the other slot and `resume` finds no session; or a release sweeps the folder)', () => {
  const fs = machine();
  const { fence, slots } = fenceOn(fs);
  const phase = (id: string): string => slots.snapshot().slots.find((s) => s.id === id)!.phase;

  // Another mission holds w1 when this one starts: its folder is made in w2, the slot its launch is about to take.
  const blocker = request(OTHER);
  fence.wrap({} as never, NODE, [], blocker);
  assert.equal(phase('w1'), 'busy');
  const first = fence.missionHome(MISSION, CODEX_PLUGIN, 'open')!;
  assert.equal(first.dir, homeDir(W2, MISSION, CODEX_PLUGIN));
  const turn1 = request();
  fence.wrap({} as never, CODEX, ['exec', '-'], turn1);
  fence.bind(turn1, { missionId: MISSION, env: launchEnv(), providerEnv: { CODEX_HOME: first.dir }, home: { dir: first.dir, signIns: [CODEX_SIGN_IN] } });
  assert.equal(sent(turn1).program, SLOT_CODEX(P2));
  assert.equal(sent(turn1).cwd, W2);
  // The CLI writes its rollout and a picture; then both launches end.
  const rollout = `${first.dir}\\sessions\\2026\\11\\30\\rollout-thread-1.jsonl`;
  fs.write(rollout, '{"type":"session_meta"}');
  fs.write(`${first.dir}\\generated_images\\cat.png`, 'png');
  fence.release(turn1);
  fence.release(blocker);
  assert.equal(phase('w1'), 'free');
  assert.equal(phase('w2'), 'free');

  // The release took the copies of the launch, never the mission's own folder.
  assert.equal(fs.kind(`${W2}\\missions\\${MISSION}\\in`), null);
  assert.equal(fs.text(rollout), '{"type":"session_meta"}');
  assert.equal(fs.linkOf(`${first.dir}\\auth.json`), `${P2}\\.codex\\auth.json`);

  // Second turn, both slots free: the allocator alone would hand out w1. The folder is found where it is, and the launch runs there.
  assert.equal(fence.missionHome(MISSION, CODEX_PLUGIN, 'find')!.dir, first.dir);
  const second = fence.missionHome(MISSION, CODEX_PLUGIN, 'open')!;
  assert.equal(second.dir, first.dir);
  assert.equal(second.slot.id, 'w2');
  const turn2 = request();
  fence.wrap({} as never, CODEX, ['exec', 'resume', 'thread-1', '-'], turn2);
  fence.bind(turn2, { missionId: MISSION, env: launchEnv(), providerEnv: { CODEX_HOME: second.dir }, home: { dir: second.dir, signIns: [] } });
  assert.equal(phase('w2'), 'busy');
  assert.equal(phase('w1'), 'free', 'the mission did not take the first free slot');
  assert.equal(sent(turn2).program, SLOT_CODEX(P2));
  assert.equal(fs.text(rollout), '{"type":"session_meta"}', 'the session of the first turn is there for `resume`');
  for (const name of MCP_SCRIPTS) {
    assert.equal(fs.has(`${published(fs)}\\${name}`), true, `${name} is published for the turn`);
    assert.equal(fs.has(`${W2}\\missions\\${MISSION}\\in\\bin\\${name}`), false, `${name} is not copied where the slot account writes`);
  }

  fence.release(turn2);
});

test('a mission whose slot is taken waits for it with a sentence, to a person too (wrong: it is started in the other slot without its sessions, or as the operator)', () => {
  const fs = machine();
  const { fence, slots } = fenceOn(fs);
  const home = fence.missionHome(MISSION, GROK_PLUGIN, 'open')!;
  assert.equal(home.slot.id, 'w1');
  // A mission bound to no slot leaves w1 to this one while another slot is free: it takes w2, though w1 comes first.
  const a = request(OTHER);
  const b = request('cccccccc-0000-4000-8000-00000000000c');
  fence.wrap({} as never, NODE, [], a);
  assert.deepEqual(slots.snapshot().slots.map((s) => s.phase), ['free', 'busy']);
  // The next one has no choice but w1.
  fence.wrap({} as never, NODE, [], b);
  assert.deepEqual(slots.snapshot().slots.map((s) => s.phase), ['busy', 'busy']);
  fence.release(a); // w2 is free again, w1 still taken

  const mine = request();
  assert.throws(() => fence.wrap({} as never, GROK, [], mine),
    (err: unknown) => err instanceof SlotLaunchRefusal && err.busy && /worker slot w1 holds this mission's own folder/.test(err.reason) && /once w1 is free/.test(err.nextStep));
  assert.equal(existsSync(mine), false);
  assert.equal(slots.snapshot().slots.find((s) => s.id === 'w2')!.phase, 'free', 'the free slot is not taken instead');

  // Through the launch boundary: a deferral with its sentence, attended or not; never the unfenced path.
  const target = { timonHome: RUN_HOME, cwd: join(RUN_HOME, 'worktrees', 'task-1'), missionId: MISSION };
  for (const unattended of [false, true]) {
    assert.throws(
      () => fenceMissionCommand(GROK, [], `timon-mission-${MISSION.slice(0, 8)}-x${unattended ? 'u' : 'a'}`, target, { mode: 'auto', fence, unattended, platform: 'win32', warn: () => {} }),
      (err: unknown) => err instanceof LaunchRefusedError && err.code === 'slot_busy' && /w1 holds this mission's own folder/.test(err.reason),
      unattended ? 'unattended' : 'attended',
    );
  }

  // A launch that got a slot the mission's folder is not in is refused at bind, whatever led there.
  fence.release(b);
  const stray = fencePolicyFile(RUN_HOME, 'no-mission-unit-1');
  fence.wrap({} as never, NODE, [], stray); // a unit that names no mission: w2 (w1 holds a folder)
  assert.throws(() => fence.bind(stray, { missionId: MISSION, env: launchEnv(), providerEnv: { GROK_HOME: home.dir }, home: { dir: home.dir, signIns: [] } }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /keeps its own folder in the worker slot w1, and this launch got w2/.test(err.reason));
  assert.equal(slots.snapshot().slots.every((s) => s.phase === 'free'), true, 'nothing was launched: the slot is free at once');
});

test('a mission placed beside another mission\'s folder is never silent: allow warns, wait holds it back as slot_busy (wrong: the second grab takes the shared slot without a trace)', () => {
  for (const mode of ['allow', 'wait'] as const) {
    const fs = machine();
    const warnings: string[] = [];
    const { fence, slots } = fenceOn(fs, warnings, { ...SETTINGS, shareSlots: mode });
    assert.equal(fence.missionHome(MISSION, GROK_PLUGIN, 'open')!.slot.id, 'w1');
    const a = request(OTHER);
    fence.wrap({} as never, NODE, [], a); // w2: w1 holds MISSION's folder
    assert.deepEqual(warnings.filter((w) => w.includes('beside the folders')), [], `${mode}: a free slot without folders is taken silently`);
    const b = request('cccccccc-0000-4000-8000-00000000000c');
    if (mode === 'allow') {
      fence.wrap({} as never, NODE, [], b);
      assert.deepEqual(slots.snapshot().slots.map((s) => s.phase), ['busy', 'busy']);
      assert.equal(warnings.filter((w) => /runs in the worker slot w1 beside the folders of other missions/.test(w)).length, 1);
    } else {
      assert.throws(() => fence.wrap({} as never, NODE, [], b),
        (err: unknown) => err instanceof SlotLaunchRefusal && err.busy && /holds the folders of other missions \(w1\)/.test(err.reason) && /shareSlots/.test(err.nextStep));
      assert.equal(existsSync(b), false);
      assert.equal(slots.snapshot().slots.find((s) => s.id === 'w1')!.phase, 'free', 'wait: the shared slot is not taken');
    }
  }
});

test('a slot that is not signed in to codex refuses the launch with the command, and the operator\'s sign-in never stands in (wrong: Ahmad\'s auth.json is copied into the slot, or codex starts signed out and answers 401)', () => {
  const fs = machine({ without: [`${P1}\\.codex\\auth.json`] });
  const { fence, slots } = fenceOn(fs);
  const home = fence.missionHome(MISSION, CODEX_PLUGIN, 'open')!;
  const policyFile = request();
  fence.wrap({} as never, CODEX, ['exec', '-'], policyFile);
  const binding = { missionId: MISSION, env: launchEnv(), providerEnv: { CODEX_HOME: home.dir }, home: { dir: home.dir, signIns: [CODEX_SIGN_IN] } };
  assert.throws(() => fence.bind(policyFile, binding), (err: unknown) => err instanceof SlotLaunchRefusal
    && /^Worker slot w1 is not signed in to Codex \(GPT\): C:\\Users\\timon-w1\\\.codex\\auth\.json is missing$/.test(err.reason)
    && /`codex login`/.test(err.nextStep) && /timon-w1/.test(err.nextStep) && /never copied into a slot/.test(err.nextStep));
  assert.equal(existsSync(policyFile), false, 'no request stays behind');
  assert.equal(slots.snapshot().slots.every((s) => s.phase === 'free'), true, 'nothing was launched: the slot is free at once');
  assert.equal(fs.kind(`${home.dir}\\auth.json`), null, 'nothing was put in place of the sign-in');
  assert.equal(fs.reads.some((path) => path.toUpperCase().startsWith(OPERATOR.toUpperCase())), false);

  // The daemon's side: the launch boundary's refusal, recorded and not retried as is.
  const again = request();
  fence.wrap({} as never, CODEX, ['exec', '-'], again);
  const outcome = { state: 'fenced', mechanism: 'windows-account', policyFile: again } as MissionFenceOutcome;
  assert.throws(() => bindFencedLaunch(outcome, binding, fence),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'fence_wrap_failed' && /not signed in to Codex/.test(err.reason) && /codex login/.test(err.nextStep));

  // A daemon that may not look into the slot's profile does not claim the slot is signed out: it says what it cannot see.
  const dark = machine({ without: [`${P1}\\.codex\\auth.json`], unlistable: [P1] });
  const unseen = fenceOn(dark);
  const where = unseen.fence.missionHome(MISSION, CODEX_PLUGIN, 'open')!;
  const blind = request();
  unseen.fence.wrap({} as never, CODEX, ['exec', '-'], blind);
  assert.throws(() => unseen.fence.bind(blind, { missionId: MISSION, env: launchEnv(), providerEnv: { CODEX_HOME: where.dir }, home: { dir: where.dir, signIns: [CODEX_SIGN_IN] } }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /cannot look into the profile of timon-w1 \(C:\\Users\\timon-w1\)/.test(err.reason) && /right to read the slot profiles/.test(err.nextStep));

  // A slot without its own copy of codex says which script copies it, before anything is written.
  const bare = machine({ without: [SLOT_CODEX(P1), SLOT_CODEX(P2)] });
  const other = fenceOn(bare);
  const none = request();
  assert.throws(() => other.fence.wrap({} as never, CODEX, ['exec', '-'], none),
    (err: unknown) => err instanceof SlotLaunchRefusal && /no own copy of codex/.test(err.reason) && /winfence-slot-cli\.ps1/.test(err.nextStep));
  assert.equal(existsSync(none), false);
  assert.equal(other.slots.snapshot().slots.every((s) => s.phase === 'free'), true);
});

test('a daemon that may make no links copies the slot\'s own sign-in and says so; one that can do neither refuses (wrong: the launch falls back to the operator\'s file, or starts without a sign-in)', () => {
  const warnings: string[] = [];
  const fs = machine({ links: false });
  const { fence } = fenceOn(fs, warnings);
  const home = fence.missionHome(MISSION, CODEX_PLUGIN, 'open')!;
  const bind = (): string => {
    const policyFile = request();
    fence.wrap({} as never, CODEX, ['exec', '-'], policyFile);
    fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: { CODEX_HOME: home.dir }, home: { dir: home.dir, signIns: [CODEX_SIGN_IN] } });
    return policyFile;
  };
  fence.release(bind());
  assert.equal(fs.text(`${home.dir}\\auth.json`), 'slot-w1-codex-sign-in', 'the slot account\'s own file, never the operator\'s');
  assert.match(warnings.join('\n'), /sign-in of Codex \(GPT\) was copied.*does not reach C:\\Users\\timon-w1\\\.codex\\auth\.json/s);

  // The CLI refreshed its token in the mission: the copy is newer than the slot's own and is kept.
  fs.touch(`${home.dir}\\auth.json`, 'refreshed-in-the-mission');
  fence.release(bind());
  assert.equal(fs.text(`${home.dir}\\auth.json`), 'refreshed-in-the-mission');
  // The slot account signed in again: its own file is newer and replaces the copy.
  fs.touch(`${P1}\\.codex\\auth.json`, 'signed-in-again');
  fence.release(bind());
  assert.equal(fs.text(`${home.dir}\\auth.json`), 'signed-in-again');
  assert.equal(fs.reads.some((path) => path.toUpperCase().startsWith(OPERATOR.toUpperCase())), false);

  // Neither a link nor a read of the slot's profile: refused, with what lets the daemon link.
  const closed = machine({ links: false, unreadable: [`${P1}\\.codex\\auth.json`] });
  const shut = fenceOn(closed);
  const there = shut.fence.missionHome(MISSION, CODEX_PLUGIN, 'open')!;
  const policyFile = request();
  shut.fence.wrap({} as never, CODEX, ['exec', '-'], policyFile);
  assert.throws(() => shut.fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: { CODEX_HOME: there.dir }, home: { dir: there.dir, signIns: [CODEX_SIGN_IN] } }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /neither link nor read the sign-in of the worker slot w1/.test(err.reason) && /Developer Mode/.test(err.nextStep));
  assert.equal(closed.kind(`${there.dir}\\auth.json`), null);
});

test('the end of the mission takes its folder out of the slot, which is then bound to nothing (wrong: the folder stays and every later mission is steered around the slot; or a planted link is read as the mission\'s folder)', () => {
  const fs = machine();
  const { fence, slots } = fenceOn(fs);
  const grok = fence.missionHome(MISSION, GROK_PLUGIN, 'open')!;
  fs.write(`${grok.dir}\\sessions\\s1.json`, '{}');
  const policyFile = request();
  fence.wrap({} as never, GROK, [], policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: { GROK_HOME: grok.dir }, home: { dir: grok.dir, signIns: [GROK_SIGN_IN] } });
  fence.release(policyFile);
  // What the daemon lists for the mission's end and for the retention purge.
  assert.deepEqual(fence.missionHomes(MISSION).map((h) => [h.slot.id, h.pluginId, h.dir]), [['w1', GROK_PLUGIN, grok.dir]]);
  assert.deepEqual(fence.missionHomes().map((h) => h.missionId), [MISSION]);

  // A folder parked for a backend switch keeps `home`; once every plugin folder is gone, `home` and the mission's folder go.
  fs.write(`${W1}\\missions\\${MISSION}\\home\\${GROK_PLUGIN}.handover\\sessions\\old.json`, '{}');
  fs.remove(grok.dir);
  fence.tidyMissionHomes(MISSION);
  assert.equal(fs.kind(`${W1}\\missions\\${MISSION}\\home`), 'dir');
  fs.remove(`${W1}\\missions\\${MISSION}\\home\\${GROK_PLUGIN}.handover`);
  fs.mkdir(`${W1}\\missions\\${MISSION}\\home`);
  fence.tidyMissionHomes(MISSION);
  assert.equal(fs.kind(`${W1}\\missions\\${MISSION}`), null);
  assert.equal(fence.missionHome(MISSION, GROK_PLUGIN, 'find'), null);
  assert.deepEqual(fence.missionHomes(), []);

  // The slot is bound to nothing: the mission's next conversation starts wherever a slot is free.
  const blocker = request(OTHER);
  fence.wrap({} as never, NODE, [], blocker);
  assert.equal(slots.snapshot().slots.find((s) => s.id === 'w1')!.phase, 'busy');
  assert.equal(fence.missionHome(MISSION, GROK_PLUGIN, 'open')!.slot.id, 'w2');
  fence.release(blocker);

  // A junction the slot account planted where a mission's folder would be is no folder of a mission, and nothing is written through it.
  const planted = machine({ junctions: [`${W1}\\missions\\${OTHER}\\home`, `${W2}\\missions`] });
  const hostile = fenceOn(planted);
  assert.equal(hostile.fence.missionHome(OTHER, GROK_PLUGIN, 'find'), null);
  assert.deepEqual(hostile.fence.missionHomes(), []);
  assert.throws(() => hostile.fence.missionHome(OTHER, GROK_PLUGIN, 'open'),
    (err: unknown) => err instanceof SlotLaunchRefusal && /is not a plain folder/.test(err.reason) && /timon-w1/.test(err.nextStep));
  assert.equal(planted.paths().some((p) => p.toUpperCase().includes(GROK_PLUGIN.toUpperCase())), false, 'nothing was made through the link');
});

test('what a provider wrote for the operator, as the slot reads it (wrong: a server of Timon\'s on a Node the slot cannot read starts without a word; `C:\\Users\\ahmadx` is taken for the operator\'s profile)', () => {
  const set = `${RUNTIME}\\0123456789abcdef`;
  const reach: SlotReach = { slot: MANIFEST.slots[0]!, systemDrive: 'C:', timonHome: HOME, binDir: BIN, runtimeRoot: RUNTIME, runtime: () => set, closed: [OPERATOR, ...PROTECTED, W2, P2] };
  const site = { missionId: MISSION, reach, operatorProfile: OPERATOR };
  const [timon] = slotMcpServers(planServers().slice(0, 1), site, () => {});
  assert.deepEqual(timon, {
    role: 'timon', type: 'stdio', name: 'timon', command: 'node', args: [`${set}\\timon-mcp.mjs`],
    env: { TIMON_ORCH_URL: 'http://localhost:3000', TIMON_MISSION_ID: MISSION, TIMON_AGENT: 'jarvis' },
  }, 'neither TIMON_HOME nor the reference of the token is left for a provider to write into a file');
  // A variable that names the operator's profile names the slot account's; any other value is left alone.
  const [cache] = slotMcpServers([{ type: 'stdio', name: 'npx', command: 'npx', args: ['-y', 'x'], env: { npm_config_cache: `${OPERATOR}\\AppData\\Local\\npm-cache`, KEY: 'user-secret' } }], site, () => {});
  assert.deepEqual((cache as { env: Record<string, string> }).env, { npm_config_cache: `${P1}\\AppData\\Local\\npm-cache`, KEY: 'user-secret' });
  // Timon's own server on a Node of the operator's profile: the launch is refused, not started without its tools.
  const nvm = { type: 'stdio' as const, name: 'timon', command: `${OPERATOR}\\AppData\\Roaming\\nvm\\node.exe`, args: [`${BIN}\\timon-mcp.mjs`], env: {} };
  assert.throws(() => slotMcpServers([nvm], site, () => {}),
    (err: unknown) => err instanceof SlotLaunchRefusal && /Timon's MCP server "timon"/.test(err.reason) && /Node\.js machine-wide/.test(err.nextStep));

  const slot = MANIFEST.slots[0]!;
  assert.equal(slotProfileText('HOME = "C:\\\\Users\\\\ahmad"\nA = "c:\\\\users\\\\AHMAD\\\\AppData"\nraw C:\\Users\\ahmad\\x', OPERATOR, slot),
    'HOME = "C:\\\\Users\\\\timon-w1"\nA = "C:\\\\Users\\\\timon-w1\\\\AppData"\nraw C:\\Users\\timon-w1\\x');
  assert.equal(slotProfileText('"C:\\\\Users\\\\ahmadx" C:\\Users\\ahmad-2\\y', OPERATOR, slot), '"C:\\\\Users\\\\ahmadx" C:\\Users\\ahmad-2\\y', 'only a whole path step is the operator\'s profile');
  assert.equal(slotProfileText('x', undefined, slot), 'x');
});

test('a new mission with every slot taken is held back as slot_busy, to a person too (wrong: a plain error reads as a broken fence, fails the mission as a crash without a word, or runs a person\'s mission unfenced)', () => {
  const fs = machine();
  const { fence, slots } = fenceOn(fs);
  const a = request(OTHER);
  const b = request('cccccccc-0000-4000-8000-00000000000c');
  fence.wrap({} as never, NODE, [], a);
  fence.wrap({} as never, NODE, [], b);
  assert.deepEqual(slots.snapshot().slots.map((s) => s.phase), ['busy', 'busy']);

  const third = request('dddddddd-0000-4000-8000-00000000000d');
  assert.throws(() => fence.wrap({} as never, NODE, [], third),
    (err: unknown) => err instanceof SlotLaunchRefusal && err.busy && /are taken/.test(err.reason));

  const target = { timonHome: RUN_HOME, cwd: join(RUN_HOME, 'worktrees', 'task-2'), missionId: 'dddddddd-0000-4000-8000-00000000000d' };
  for (const unattended of [false, true]) {
    assert.throws(
      () => fenceMissionCommand(NODE, [], `timon-mission-dddddddd-y${unattended ? 'u' : 'a'}`, target, { mode: 'auto', fence, unattended, platform: 'win32', warn: () => {} }),
      (err: unknown) => err instanceof LaunchRefusedError && err.code === 'slot_busy' && /are taken/.test(err.reason),
      unattended ? 'unattended' : 'attended',
    );
  }
  fence.release(a);
  fence.release(b);
});

/* ── C0: a claude mission's own config folder (`host.isolation.windows.claudeHome`) ── */

const CLAUDE = `${OPERATOR}\\.local\\bin\\claude.exe`;
const CLAUDE_PLUGIN = 'provider-claude';
const CLAUDE_SIGN_IN = { name: '.credentials.json', profilePath: '.claude\\.credentials.json', provider: 'Claude Code', signInCommand: 'claude' };
const SETTINGS_SEED = { name: 'settings.json', text: `${JSON.stringify({ cleanupPeriodDays: 3650 }, null, 2)}\n` };
const CLAUDE_CONFIG = { env: 'CLAUDE_CONFIG_DIR', seed: [SETTINGS_SEED] };
/** What an operator's own profile may hand a claude launch: none of it may reach the slot. */
const OPERATOR_CLAUDE_ENV = { CLAUDE_CONFIG_DIR: `${OPERATOR}\\.claude`, CLAUDE_SECURESTORAGE_CONFIG_DIR: `${OPERATOR}\\.claude`, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-operator' };
const claudeMachine = (extra: Record<string, string> = {}): FakeFs => machine({ extra: {
  [`${P1}\\.local\\bin\\claude.exe`]: 'claude', [`${P2}\\.local\\bin\\claude.exe`]: 'claude',
  [`${P1}\\.claude\\.credentials.json`]: 'slot-w1-claude-sign-in', [`${P2}\\.claude\\.credentials.json`]: 'slot-w2-claude-sign-in',
  [`${OPERATOR}\\.claude\\.credentials.json`]: OPERATOR_SIGN_IN,
  ...extra,
} });

test('C0: claudeHome reads profile when absent and refuses anything but profile or mission (wrong: a typo turns the switch on, or the default moves claude)', () => {
  assert.equal(TimonConfigSchema.parse({}).host.isolation.windows.claudeHome, undefined);
  assert.equal(windowsClaudeHome(TimonConfigSchema.parse({}).host.isolation.windows), 'profile');
  assert.equal(windowsClaudeHome(TimonConfigSchema.parse({ host: { isolation: { windows: { claudeHome: 'mission' } } } }).host.isolation.windows), 'mission');
  assert.equal(TimonConfigSchema.safeParse({ host: { isolation: { windows: { claudeHome: 'shared' } } } }).success, false);
});

test('C0: a fenced claude launch without its own folder keeps the slot profile, and the operator\'s claude variables never cross (wrong: CLAUDE_CONFIG_DIR of the operator reaches the slot account)', () => {
  const fs = claudeMachine();
  const { fence } = fenceOn(fs);
  const policyFile = request();
  fence.wrap({} as never, CLAUDE, ['--input-format', 'stream-json'], policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: OPERATOR_CLAUDE_ENV });
  const run = sent(policyFile);
  for (const name of Object.keys(OPERATOR_CLAUDE_ENV)) assert.equal(name in run.env, false, `${name} stays out of the request`);
});

test('C0: a claude mission with its own folder gets CLAUDE_CONFIG_DIR there, the slot\'s own .credentials.json by link and settings.json once (wrong: every claude mission of a slot reads the others\' transcripts, or Claude deletes kept sessions after 30 days)', () => {
  const fs = claudeMachine();
  const { fence } = fenceOn(fs);
  const home = fence.missionHome(MISSION, CLAUDE_PLUGIN, 'open')!;
  assert.equal(home.dir, homeDir(W1, MISSION, CLAUDE_PLUGIN));
  const policyFile = request();
  fence.wrap({} as never, CLAUDE, ['--input-format', 'stream-json'], policyFile);
  fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: OPERATOR_CLAUDE_ENV, home: { dir: home.dir, signIns: [CLAUDE_SIGN_IN], configDir: CLAUDE_CONFIG } });

  const run = sent(policyFile);
  assert.equal(run.program, `${P1}\\.local\\bin\\claude.exe`);
  assert.equal(run.env['CLAUDE_CONFIG_DIR'], home.dir, 'the daemon\'s own folder, never the operator\'s');
  assert.equal('CLAUDE_SECURESTORAGE_CONFIG_DIR' in run.env, false);
  assert.equal('CLAUDE_CODE_OAUTH_TOKEN' in run.env, false);
  never(JSON.stringify(run), 'sk-ant-oat-operator', 'the request');
  assert.equal(fs.linkOf(`${home.dir}\\.credentials.json`), `${P1}\\.claude\\.credentials.json`);
  assert.deepEqual(JSON.parse(fs.text(`${home.dir}\\settings.json`)), { cleanupPeriodDays: 3650 });
  assert.equal(fs.reads.some((path) => path.toUpperCase().startsWith(OPERATOR.toUpperCase())), false);

  // The next turn: a settings.json there (the CLI's, or the person's) is left alone.
  fs.write(`${home.dir}\\settings.json`, '{"cleanupPeriodDays":99}');
  fence.release(policyFile);
  const again = request();
  fence.wrap({} as never, CLAUDE, ['--input-format', 'stream-json'], again);
  fence.bind(again, { missionId: MISSION, env: launchEnv(), providerEnv: {}, home: { dir: home.dir, signIns: [CLAUDE_SIGN_IN], configDir: CLAUDE_CONFIG } });
  assert.equal(fs.text(`${home.dir}\\settings.json`), '{"cleanupPeriodDays":99}');
  fence.release(again);

  // Another mission on the same slot: another folder.
  const other = fence.missionHome(OTHER, CLAUDE_PLUGIN, 'open')!;
  const third = request(OTHER);
  fence.wrap({} as never, CLAUDE, ['--input-format', 'stream-json'], third);
  fence.bind(third, { missionId: OTHER, env: launchEnv(OTHER), providerEnv: {}, home: { dir: other.dir, signIns: [CLAUDE_SIGN_IN], configDir: CLAUDE_CONFIG } });
  assert.equal(sent(third).env['CLAUDE_CONFIG_DIR'], other.dir);
  assert.notEqual(other.dir, home.dir);
});

test('C0: only CLAUDE_CONFIG_DIR may name the mission\'s folder (wrong: a home asks the daemon to set PATH or CLAUDE_CODE_OAUTH_TOKEN)', () => {
  const fs = claudeMachine();
  const { fence } = fenceOn(fs);
  const home = fence.missionHome(MISSION, CLAUDE_PLUGIN, 'open')!;
  const policyFile = request();
  fence.wrap({} as never, CLAUDE, ['--input-format', 'stream-json'], policyFile);
  assert.throws(() => fence.bind(policyFile, { missionId: MISSION, env: launchEnv(), providerEnv: {}, home: { dir: home.dir, signIns: [], configDir: { env: 'CLAUDE_CODE_OAUTH_TOKEN', seed: [] } } }),
    (err: unknown) => err instanceof SlotLaunchRefusal && /bug of the daemon/.test(err.nextStep));
});

test('a new mission takes the free slot with the least of other work in it, not always w1 (wrong: C2, App-Test 8, w1 and w2 again and again while w3 stayed empty)', () => {
  // w1 holds the folders of two earlier missions and the shared clone of before; w2 one folder.
  const fs = machine({
    extra: {
      [`${W1}\\missions\\11111111-0000-4000-8000-000000000001\\work\\out\\result.bundle`]: 'r1',
      [`${W1}\\missions\\22222222-0000-4000-8000-000000000002\\work\\repo\\a.txt`]: 'a',
      [`${W1}\\repo\\a.txt`]: 'a',
      [`${W2}\\missions\\33333333-0000-4000-8000-000000000003\\work\\repo\\a.txt`]: 'a',
    },
  });
  assert.equal(foreignFolderCount(W1, MISSION, fs), 3);
  assert.equal(foreignFolderCount(W2, MISSION, fs), 1);
  assert.equal(foreignFolderCount(W2, '33333333', fs), 0, 'its own folder is no other work');
  const { fence, slots } = fenceOn(fs);
  const first = request(MISSION);
  fence.wrap({} as never, NODE, [], first);
  assert.deepEqual(slots.snapshot().slots.filter((s) => s.phase === 'busy').map((s) => s.id), ['w2'], 'the emptier slot first');
  // w2 taken: the next one goes to w1 all the same.
  const second = request(OTHER);
  fence.wrap({} as never, NODE, [], second);
  assert.deepEqual(slots.snapshot().slots.map((s) => s.phase), ['busy', 'busy']);
  fence.release(first);
  fence.release(second);
});
