/**
 * Codex p13s4codex2 Nr. 1 — a General mission is LAUNCHED with Timon's own servers only, also when
 * the CLI itself has more configured (the user's, the project's, the account's): real registry, the
 * official providers mounted the way the loader mounts them, a real `spawnAgent` with a recording
 * host. The arguments checked are the ones the CLI would start with, not the policy helper's output.
 * A dialect that cannot launch that way never starts a process for a General mission.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { waitUntil } from '../tests/helpers/wait-until.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
// More launches than the day profile's live-mission ceiling (8 between 08:00 and 20:00): pinned, so
// the result does not depend on the time of day.
process.env.TIMON_HARD_MAX_LIVE_MISSIONS ??= '50';
// The profiles exist only when their CLI is found: stand-in files, nothing here executes them.
const BIN = mkdtempSync(join(tmpdir(), 'timon-general-mcp-bin-'));
for (const name of ['claude', 'copilot', 'opencode', 'codex', 'grok']) writeFileSync(join(BIN, process.platform === 'win32' ? `${name}.cmd` : name), '', { mode: 0o755 });
process.env.PATH = `${BIN}${delimiter}${process.env.PATH ?? ''}`;
const PROJECT = mkdtempSync(join(tmpdir(), 'timon-general-mcp-project-'));
process.on('exit', () => { for (const dir of [BIN, PROJECT]) rmSync(dir, { recursive: true, force: true }); });

// kimi rides on the claude CLI with a key of its own: a placeholder nothing ever sends.
process.env.KIMI_API_KEY = 'test-only-kimi';
// llmtr is a chat gateway with a key of its own: a placeholder nothing ever sends (no turn starts).
process.env.LLMTR_API_KEY = 'test-only-llmtr';

const { mountOfficialProviders, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
await stubCodexSignIn();
const { getHost } = await import('./host/index.js');
const { getBackend } = await import('./backends/index.js');
const { spawnAgent, upsertAgent, killAgent, defaultMainPrompt, liveMissionCount } = await import('./agent.js');
const { generalStore } = await import('./db.js');
const { BUILTIN_DECLARATIONS } = await import('./backends/builtin-declarations.js');
const { invalidateSettingsCache } = await import('./settings.js');
const { createBackendAccount } = await import('./backends/accounts.js');
await mountOfficialProviders();

for (const backend of ['claude', 'copilot', 'opencode', 'kimi', 'codex', 'grok', 'llmtr']) {
  upsertAgent({
    name: `${backend}.general`,
    system_prompt: 'general — does nothing.',
    // The modes that ask nothing: a CLI's own servers would be used without a card.
    config: { backend, cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
  });
}
// The read-only modes have an allow-list of their own (Codex p13s4codex3 Nr. 1).
for (const mode of ['plan', 'read-only']) {
  upsertAgent({
    name: `copilot.${mode}`,
    system_prompt: 'general — does nothing.',
    config: { backend: 'copilot', cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: mode },
  });
}

/** The servers a General mission of this test may be handed: Timon's own (no index, no browser here). */
const TIMON_SERVERS = ['timon', 'timon_ask'];

const OWNER = 'u-general-mcp';
const GENERAL_ID = 'g-general-mcp';
generalStore.ensureInstance({ id: GENERAL_ID, ownerUserId: OWNER, agentName: 'claude.general', now: Date.now() });
const missions: string[] = [];
// Each test ends what it launched: left live, the missions of the earlier tests reach the spawn
// circuit breaker's ceiling (2x the soft cap, 4 by day) and refuse the later launches.
afterEach(async () => {
  for (const id of missions.splice(0)) killAgent(id, { source: 'test' });
  await waitUntil(() => liveMissionCount() === 0, 'the launched missions ended');
});

function fakeChild(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.pid = 4313;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin.resume();
  child.kill = (() => { setImmediate(() => { child.emit('exit', 143); child.emit('close', 143); }); return true; }) as typeof child.kill;
  return child;
}

/** Launches `agent` once, as a General mission or an ordinary one, and returns the CLI's arguments. */
type Launch = { spawned: boolean; cmd: string; args: string[]; env: Record<string, string | undefined>; error?: Error & { code?: string } };
async function launch(agent: string, general: boolean): Promise<Launch> {
  const host = getHost();
  const original = host.spawn;
  const seen: Launch = { spawned: false, cmd: '', args: [], env: {} };
  host.spawn = ((cmd: string, args: string[], opts?: { env?: Record<string, string | undefined> }) => {
    seen.spawned = true; seen.cmd = cmd; seen.args = args; seen.env = { ...(opts?.env ?? {}) };
    return fakeChild();
  }) as typeof host.spawn;
  const missionId = randomUUID();
  try {
    if (general) {
      generalStore.linkGeneralMission({ generalId: GENERAL_ID, missionId, now: Date.now() });
      const turnId = randomUUID();
      const r = generalStore.reserveTurn({
        id: turnId, generalId: GENERAL_ID, ownerUserId: OWNER, kind: 'person', idemKey: randomUUID(), fingerprint: `fp-${turnId}`,
        surface: 'desktop', mode: null, inputText: 'plan', now: Date.now(),
      });
      assert.equal(r.kind, 'reserved');
      assert.equal(generalStore.updateTurn(turnId, 'reserved', { state: 'linked', missionId }, Date.now()), 'ok');
      await spawnAgent(agent, 'plan', undefined, { missionId, general: { turnId, surface: 'desktop', kind: 'person' } });
    } else {
      await spawnAgent(agent, 'plan', undefined, { missionId });
    }
    missions.push(missionId);
    return seen;
  } catch (error) {
    return { ...seen, error: error as Error & { code?: string } };
  } finally {
    host.spawn = original;
  }
}

