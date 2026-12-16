/**
 * First-view readiness: project list + General conversation, independent of reconcile.
 *
 * `npm test -- --test-concurrency=2 src/boot-workspace.test.ts`
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const HOME = mkdtempSync(join(tmpdir(), 'timon-boot-workspace-'));
process.env.TIMON_HOME = HOME;
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/no-load-gate.js');

const { dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { MAIN_AGENT_KEY } = await import('./main-agent.js');
const {
  isWorkspaceReady, markWorkspaceReady, resetWorkspaceReadyForTests,
  readFirstViewData, primeFirstView, FIRST_VIEW_HISTORY_TAIL,
} = await import('./boot-workspace.js');
const { resetBootWorkForTests, whenBootWorkAllowed } = await import('./deferred-boot.js');

test('an empty home primes at once and releases deferred work', async () => {
  resetWorkspaceReadyForTests();
  resetBootWorkForTests();
  let released = false;
  whenBootWorkAllowed(() => { released = true; });
  assert.equal(isWorkspaceReady(), false);
  const marks: (string | null)[] = [];
  await primeFirstView({ mark: (s) => marks.push(s) });
  assert.equal(isWorkspaceReady(), true);
  assert.equal(released, true);
  assert.ok(marks.includes('first-view:projects'));
  assert.deepEqual(readFirstViewData(), { projects: 0, missionId: null, events: 0 });
});

test('with a General conversation the prime reads its first history page', async () => {
  resetWorkspaceReadyForTests();
  resetBootWorkForTests();
  upsertAgent({
    name: '_main',
    system_prompt: 'General.',
    config: { cwd: HOME, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  dbApi.setSetting(MAIN_AGENT_KEY, '_main');
  dbApi.upsertProject('acme', { name: 'Acme' });
  const id = randomUUID();
  dbApi.createMission(id, '_main', 'hello', { channel: 'web' });
  dbApi.setCurrentMainConversation(null, id);
  for (let i = 0; i < 5; i++) {
    dbApi.insertEvent(id, i % 2 === 0 ? 'user' : 'assistant', { text: `line ${i}` });
  }
  const data = readFirstViewData();
  assert.equal(data.projects, 1);
  assert.equal(data.missionId, id);
  assert.ok(data.events > 0);
  assert.ok(data.events <= FIRST_VIEW_HISTORY_TAIL);
  await primeFirstView();
  assert.equal(isWorkspaceReady(), true);
  try { rmSync(HOME, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('markWorkspaceReady is idempotent', () => {
  resetWorkspaceReadyForTests();
  resetBootWorkForTests();
  let n = 0;
  whenBootWorkAllowed(() => { n += 1; });
  markWorkspaceReady();
  markWorkspaceReady();
  assert.equal(n, 1);
});
