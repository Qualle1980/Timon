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
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
// The profiles exist only when their CLI is found: stand-in files, nothing here executes them.
const BIN = mkdtempSync(join(tmpdir(), 'timon-general-mcp-bin-'));
for (const name of ['claude', 'copilot', 'opencode']) writeFileSync(join(BIN, process.platform === 'win32' ? `${name}.cmd` : name), '', { mode: 0o755 });
process.env.PATH = `${BIN}${delimiter}${process.env.PATH ?? ''}`;
const PROJECT = mkdtempSync(join(tmpdir(), 'timon-general-mcp-project-'));
process.on('exit', () => { for (const dir of [BIN, PROJECT]) rmSync(dir, { recursive: true, force: true }); });

const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
const { getHost } = await import('./host/index.js');
const { spawnAgent, upsertAgent, killAgent } = await import('./agent.js');
const { generalStore } = await import('./db.js');
const { BUILTIN_DECLARATIONS } = await import('./backends/builtin-declarations.js');
await mountOfficialProviders();

for (const backend of ['claude', 'copilot', 'opencode']) {
  upsertAgent({
    name: `${backend}.general`,
    system_prompt: 'general — does nothing.',
    // The modes that ask nothing: a CLI's own servers would be used without a card.
    config: { backend, cwd: PROJECT, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'bypassPermissions' },
  });
}

const OWNER = 'u-general-mcp';
const GENERAL_ID = 'g-general-mcp';
generalStore.ensureInstance({ id: GENERAL_ID, ownerUserId: OWNER, agentName: 'claude.general', now: Date.now() });
const missions: string[] = [];
after(() => { for (const id of missions) killAgent(id, { source: 'test' }); });

function fakeChild(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.pid = 4313;
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin.resume();
  child.kill = (() => { setImmediate(() => { child.emit('exit', 143); child.emit('close', 143); }); return true; }) as typeof child.kill;
  return child;
}

/** Launches `agent` once, as a General mission or an ordinary one, and returns the CLI's arguments. */
async function launch(agent: string, general: boolean): Promise<{ spawned: boolean; args: string[]; error?: Error }> {
  const host = getHost();
  const original = host.spawn;
  const seen = { spawned: false, args: [] as string[] };
  host.spawn = ((_cmd: string, args: string[]) => { seen.spawned = true; seen.args = args; return fakeChild(); }) as typeof host.spawn;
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
    return { ...seen, error: error as Error };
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
  // Not a read-only-tools launch: the General keeps its built-in set.
  assert.equal(run.args.includes('--tools='), false);
});

test('an ordinary mission of the same claude agent keeps the CLI\'s other MCP servers', async () => {
  const run = await launch('claude.general', false);
  assert.equal(run.error, undefined);
  assert.equal(run.args.includes('--strict-mcp-config'), false);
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
  assert.match(run.error!.message, /General/);
  assert.equal(run.spawned, false);
});

test('the product declares onlyMissionMcp for exactly the dialects whose launch honours it', () => {
  const declaring = Object.entries(BUILTIN_DECLARATIONS).filter(([, d]) => (d as { onlyMissionMcp?: true }).onlyMissionMcp === true).map(([id]) => id).sort();
  assert.deepEqual(declaring, ['chatgpt-plan', 'claude', 'codex', 'copilot', 'grok', 'llmtr']);
});
