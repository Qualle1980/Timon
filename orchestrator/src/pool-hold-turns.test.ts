/**
 * PR A round 3, through the real turn path on a remote backend (nothing
 * spawned, nothing on the network): a message to a live session on a member
 * of the ChatGPT pool is refused while another member holds the pool, and an
 * older turn that ends does not erase a limit recorded after it started.
 */
import './test-home.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { getHost } = await import('./host/index.js');
const { spawnAgent, upsertAgent, sendToAgent, killAgent, getTurnState, interruptAgent, BackendExhaustedError } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { registerDialect, registerProfile } = await import('./backends/registry.js');
const { invalidateSettingsCache } = await import('./settings.js');
const { setUsageProbeForTest, RECHECK_INTERVAL_MS } = await import('./backend-recheck.js');
const { memoryDialect } = await import('../tests/helpers/example-dialects.js') as {
  memoryDialect: import('./backends/types.js').RemoteDialect;
};

const OWNER = 'pool-hold-turns-test';
const AGENT = 'pool-hold-witness';
const HOUR = 3_600_000;

invalidateSettingsCache();
const disposers = [registerDialect(OWNER, 'memory-remote', memoryDialect)];
// Draws on the Codex quota, like chatgpt-plan: a member of the ChatGPT pool.
disposers.push(registerProfile(OWNER, { id: 'memory-pool', dialect: 'memory-remote', label: 'pool', defaultModel: null, models: [], env: {}, usageFrom: 'codex' }));
// An ordinary provider whose turn takes a moment.
disposers.push(registerProfile(OWNER, { id: 'memory-slow', dialect: 'memory-remote', label: 'slow', defaultModel: null, models: [], env: { MEMORY_AGENT_DELAY_MS: '400' } }));
// An ordinary provider whose turn takes long enough to be stopped.
disposers.push(registerProfile(OWNER, { id: 'memory-stop', dialect: 'memory-remote', label: 'stop', defaultModel: null, models: [], env: { MEMORY_AGENT_DELAY_MS: '2000' } }));
// An ordinary provider whose turn fails without a limit or a sterile signature (HTTP 502).
disposers.push(registerProfile(OWNER, { id: 'memory-fail', dialect: 'memory-remote', label: 'fail', defaultModel: null, models: [], env: { MEMORY_AGENT_FAIL: 'prompt' } }));

upsertAgent({ name: AGENT, system_prompt: 'You are a witness.', config: { backend: 'memory-slow', cwd: tmpdir(), skills: [], mcp_servers: [], memory_scope: 'NONE' } });

const host = getHost();
const originalSpawn = host.spawn;
host.spawn = (() => { throw new Error('a remote backend must not spawn a process'); }) as typeof host.spawn;
setUsageProbeForTest(async () => null);
after(() => {
  host.spawn = originalSpawn;
  setUsageProbeForTest(null);
  for (const row of dbApi.listRunningMissions()) killAgent(row.id, { source: 'test' });
  for (const dispose of disposers.reverse()) dispose();
});