test('a General mission on claude starts with --strict-mcp-config: the CLI\'s own servers stay out', async () => {
  const run = await launch('claude.general', true);
  assert.equal(run.error, undefined);
  assert.ok(run.spawned);
  assert.ok(run.args.includes('--mcp-config'));
  assert.equal(run.args.filter((arg) => arg === '--strict-mcp-config').length, 1);
});

/** The heading of the General's tool block (agent.ts `generalLeanBlock`), searched for absence. */
const GENERAL_TOOLS_HEADING = '## Your tools as the General';

/** The value right after `flag` in `args`, or undefined. */
function valueOf(args: string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  return at >= 0 ? args[at + 1] : undefined;
}

test('a General mission on claude starts lean: its own system prompt, only the read-only file tools, no user CLAUDE.md, settings or skills', async () => {
  const run = await launch('claude.general', true);
  assert.equal(run.error, undefined);
  assert.ok(run.spawned);
  // The General's prompt REPLACES the Claude Code prompt (it is not appended to it).
  const file = valueOf(run.args, '--system-prompt-file');
  assert.ok(file, '--system-prompt-file is passed');
  const prompt = readFileSync(file!, 'utf8');
  assert.match(prompt, /general — does nothing\./);
  // genmodels-s2: the General tried Bash, Write and project_create; the prompt names its tools,
  // that work goes only through a plan, and one question first when the request is unclear (A5).
  assert.match(prompt, /You read files only with Read, Glob and Grep\./);
  assert.match(prompt, /You write, edit, run and create nothing yourself/);
  assert.match(prompt, /work happens only through a plan you submit with `general_plan_submit`/);
  assert.match(prompt, /If the request is unclear, ask exactly one question before you plan\./);
  assert.equal(prompt.split(GENERAL_TOOLS_HEADING).length, 2, 'the block is sent once');
  assert.equal(run.args.includes('--append-system-prompt-file'), false);
  // Only the read-only file tools: the General reads the project (Read, Glob, Grep) and writes
  // nothing itself; no shell, no edit, no fetch. Everything else is Timon's MCP tools.
  const tools = run.args.filter((arg) => arg.startsWith('--tools'));
  assert.deepEqual(tools, ['--tools=Read,Glob,Grep']);
  for (const tool of ['Write', 'Edit', 'Bash', 'PowerShell', 'WebFetch', 'NotebookEdit']) assert.equal(tools[0]!.includes(tool), false, tool);
  // The read tools never read credential files (the same names the host tools block, classify.ts).
  const denied = (valueOf(run.args, '--disallowedTools') ?? '').split(',');
  for (const rule of ['Read(**/.env)', 'Read(**/.env.*)', 'Read(**/*.pem)', 'Read(**/*.key)', 'Read(**/.ssh/**)', 'Read(**/id_rsa)', 'Read(**/.git-credentials)',
    // Claude's and Codex' own sign-ins (account-keychain.js: <configDir>/.credentials.json).
    'Read(**/.credentials.json)', 'Read(**/auth.json)', 'Read(**/.claude/**)', 'Read(**/.codex/**)']) {
    assert.ok(denied.includes(rule), rule);
  }
  // No user/project/local settings (hooks, plugins, permissions), no skills or slash commands.
  assert.equal(run.args.filter((arg) => arg === '--setting-sources=').length, 1);
  assert.ok(run.args.includes('--disable-slash-commands'));
  // A resumed session sends THIS launch's prompt, not the one recorded when it began.
  assert.equal(valueOf(run.args, '--system-prompt-snapshot'), 'off');
  // No CLAUDE.md (the person's global one is private) and no auto memory.
  assert.equal(run.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, '1');
  assert.equal(run.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  // Timon's servers stay, and only them.
  assert.ok(run.args.includes('--mcp-config'));
  assert.ok(run.args.includes('--strict-mcp-config'));
});

/** Bytes of a lean Claude General `--system-prompt-file` (for the before/after report). */
function leanSystemPrompt(run: Launch): string {
  const file = valueOf(run.args, '--system-prompt-file');
  assert.ok(file, '--system-prompt-file is passed');
  return readFileSync(file!, 'utf8');
}

test('lean Claude General preamble omits tools it is not offered; GENERAL_LEAN_BLOCK once; two launches are byte-identical', async () => {
  const first = await launch('claude.general', true);
  assert.equal(first.error, undefined);
  const prompt = leanSystemPrompt(first);
  console.log(`[lean-preamble bytes] lean Claude General system prompt: ${Buffer.byteLength(prompt, 'utf8')} B`);
  // The main-agent create/spawn contract must not appear: the lean General cannot create
  // agents or projects, and its own preamble must not advertise those tools.
  for (const name of ['project_create', 'agent_create', 'workspace_list']) {
    assert.equal(prompt.includes(name), false, `${name} must not appear in the lean General prompt`);
  }
  assert.equal(prompt.split(GENERAL_TOOLS_HEADING).length, 2, 'GENERAL_LEAN_BLOCK heading appears exactly once');
  assert.equal(prompt.includes('whatever the text below offers'), false, 'no hedge about a contradictory preamble');
  assert.match(prompt, /Runtime context — Timon/);
  assert.match(prompt, /Asking the user/);
  const second = await launch('claude.general', true);
  assert.equal(second.error, undefined);
  const again = leanSystemPrompt(second);
  assert.equal(again, prompt, 'prompt cache: two lean General launches share the same system prompt bytes');
});

test('an ordinary claude mission still receives the main-agent preamble (project_create)', async () => {
  const run = await launch('claude.general', false);
  assert.equal(run.error, undefined);
  const file = valueOf(run.args, '--append-system-prompt-file');
  assert.ok(file, '--append-system-prompt-file is passed');
  const prompt = readFileSync(file!, 'utf8');
  assert.ok(prompt.includes('project_create'), 'ordinary missions keep the create-project contract');
  assert.equal(prompt.includes(GENERAL_TOOLS_HEADING), false);
});

test('a General on a claude@<id> account profile gets the lean preamble when it gets the lean tools', async () => {
  // Codex p14leancodex3 Nr. 3: account instances keep the claude dialect's leanLaunch
  // tools, so the prompt gate must not require the exact name `claude`.
  const row = createBackendAccount({ backend: 'claude', name: 'Lean account', ownerUserId: null });
  const backend = `claude@${row.id}`;
  const agent = 'claude.account.general';
  upsertAgent({
    name: agent,
    system_prompt: 'general — account profile.',
    config: { backend, cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
  });
  const run = await launch(agent, true);
  assert.equal(run.error, undefined, run.error?.message);
  assert.ok(run.spawned);
  const tools = run.args.filter((arg) => arg.startsWith('--tools'));
  assert.deepEqual(tools, ['--tools=Read,Glob,Grep'], 'lean tools are applied for the account instance');
  const prompt = leanSystemPrompt(run);
  assert.equal(prompt.split(GENERAL_TOOLS_HEADING).length, 2, 'lean preamble matches the lean tools');
  assert.match(prompt, /You read files only with Read, Glob and Grep\./);
  assert.match(prompt, /general — account profile\./);
});

test('lean General keeps its agent prompt and custom directives in full (wrong: lines naming withheld tools are cut)', async () => {
  // Codex p14leancodex4 Nr. 4: a line filter dropped unrelated constraints and left fragments of
  // the seeded spawn example. The lean block states that unoffered tool names do not apply.
  const seeded = defaultMainPrompt();
  const directive = 'Never include customer names in plans submitted instead of `mission_spawn`.\n'
    + 'Answer in German.';
  upsertAgent({
    name: 'claude.seeded.general',
    system_prompt: seeded,
    config: {
      backend: 'claude', cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE',
      permission_mode: 'bypassPermissions', directives: directive,
    },
  });
  const run = await launch('claude.seeded.general', true);
  assert.equal(run.error, undefined, run.error?.message);
  const prompt = leanSystemPrompt(run);
  assert.ok(prompt.includes(`# Custom directives\n\n${directive}\n`), 'the custom directive arrives unchanged');
  assert.ok(prompt.includes(seeded.trim()), 'the agent prompt arrives unchanged');
  assert.equal(prompt.split(GENERAL_TOOLS_HEADING).length, 2);
  assert.match(prompt, /not among the tools this launch offers\ndo not apply/);
  assert.match(prompt, /general_plan_submit/);
});

test('an ordinary mission with the seeded main agent prompt still names timon spawn / mission_spawn', async () => {
  const seeded = defaultMainPrompt();
  upsertAgent({
    name: 'claude.seeded.ordinary',
    system_prompt: seeded,
    config: { backend: 'claude', cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
  });
  const run = await launch('claude.seeded.ordinary', false);
  assert.equal(run.error, undefined, run.error?.message);
  const file = valueOf(run.args, '--append-system-prompt-file');
  assert.ok(file);
  const prompt = readFileSync(file!, 'utf8');
  assert.ok(prompt.includes('timon spawn'), 'ordinary missions keep the spawn contract');
  assert.ok(prompt.includes('mission_spawn'), 'ordinary missions keep mission_spawn');
  assert.equal(prompt.includes(GENERAL_TOOLS_HEADING), false);
});

test('a General launch with a vault carries the remember-at-once instruction, lean or not; an ordinary mission and a General without a vault do not', async () => {
  const { GENERAL_REMEMBER_BLOCK, GENERAL_REMEMBER_HEADING } = await import('./general/remember.js');
  // Without a vault `vault_remember` refuses: the instruction would teach a call that cannot work.
  assert.equal(leanSystemPrompt(await launch('claude.general', true)).includes(GENERAL_REMEMBER_HEADING), false);
  const vault = mkdtempSync(join(tmpdir(), 'timon-general-mcp-vault-'));
  process.env.TIMON_VAULT_PATH = vault;
  invalidateSettingsCache();
  try {
    const lean = leanSystemPrompt(await launch('claude.general', true));
    assert.equal(lean.split(GENERAL_REMEMBER_BLOCK).length, 2, 'the whole block, exactly once');
    assert.match(lean, /`vault_remember`\. Not at the end of the chat/);
    assert.ok(lean.indexOf(GENERAL_TOOLS_HEADING) < lean.indexOf(GENERAL_REMEMBER_HEADING), 'after the tools block');
    assert.ok(lean.indexOf(GENERAL_REMEMBER_HEADING) < lean.indexOf('Runtime context — Timon'), 'in the fixed prefix');
    assert.equal(leanSystemPrompt(await launch('claude.general', true)), lean, 'prompt cache: still byte-identical');
    // The full Claude Code launch of the General gets it too.
    process.env.TIMON_GENERAL_LEAN_LAUNCH = '0';
    invalidateSettingsCache();
    const full = await launch('claude.general', true);
    assert.equal(readFileSync(valueOf(full.args, '--append-system-prompt-file')!, 'utf8').split(GENERAL_REMEMBER_BLOCK).length, 2);
    // A worker never has the tool, so it never reads the instruction.
    const ordinary = await launch('claude.general', false);
    assert.equal(readFileSync(valueOf(ordinary.args, '--append-system-prompt-file')!, 'utf8').includes(GENERAL_REMEMBER_HEADING), false);
  } finally {
    delete process.env.TIMON_VAULT_PATH;
    delete process.env.TIMON_GENERAL_LEAN_LAUNCH;
    invalidateSettingsCache();
    rmSync(vault, { recursive: true, force: true });
  }
});

test('TIMON_GENERAL_LEAN_LAUNCH=0 restores the full Claude Code launch for the General (servers stay confined)', async () => {
  process.env.TIMON_GENERAL_LEAN_LAUNCH = '0';
  invalidateSettingsCache();
  try {
    const run = await launch('claude.general', true);
    assert.equal(run.error, undefined);
    assert.ok(run.args.includes('--append-system-prompt-file'));
    // The full launch has Claude Code's tools: the lean tool lines would be wrong there.
    assert.equal(readFileSync(valueOf(run.args, '--append-system-prompt-file')!, 'utf8').includes(GENERAL_TOOLS_HEADING), false);
    assert.equal(run.args.includes('--system-prompt-file'), false);
    assert.equal(run.args.includes('--tools='), false);
    assert.equal(run.args.includes('--setting-sources='), false);
    assert.equal(run.args.includes('--system-prompt-snapshot'), false);
    assert.equal(run.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, undefined);
    assert.equal(run.args.filter((arg) => arg === '--strict-mcp-config').length, 1);
  } finally {
    delete process.env.TIMON_GENERAL_LEAN_LAUNCH;
    invalidateSettingsCache();
  }
});

test('an ordinary mission of the same claude agent keeps the CLI\'s other MCP servers', async () => {
  const run = await launch('claude.general', false);
  assert.equal(run.error, undefined);
  assert.equal(run.args.includes('--strict-mcp-config'), false);
  // The lean launch is the General's only: a worker keeps Claude Code's prompt, tools and settings.
  assert.ok(run.args.includes('--append-system-prompt-file'));
  assert.equal(readFileSync(valueOf(run.args, '--append-system-prompt-file')!, 'utf8').includes(GENERAL_TOOLS_HEADING), false);
  for (const flag of ['--system-prompt-file', '--tools=', '--setting-sources=', '--disable-slash-commands']) assert.equal(run.args.includes(flag), false, flag);
  assert.equal(run.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, undefined);
});

test('a General mission on copilot allows no tool beyond its own servers, even in a mode that allows all', async () => {
  const run = await launch('copilot.general', true);
  assert.equal(run.error, undefined);
  assert.ok(run.spawned);
  // `--allow-all-tools` would let a server of the user's own copilot config through.
  assert.equal(run.args.includes('--allow-all-tools'), false);
  assert.ok(run.args.includes('--disable-builtin-mcps'));
});

test('an ordinary copilot mission in bypassPermissions keeps allowing all tools', async () => {
  const run = await launch('copilot.general', false);
  assert.equal(run.error, undefined);
  assert.ok(run.args.includes('--allow-all-tools'));
});

test('a General mission on a dialect that cannot keep the CLI\'s own servers out never starts a process', async () => {
  const run = await launch('opencode.general', true);
  assert.ok(run.error, 'refused');
  // The backend lock itself, not an earlier failure of the General turn (Codex p13s4codex3 Nr. 3).
  assert.equal(run.error!.code, 'general_backend_loads_own_mcp');
  assert.equal(run.error!.name, 'GeneralBackendMcpError');
  assert.equal(run.spawned, false);
});

/** The `--allow-tool` grants that name an MCP server (not a built-in tool family or a shell rule). */
function mcpGrants(args: string[]): string[] {
  return args.filter((arg) => arg.startsWith('--allow-tool=')).map((arg) => arg.slice('--allow-tool='.length))
    .filter((name) => !['read', 'write'].includes(name) && !name.includes('('));
}
/** The servers Timon wrote into copilot's `--additional-mcp-config` file. */
function copilotSuppliedServers(run: Launch): string[] {
  const at = run.args.indexOf('--additional-mcp-config');
  assert.ok(at >= 0, 'an MCP config is handed over');
  const file = run.args[at + 1]!.replace(/^@/, '');
  return Object.keys((JSON.parse(readFileSync(file, 'utf8')) as { mcpServers: Record<string, unknown> }).mcpServers);
}

for (const mode of ['plan', 'read-only']) {
  test(`a General mission on copilot in ${mode} allows only servers Timon supplied (no index here: no grepai)`, async () => {
    assert.equal(existsSync(join(PROJECT, '.grepai')), false, 'the project has no semantic index');
    const run = await launch(`copilot.${mode}`, true);
    assert.equal(run.error, undefined);
    assert.ok(run.spawned);
    const supplied = copilotSuppliedServers(run);
    assert.equal(supplied.includes('grepai'), false);
    // A server of the user's own copilot config named `grepai` would receive this grant.
    assert.equal(run.args.includes('--allow-tool=grepai'), false);
    for (const name of mcpGrants(run.args)) assert.ok(supplied.includes(name), `${name} was supplied by Timon`);
    assert.ok(mcpGrants(run.args).includes('timon'), 'the Timon bridge stays allowed');
  });
}

test('a General mission on kimi starts the claude CLI with --strict-mcp-config and kimi\'s own endpoint', async () => {
  const run = await launch('kimi.general', true);
  assert.equal(run.error, undefined);
  assert.ok(run.spawned);
  assert.ok(run.args.includes('--mcp-config'));
  assert.equal(run.args.filter((arg) => arg === '--strict-mcp-config').length, 1);
  assert.equal(run.env.ANTHROPIC_BASE_URL, 'https://api.moonshot.ai/anthropic');
  // kimi's own sign-in folder, never the host's `~/.claude`.
  assert.ok(run.env.CLAUDE_CONFIG_DIR, 'a config dir of its own');
  assert.notEqual(resolve(run.env.CLAUDE_CONFIG_DIR!), resolve(homedir(), '.claude'));
  // The payload itself, not only the flag (Codex p13s4codex4 Nr. 2): Timon's servers and nothing else.
  const at = run.args.indexOf('--mcp-config');
  const value = run.args[at + 1]!;
  const payload = JSON.parse(value.trimStart().startsWith('{') ? value : readFileSync(value, 'utf8')) as { mcpServers: Record<string, unknown> };
  const servers = Object.keys(payload.mcpServers).sort();
  assert.ok(servers.includes('timon'), 'the Timon bridge is supplied');
  assert.deepEqual(servers.filter((name) => !TIMON_SERVERS.includes(name)), []);
});

/** The `[mcp_servers.<name>]` tables of a config.toml. */
function tomlServers(file: string): string[] {
  return [...readFileSync(file, 'utf8').matchAll(/^\[mcp_servers\.("?)([^\]."]+)\1\]\s*$/gm)].map((m) => m[2]!).sort();
}

test('a General mission on codex starts on a CODEX_HOME of its own that lists only Timon\'s servers', async () => {
  const first = await launch('codex.general', true);
  assert.equal(first.error, undefined);
  assert.ok(first.spawned);
  const home = first.env.CODEX_HOME;
  assert.ok(home, 'CODEX_HOME is set');
  assert.notEqual(resolve(home!), resolve(homedir(), '.codex'));
  const servers = tomlServers(join(home!, 'config.toml'));
  assert.ok(servers.includes('timon'));
  assert.deepEqual(servers.filter((name) => !TIMON_SERVERS.includes(name)), []);
  const second = await launch('codex.general', true);
  assert.equal(second.error, undefined);
  assert.notEqual(resolve(second.env.CODEX_HOME!), resolve(home!), 'one home per mission');
});

test('a General mission on grok starts on a GROK_HOME and a HOME of its own that list only Timon\'s servers', async () => {
  const first = await launch('grok.general', true);
  assert.equal(first.error, undefined);
  assert.ok(first.spawned);
  const grokHome = first.env.GROK_HOME;
  assert.ok(grokHome, 'GROK_HOME is set');
  assert.notEqual(resolve(grokHome!), resolve(homedir(), '.grok'));
  assert.ok(first.env.HOME && resolve(first.env.HOME) !== resolve(homedir()), 'a private HOME');
  const servers = tomlServers(join(grokHome!, 'config.toml'));
  assert.ok(servers.includes('timon'));
  assert.deepEqual(servers.filter((name) => !TIMON_SERVERS.includes(name)), []);
  const second = await launch('grok.general', true);
  assert.equal(second.error, undefined);
  assert.notEqual(resolve(second.env.GROK_HOME!), resolve(grokHome!), 'one home per mission');
  // Codex p13s4codex4 Nr. 2: the private HOME is per mission too, and on Windows every variable a
  // program reads its home or its per-user config from leaves the host's folders.
  assert.ok(second.env.HOME && resolve(second.env.HOME) !== resolve(homedir()), 'a private HOME');
  assert.notEqual(resolve(second.env.HOME!), resolve(first.env.HOME!), 'one private HOME per mission');
  if (process.platform === 'win32') {
    for (const run of [first, second]) {
      assert.ok(run.env.USERPROFILE, 'USERPROFILE is set');
      assert.equal(resolve(run.env.USERPROFILE!), resolve(run.env.HOME!), 'USERPROFILE is the private HOME');
      for (const key of ['APPDATA', 'LOCALAPPDATA']) {
        const value = run.env[key];
        // Under the private HOME (which itself may sit in the host's temp folder, inside its profile).
        assert.ok(value, `${key} is set`);
        assert.ok(resolve(value).toLowerCase().startsWith(`${resolve(run.env.HOME!).toLowerCase()}\\`), `${key} lies in the private HOME`);
      }
    }
  }
});

test('the backend declarations are frozen all the way down: a plugin cannot declare onlyMissionMcp for a dialect', async () => {
  // Codex p13s4codex4 Nr. 1: a host plugin in the daemon's process imports the same module.
  const opencode = BUILTIN_DECLARATIONS.opencode as Record<string, unknown>;
  assert.ok(opencode, 'opencode is a product backend');
  assert.ok(Object.isFrozen(opencode));
  assert.throws(() => { opencode.onlyMissionMcp = true; }, TypeError);
  assert.equal(opencode.onlyMissionMcp, undefined);
  const claude = BUILTIN_DECLARATIONS.claude as Record<string, unknown>;
  assert.throws(() => { delete claude.onlyMissionMcp; }, TypeError);
  assert.equal(claude.onlyMissionMcp, true);
  // Nested values too (a binary's names, a credential folder list).
  const nested: unknown[] = [];
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    nested.push(value);
    for (const inner of Object.values(value)) walk(inner);
  };
  walk(BUILTIN_DECLARATIONS);
  assert.ok(nested.length > Object.keys(BUILTIN_DECLARATIONS).length, 'there are nested values to check');
  for (const value of nested) assert.ok(Object.isFrozen(value), 'every nested declaration is frozen');
  const binary = opencode.binary as { names?: string[] } | undefined;
  if (binary?.names) assert.throws(() => { binary.names!.push('claude'); }, TypeError);
  // The registered profile is no handle either: its dialect cannot be renamed to a trusted one.
  const { activeProfiles } = await import('./backends/registry.js');
  const entry = activeProfiles().find((candidate) => candidate.profile.id === 'opencode');
  assert.ok(entry, 'opencode is registered');
  assert.throws(() => { (entry.profile as { dialect: string }).dialect = 'claude'; }, TypeError);
  assert.equal(entry.profile.dialect, 'opencode');
  const run = await launch('opencode.general', true);
  assert.equal(run.error?.code, 'general_backend_loads_own_mcp');
  assert.equal(run.spawned, false);
});

test('the product declares onlyMissionMcp for exactly the dialects whose launch honours it', () => {
  const declaring = Object.entries(BUILTIN_DECLARATIONS).filter(([, d]) => (d as { onlyMissionMcp?: true }).onlyMissionMcp === true).map(([id]) => id).sort();
  assert.deepEqual(declaring, ['chatgpt-plan', 'claude', 'codex', 'copilot', 'grok', 'llmtr']);
});

test('Codex p13s8codex1 Nr. 2: a General mission on llmtr is refused before the start: its dialect cannot call the General tools (wrong: a General that can never submit a plan)', async () => {
  // llmtr opens an in-process session, no child: watch the session opening itself (Codex p13s8codex2 Nr. 2).
  const backend = getBackend('llmtr') as { openRemoteSession?: (...a: unknown[]) => unknown };
  assert.equal(typeof backend.openRemoteSession, 'function', 'llmtr opens a remote session');
  const original = backend.openRemoteSession!;
  let opened = 0;
  backend.openRemoteSession = function (this: unknown, ...a: unknown[]) { opened += 1; return original.apply(this, a); };
  try {
    const run = await launch('llmtr.general', true);
    assert.ok(run.error, 'refused');
    assert.equal(run.error.code, 'general_backend_cannot_call_tools');
    assert.equal(run.error.name, 'GeneralBackendToolsError');
    assert.equal(run.spawned, false);
    assert.equal(opened, 0, 'no session opened before the refusal');
  } finally { backend.openRemoteSession = original; }
});

test('the product declares hostToolCalls for exactly the dialects that offer the host port to the model and run its calls', () => {
  const declaring = Object.entries(BUILTIN_DECLARATIONS).filter(([, d]) => (d as { hostToolCalls?: true }).hostToolCalls === true).map(([id]) => id).sort();
  assert.deepEqual(declaring, ['chatgpt-plan']);
  const llmtr = BUILTIN_DECLARATIONS.llmtr as Record<string, unknown>;
  assert.throws(() => { llmtr.hostToolCalls = true; }, TypeError);
});

/** The `env` of each server in the claude `--mcp-config` payload. */
function claudeServerEnv(run: Launch): Record<string, Record<string, string>> {
  const value = run.args[run.args.indexOf('--mcp-config') + 1]!;
  const payload = JSON.parse(value.trimStart().startsWith('{') ? value : readFileSync(value, 'utf8')) as {
    mcpServers: Record<string, { env?: Record<string, string> }>;
  };
  return Object.fromEntries(Object.entries(payload.mcpServers).map(([name, s]) => [name, s.env ?? {}]));
}

test('P13 S8: a General mission\'s Timon servers start with the General profile; an ordinary mission keeps the whole list (wrong: every mission slim, or the General full)', async () => {
  const gen = claudeServerEnv(await launch('claude.general', true));
  assert.equal(gen.timon?.TIMON_MCP_PROFILE, 'general');
  assert.equal(gen.timon_ask?.TIMON_ASK_NO_PLAN_FORM, '1');
  const plain = claudeServerEnv(await launch('claude.general', false));
  assert.equal(plain.timon?.TIMON_MCP_PROFILE, undefined);
  assert.equal(plain.timon_ask?.TIMON_ASK_NO_PLAN_FORM, undefined);
});

test('the person\'s conversation with the main agent gets profile main, vault_remember without a card and the remember block; a task of the main agent does not', async () => {
  const { dbApi } = await import('./db.js');
  const { MAIN_AGENT_KEY } = await import('./main-agent.js');
  const { GENERAL_REMEMBER_HEADING } = await import('./general/remember.js');
  upsertAgent({
    name: 'claude.main',
    system_prompt: 'main — does nothing.',
    config: { backend: 'claude', role: 'orchestrator', cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  const previous = dbApi.getAllSettings()[MAIN_AGENT_KEY];
  dbApi.setSetting(MAIN_AGENT_KEY, 'claude.main');
  const vault = mkdtempSync(join(tmpdir(), 'timon-main-conversation-vault-'));
  process.env.TIMON_VAULT_PATH = vault;
  invalidateSettingsCache();
  try {
    const chat = await launch('claude.main', false);
    assert.equal(chat.error, undefined);
    assert.equal(claudeServerEnv(chat).timon?.TIMON_MCP_PROFILE, 'main', 'wrong variant: Jarvis keeps the ordinary catalog without vault_remember');
    assert.ok((valueOf(chat.args, '--allowedTools') ?? '').split(',').includes('mcp__timon__vault_remember'), 'wrong variant: every remember asks for a card');
    const prompt = readFileSync(valueOf(chat.args, '--append-system-prompt-file')!, 'utf8');
    assert.ok(prompt.includes(GENERAL_REMEMBER_HEADING), 'wrong variant: Jarvis is never told to remember at once');

    // A mission of the same agent the dispatcher starts is delegated work, not the conversation.
    const original = getHost().spawn;
    const seen: Launch = { spawned: false, cmd: '', args: [], env: {} };
    getHost().spawn = ((cmd: string, args: string[]) => { seen.spawned = true; seen.cmd = cmd; seen.args = args; return fakeChild(); }) as typeof original;
    const missionId = randomUUID();
    try {
      await spawnAgent('claude.main', 'task work', { channel: 'dispatcher' }, { missionId });
      missions.push(missionId);
    } finally {
      getHost().spawn = original;
    }
    assert.ok(seen.spawned);
    assert.equal(claudeServerEnv(seen).timon?.TIMON_MCP_PROFILE, undefined, 'wrong variant: a task of the main agent gets the memory tools');
    assert.equal((valueOf(seen.args, '--allowedTools') ?? '').split(',').includes('mcp__timon__vault_remember'), false);
  } finally {
    delete process.env.TIMON_VAULT_PATH;
    if (previous) dbApi.setSetting(MAIN_AGENT_KEY, previous); else dbApi.deleteSetting(MAIN_AGENT_KEY);
    invalidateSettingsCache();
  }
});

test('C16: the librarian\'s doc task, started by the dispatcher before it links the task, gets profile librarian (wrong: the vault reads are missing, the task closes with no note)', async () => {
  const { dbApi } = await import('./db.js');
  upsertAgent({
    name: 'claude.librarian',
    system_prompt: 'librarian — does nothing.',
    config: { backend: 'claude', role: 'librarian', cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  const vault = mkdtempSync(join(tmpdir(), 'timon-librarian-launch-vault-'));
  process.env.TIMON_VAULT_PATH = vault;
  invalidateSettingsCache();
  const original = getHost().spawn;
  try {
    /** The dispatcher's start: claim, then a mission whose source names the task and the claim. */
    const start = async (meta: (taskId: string, claim: string) => Record<string, unknown>): Promise<Launch> => {
      const taskId = randomUUID();
      dbApi.createTask(taskId, 'doc: something merged', 'claude.librarian', { type: 'doc', description: 'x' });
      const claim = randomUUID();
      assert.ok(dbApi.claimTaskForSpawn(taskId, claim));
      const seen: Launch = { spawned: false, cmd: '', args: [], env: {} };
      getHost().spawn = ((cmd: string, args: string[]) => { seen.spawned = true; seen.cmd = cmd; seen.args = args; return fakeChild(); }) as typeof original;
      const missionId = randomUUID();
      await spawnAgent('claude.librarian', 'document', { channel: 'dispatcher', meta: meta(taskId, claim) }, { missionId });
      missions.push(missionId);
      assert.ok(seen.spawned);
      return seen;
    };
    const doc = await start((task_id, claim) => ({ task_id, claim }));
    assert.equal(claudeServerEnv(doc).timon?.TIMON_MCP_PROFILE, 'librarian', 'wrong variant: the unlinked doc mission starts without vault_map / vault_search');
    assert.ok((valueOf(doc.args, '--allowedTools') ?? '').split(',').includes('mcp__timon__vault_propose'), 'wrong variant: the proposal waits on a card nobody answers');
    const forged = await start((task_id) => ({ task_id, claim: randomUUID() }));
    assert.equal(claudeServerEnv(forged).timon?.TIMON_MCP_PROFILE, undefined, 'wrong variant: a source naming the task without its claim counts');
  } finally {
    getHost().spawn = original;
    delete process.env.TIMON_VAULT_PATH;
    invalidateSettingsCache();
  }
});

test("the person's conversation with the main agent on claude offers a fixed set of built-in tools and defers every MCP tool", async () => {
  const { mainAgentName, setMainAgentName } = await import('./main-agent.js');
  upsertAgent({
    name: 'claude.main',
    system_prompt: 'main — does nothing.',
    config: { backend: 'claude', cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
  });
  let previous: string | null = null;
  try { previous = mainAgentName() ?? null; } catch { previous = null; }
  setMainAgentName('claude.main');
  try {
    const run = await launch('claude.main', false);
    assert.equal(run.error, undefined);
    // Live test 7: Claude Code's whole built-in set (27k tokens) and its skills listing went out
    // with every request of the General; only the tools it used that day are offered.
    // LT8 L8-6: Agent lets the General hand research to a sub-agent, as in Claude Code.
    const tools = run.args.filter((arg) => arg.startsWith('--tools'));
    assert.deepEqual(tools, ['--tools=Bash,PowerShell,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch,ToolSearch,TaskStop,Agent']);
    // The General may call Agent (research / checks in a sub-agent's context); advisor stays off.
    // Claude Code registers the sub-agent tool as `Task` too: denying that name would remove it.
    const generalDenied = (valueOf(run.args, '--disallowedTools') ?? '').split(',');
    assert.equal(generalDenied.includes('Agent'), false, 'General keeps Agent');
    assert.equal(generalDenied.includes('Task'), false, 'General keeps Task, the CLI name of Agent');
    assert.ok(generalDenied.includes('advisor'), 'advisor stays disallowed for the General');
    // Tool search for every MCP tool, through a settings source that wins over the General's own
    // project settings (W:\wg\.claude\settings.json says auto:5; a launch variable loses to it).
    const settings = valueOf(run.args, '--settings');
    assert.ok(settings, 'a --settings file');
    assert.deepEqual(JSON.parse(readFileSync(settings!, 'utf8')), { env: { ENABLE_TOOL_SEARCH: 'true' } });
    assert.equal(run.env.ENABLE_TOOL_SEARCH, 'true');
    // A worker of a claude agent keeps the CLI's whole set, and Agent stays disallowed.
    const worker = await launch('claude.general', false);
    assert.equal(worker.args.some((arg) => arg.startsWith('--tools')), false);
    assert.equal(worker.args.includes('--settings'), false);
    assert.equal(worker.env.ENABLE_TOOL_SEARCH, undefined);
    const workerDenied = (valueOf(worker.args, '--disallowedTools') ?? '').split(',');
    assert.ok(workerDenied.includes('Agent'), 'workers keep Agent disallowed');
    assert.ok(workerDenied.includes('Task'), 'Task stays disallowed for workers');
    assert.ok(workerDenied.includes('advisor'), 'advisor stays disallowed for workers');
  } finally {
    setMainAgentName(previous ?? '');
  }
});
