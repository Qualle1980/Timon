/**
 * PR A round 5: a turn passes the quota guard, then awaits its preparation
 * (`buildSealedSpawn`). A hold another turn records meanwhile on its ChatGPT
 * pool must stop it before the process starts, as the summary path does.
 * No provider is reached: `host.spawn` only counts.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

await import('../tests/helpers/all-backends.js');
const { mountOfficialProviders, stubCliBinaries, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('codex');
await stubCodexSignIn();
await mountOfficialProviders();

const { getHost } = await import('./host/index.js');
const { spawnAgent, upsertAgent, BackendExhaustedError } = await import('./agent.js');
const { dbApi, db } = await import('./db.js');
const { getBackend } = await import('./backends/index.js');
const { setUsageProbeForTest } = await import('./backend-recheck.js');

const HOUR = 3_600_000;
const AGENT = 'launch-hold-witness';

const host = getHost();
const originalSpawn = host.spawn;
let spawned = 0;
host.spawn = (() => { spawned++; throw new Error('the test never starts a process'); }) as typeof host.spawn;
setUsageProbeForTest(async () => null);

const codex = getBackend('codex');
const originalBuild = codex.buildSpawn;
let onPrepare: (() => void) | null = null;
codex.buildSpawn = (async (...args: Parameters<NonNullable<typeof originalBuild>>) => {
  await new Promise((r) => setTimeout(r, 20));
  onPrepare?.();
  return originalBuild!.apply(codex, args);
}) as typeof codex.buildSpawn;

after(() => {
  host.spawn = originalSpawn;
  codex.buildSpawn = originalBuild;
  setUsageProbeForTest(null);
});

upsertAgent({ name: AGENT, system_prompt: 'You are a witness.', config: { backend: 'codex', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' } });

test('a chatgpt-plan hold recorded while a codex turn prepares stops it before the process starts (wrong: spawned after the hold)', async () => {
  db.prepare('DELETE FROM backend_cooldowns').run();
  onPrepare = () => dbApi.setBackendCooldown('chatgpt-plan', Date.now() + HOUR, null, false, 'rate_limit');
  spawned = 0;
  try {
    await assert.rejects(spawnAgent(AGENT, 'hello', undefined, { explicitResume: null }), (err: unknown) => err instanceof BackendExhaustedError);
    assert.equal(spawned, 0, 'no process started');
  } finally {
    onPrepare = null;
    db.prepare('DELETE FROM backend_cooldowns').run();
  }
});

test('control: with no hold recorded meanwhile, the same turn reaches the spawn', async () => {
  db.prepare('DELETE FROM backend_cooldowns').run();
  spawned = 0;
  await assert.rejects(spawnAgent(AGENT, 'hello', undefined, { explicitResume: null }), /the test never starts a process/);
  assert.equal(spawned, 1, 'the launch went as far as the spawn');
});
