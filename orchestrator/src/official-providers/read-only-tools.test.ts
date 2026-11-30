/**
 * `BuildSpawnOpts.readOnlyTools` on the claude dialect, built the way the daemon builds it (TODO #469,
 * #471): the built-in set is emptied, so neither `Bash` nor `Write` nor `Read` nor a tool a later CLI
 * adds is there, the agent's own grants cannot bring one back, and only `--mcp-config` servers load.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const { mountOfficialProviders, buildUnderSeal } = await import('../../tests/helpers/official-providers.js');
await mountOfficialProviders();
const { TIMON_HOME } = await import('../paths.js');
const { BUILTIN_DECLARATIONS } = await import('../backends/builtin-declarations.js');
const cwd = join(TIMON_HOME, 'project');
mkdirSync(cwd, { recursive: true });

const build = (missionId: string, cfg: Record<string, unknown>, readOnlyTools?: boolean) => buildUnderSeal('claude', {
  agentName: 'reader', missionId, systemPrompt: 'Prompt.', message: 'Hello.', resumeSession: null,
  cfg: { cwd, ...cfg }, ...(readOnlyTools === undefined ? {} : { readOnlyTools }),
});

/** Every `--tools` of a launch, in either spelling (`--tools a,b`, `--tools=a,b`). */
const toolsArgs = (args: readonly string[]): string[] => args.flatMap((arg, i) => {
  if (arg.startsWith('--tools=')) return [arg.slice('--tools='.length)];
  return arg === '--tools' ? [args[i + 1] ?? ''] : [];
});

test('a read-only-tools claude launch offers no built-in tool, file readers included, whatever the mode and the grants', async () => {
  for (const permission_mode of ['auto', 'bypassPermissions', 'acceptEdits']) {
    const spawn = await build(`ro-${permission_mode}`, { permission_mode, allowed_tools: ['Bash(timon:*)', 'Write', 'Edit', 'Read'] }, true);
    assert.deepEqual(toolsArgs(spawn.args), [''], permission_mode);
    // One argument: a separate `""` would be dropped by a Windows `.cmd` shim, and the variadic
    // `--tools` would then swallow whatever comes next.
    assert.ok(spawn.args.includes('--tools='));
    assert.equal(spawn.args.includes('--tools'), false);
    assert.match(spawn.args[spawn.args.indexOf('--tools=') + 1] ?? '--', /^--/);
    // The user's, the project's and the account's servers stay out: only `--mcp-config` loads.
    assert.ok(spawn.args.includes('--strict-mcp-config'), permission_mode);
    assert.ok(spawn.args.includes('--mcp-config'));
  }
});

test('an ordinary claude launch keeps the default built-in set and its other MCP servers', async () => {
  for (const spawn of [await build('ordinary', { permission_mode: 'auto' }), await build('ordinary-false', { permission_mode: 'auto' }, false)]) {
    assert.deepEqual(toolsArgs(spawn.args), []);
    assert.equal(spawn.args.includes('--strict-mcp-config'), false);
  }
});

test('P16d-11: a claude launch with Timon\'s servers only still has its permission tool and Timon\'s own servers (wrong: --strict-mcp-config drops the server the permission cards come through, and the mission dies at its first tool)', async () => {
  const strict = await buildUnderSeal('claude', {
    agentName: 'reader', missionId: 'strict-slot', systemPrompt: 'Prompt.', message: 'Hello.', resumeSession: null,
    cfg: { cwd, permission_mode: 'auto' }, onlyMissionMcp: true,
  });
  assert.equal(strict.args.filter((arg) => arg === '--strict-mcp-config').length, 1);
  // Everything Timon starts goes with `--mcp-config`, the one source the flag keeps.
  const value = strict.args[strict.args.indexOf('--mcp-config') + 1] ?? '';
  const config = JSON.parse(value.trimStart().startsWith('{') ? value : readFileSync(value, 'utf8')) as { mcpServers: Record<string, unknown> };
  const names = Object.keys(config.mcpServers);
  assert.ok(names.includes('timon'), names.join(','));
  const promptTool = strict.args[strict.args.indexOf('--permission-prompt-tool') + 1] ?? '';
  const server = /^mcp__(.+)__[^_].*$/.exec(promptTool)?.[1];
  assert.ok(server && names.includes(server), `the permission tool ${promptTool} is served by a server of --mcp-config (${names.join(',')})`);
  // The built-in tools are untouched: this is no read-only launch.
  assert.deepEqual(toolsArgs(strict.args), []);
});

test('the product declares readOnlyTools for the dialects that honour it, and for no other', () => {
  const declaring = Object.entries(BUILTIN_DECLARATIONS).filter(([, d]) => d.readOnlyTools === true).map(([id]) => id).sort();
  assert.deepEqual(declaring, ['claude', 'codex', 'copilot']);
});
