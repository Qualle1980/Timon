/**
 * A launch held back because a worker slot is busy or the commit budget is full
 * (`slot_busy`, `low_commit`) is a wait: the dispatcher tries the task again on a
 * later tick with a new mission (G3/C5, live test 2026-12-06). The first mission
 * row must not read as a failure nor as a crash: it ends `terminated` with the
 * cause `launch_deferred`. Any other refusal at launch keeps `failed` / `crash`.
 * No provider CLI runs: the refusal is thrown by the launch hook before any spawn.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import '../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const { upsertAgent, spawnAgent } = await import('./agent.js');
const { db, dbApi } = await import('./db.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
{
  const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
  await mountOfficialProviders();
}

const AGENT = 'launch-deferred-witness';
upsertAgent({ name: AGENT, system_prompt: 'witness, does nothing.', config: { cwd: tmpdir(), backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });

/** Launches a mission whose launch hook throws `err`, and returns its row. */
async function refusedLaunch(err: Error): Promise<{ status: string; exit_code: number | null; interrupted_reason: string | null }> {
  const before = new Set((db.prepare('SELECT id FROM missions WHERE agent_name = ?').all(AGENT) as { id: string }[]).map((r) => r.id));
  await assert.rejects(spawnAgent(AGENT, 'witness', undefined, { beforeLaunch: () => { throw err; } }), (e) => e === err);
  const rows = (db.prepare('SELECT id FROM missions WHERE agent_name = ?').all(AGENT) as { id: string }[]).filter((r) => !before.has(r.id));
  assert.equal(rows.length, 1, 'one mission row per launch');
  const m = dbApi.getMission(rows[0]!.id);
  assert.ok(m);
  return { status: m.status, exit_code: m.exit_code, interrupted_reason: m.interrupted_reason };
}

test('a busy worker slot at launch ends the mission as deferred, not failed nor crash (wrong: failed / crash, G3/C5)', async () => {
  const m = await refusedLaunch(new LaunchRefusedError('slot_busy', 'The worker slot w3 is taken by other work.', 'Wait for the slot to free, then retry.'));
  assert.equal(m.status, 'terminated');
  assert.equal(m.interrupted_reason, 'launch_deferred');
});

test('a full commit budget at launch is deferred the same way', async () => {
  const m = await refusedLaunch(new LaunchRefusedError('low_commit', 'Commit charge is full.', 'Wait, then retry.'));
  assert.equal(m.status, 'terminated');
  assert.equal(m.interrupted_reason, 'launch_deferred');
});

test('a refusal that is no wait still fails the mission as a crash', async () => {
  const m = await refusedLaunch(new LaunchRefusedError('fence_unavailable', 'The fence is down.', 'Repair the fence.'));
  assert.equal(m.status, 'failed');
  assert.equal(m.exit_code, -1);
  assert.equal(m.interrupted_reason, 'crash');
});
