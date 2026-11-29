/**
 * Admission round 3, the dispatcher's slot reservation: taken after the task
 * routing is resolved and given back on every path, so a task whose agent
 * config cannot be read does not keep a slot until the daemon restarts; and a
 * started task holds its slot once (live), not twice (live and reserved).
 *
 * Fake host spawn (an idle node process), stand-in CLI, throwaway TIMON_HOME.
 */
import '../tests/helpers/no-load-gate.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-dispatcher-admission-test-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_MAX_PARALLEL = '8';
process.env.TIMON_DAY_MAX_PARALLEL = '8';
process.env.TIMON_BREAKER_ENABLED = '0';

const { db, dbApi } = await import('./db.js');
const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude');
await mountOfficialProviders();
const { getHost } = await import('./host/index.js');
const { upsertAgent, liveMissionCount } = await import('./agent.js');
const { agentConfig } = await import('./paths.js');
const { pendingStartCount } = await import('./admission.js');
const { startDispatcher } = await import('./dispatcher.js');

upsertAgent({
  name: 'slot-agent',
  system_prompt: 'slot witness, does nothing.',
  config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});
// An agent whose config file cannot be parsed: `resolveTaskRouting` throws on it.
const brokenConfig = agentConfig('slot-broken');
mkdirSync(dirname(brokenConfig), { recursive: true });
writeFileSync(brokenConfig, '{ not json');

const host = getHost();
const originalSpawn = host.spawn;
const children: ChildProcess[] = [];
host.spawn = (() => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  return child;
}) as unknown as typeof host.spawn;

after(async () => {
  db.prepare(`UPDATE tasks SET status = 'DONE' WHERE status <> 'DONE'`).run();
  await Promise.all(children.splice(0).map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once('close', () => resolve());
    child.kill();
  })));
  host.spawn = originalSpawn;
});

async function until(ok: () => boolean, ms = 8_000): Promise<void> {
  for (let waited = 0; waited < ms && !ok(); waited += 20) await new Promise((r) => setTimeout(r, 20));
  assert.ok(ok(), 'condition never reached');
}

test('a pass that throws while routing a task keeps no slot, and a started task holds its slot once (wrong: reserved before resolveTaskRouting, released nowhere, H1)', async () => {
  const base = pendingStartCount();
  const good = randomUUID();
  // The higher priority runs first: once it has its mission, the pass has reached the broken task.
  dbApi.createTask(good, 'starts fine', 'slot-agent', { type: 'chore', priority: 9, backendOverride: 'claude', fallbackBackendOverride: 'none' });
  const broken = randomUUID();
  dbApi.createTask(broken, 'its agent config is unreadable', 'slot-broken', { type: 'chore', priority: 0, backendOverride: 'claude', fallbackBackendOverride: 'none' });
  const stop = startDispatcher(3_600_000);
  try {
    await until(() => !!dbApi.getTask(good)?.mission_id);
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    stop();
  }
  assert.equal(liveMissionCount(), 1, 'the readable task runs');
  assert.equal(dbApi.getTask(broken)?.mission_id ?? null, null);
  assert.equal(pendingStartCount(), base, 'no reservation outlives the pass');
});
