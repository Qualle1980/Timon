/**
 * The General never changes provider on its own (LT8 2026-12-08): every
 * automatic fallback path asks `generalKeepsBackend`, which keeps the General
 * where it is and tells the person once per hold. A worker is unaffected.
 *
 * `npm test -- src/general-fallback.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { db, dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { generalKeepsBackend, isGeneralSeat, resetGeneralFallbackNoticesForTest } = await import('./general-fallback.js');

const config = { cwd: process.env.TIMON_HOME, backend: 'claude', model: 'opus', skills: [], mcp_servers: [], memory_scope: 'NONE' as const };
upsertAgent({ name: 'Jarvis', system_prompt: 'General.', config: { ...config, role: 'orchestrator' } });
upsertAgent({ name: 'worker-a', system_prompt: 'Worker.', config });
setMainAgentName('Jarvis');

function notices(): Array<{ title: string; body: string; kind: string }> {
  return (db.prepare(`SELECT payload FROM agent_messages WHERE kind = 'notification' ORDER BY rowid`).all() as Array<{ payload: string }>)
    .map((r) => JSON.parse(r.payload) as { title: string; body: string; kind: string });
}

test('the General keeps its backend and the person is told once per hold', () => {
  resetGeneralFallbackNoticesForTest();
  const before = notices().length;
  const until = Date.now() + 3600_000;
  dbApi.setBackendCooldown('claude', until, 'five_hour', true, 'rate_limit');
  assert.equal(isGeneralSeat('jarvis'), true);
  assert.equal(generalKeepsBackend('Jarvis', 'claude'), true);
  assert.equal(generalKeepsBackend('Jarvis', 'claude'), true, 'still kept, but not announced again');
  const sent = notices().slice(before);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.title, /General: claude blocked until/);
  assert.match(sent[0]!.body, /does not switch the General to another provider on its own/);
  assert.match(sent[0]!.body, /by hand/);
  assert.equal(sent[0]!.kind, 'action_required');
  // A new hold (another reopening) is announced again.
  dbApi.setBackendCooldown('claude', until + 60_000, 'five_hour', true, 'rate_limit');
  assert.equal(generalKeepsBackend('Jarvis', 'claude'), true);
  assert.equal(notices().length - before, 2);
  dbApi.clearBackendCooldown('claude');
});

test('a worker still falls back: nothing kept, nothing announced', () => {
  resetGeneralFallbackNoticesForTest();
  const before = notices().length;
  dbApi.setBackendCooldown('claude', Date.now() + 3600_000, 'five_hour', true, 'rate_limit');
  assert.equal(isGeneralSeat('worker-a'), false);
  assert.equal(generalKeepsBackend('worker-a', 'claude'), false);
  assert.equal(generalKeepsBackend(null, 'claude'), false);
  assert.equal(notices().length, before);
  dbApi.clearBackendCooldown('claude');
});