async function until(check: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const idle = (id: string) => getTurnState(id)?.turnActive === false;

test('live send: a codex hold refuses a message to a live session on another pool member (wrong: the exact-name gate lets it through)', async () => {
  const missionId = await spawnAgent(AGENT, 'hello', undefined, { explicitResume: null, backendOverride: 'memory-pool' });
  await until(() => idle(missionId), 'first turn ends');
  dbApi.setBackendCooldown('codex', Date.now() + HOUR, null, false, 'rate_limit');
  try {
    await assert.rejects(sendToAgent(missionId, 'again'), (err: unknown) => err instanceof BackendExhaustedError);
    assert.ok(dbApi.getBackendCooldown('codex'), 'the codex hold stays');
    assert.equal(dbApi.getBackendCooldown('memory-pool'), undefined, 'nothing recorded on the pool member');
  } finally {
    dbApi.clearBackendCooldown('codex');
    killAgent(missionId, { source: 'test' });
  }
});

test('turn end: a limit recorded after the turn started survives that turn\'s success (wrong: an older parallel turn erases it)', async () => {
  const missionId = await spawnAgent(AGENT, 'slow hello', undefined, { explicitResume: null });
  assert.equal(getTurnState(missionId)?.turnActive, true);
  await new Promise((r) => setTimeout(r, 20));
  dbApi.setBackendCooldown('memory-slow', Date.now() + HOUR, null, false, 'unavailable');
  try {
    await until(() => idle(missionId), 'turn ends');
    assert.equal(dbApi.getBackendCooldown('memory-slow')?.kind, 'unavailable', 'the newer limit stays');
  } finally {
    dbApi.clearBackendCooldown('memory-slow');
    killAgent(missionId, { source: 'test' });
  }
});

test('turn end: a FAILED turn (HTTP 502, no limit, not sterile) leaves an older hold in place (wrong: any non-sterile end clears it)', async () => {
  const realNow = Date.now;
  const at = realNow() - RECHECK_INTERVAL_MS - 1000;
  Date.now = () => at;
  try { dbApi.setBackendCooldown('memory-fail', at + HOUR, null, false, 'rate_limit'); } finally { Date.now = realNow; }
  // Past the re-check interval: this spawn is the trial of an ordinary provider.
  const missionId = await spawnAgent(AGENT, 'hello', undefined, { explicitResume: null, backendOverride: 'memory-fail' });
  try {
    await until(() => getTurnState(missionId)?.turnActive !== true, 'the failed turn ends');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(dbApi.getBackendCooldown('memory-fail')?.kind, 'rate_limit', 'the hold stays');
  } finally {
    dbApi.clearBackendCooldown('memory-fail');
    killAgent(missionId, { source: 'test' });
  }
});

test('turn end: a limit recorded before the turn started is lifted by its success (wrong: never lifted any more)', async () => {
  const realNow = Date.now;
  const at = realNow() - RECHECK_INTERVAL_MS - 1000;
  Date.now = () => at;
  try { dbApi.setBackendCooldown('memory-slow', at + HOUR, null, false, 'unavailable'); } finally { Date.now = realNow; }
  const missionId = await spawnAgent(AGENT, 'slow hello', undefined, { explicitResume: null });
  try {
    await until(() => idle(missionId), 'turn ends');
    assert.equal(dbApi.getBackendCooldown('memory-slow'), undefined);
  } finally {
    killAgent(missionId, { source: 'test' });
  }
});

test('turn end: a turn the owner STOPPED leaves an older hold in place (wrong: a cancelled turn, which may have sent nothing, clears it)', async () => {
  const realNow = Date.now;
  const at = realNow() - RECHECK_INTERVAL_MS - 1000;
  Date.now = () => at;
  try { dbApi.setBackendCooldown('memory-stop', at + HOUR, null, false, 'rate_limit'); } finally { Date.now = realNow; }
  // Past the re-check interval: this spawn is let through as the test, then stopped.
  const missionId = await spawnAgent(AGENT, 'slow hello', undefined, { explicitResume: null, backendOverride: 'memory-stop' });
  try {
    assert.equal(getTurnState(missionId)?.turnActive, true);
    await new Promise((r) => setTimeout(r, 200));
    const startedAt = Date.now();
    assert.equal(interruptAgent(missionId).status, 'interrupted');
    await until(() => getTurnState(missionId)?.turnActive !== true, 'the stopped turn ends');
    assert.ok(Date.now() - startedAt < 1500, 'cut by the stop, not answered');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(dbApi.getBackendCooldown('memory-stop')?.kind, 'rate_limit', 'the hold stays');
  } finally {
    dbApi.clearBackendCooldown('memory-stop');
    killAgent(missionId, { source: 'test' });
  }
});
