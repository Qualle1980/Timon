/**
 * R3 (OpenAI account safeguards): a one-shot (the summary of a backend switch, a session replay,
 * dreaming) is a model request like any turn. On a backend held at a usage limit it is refused
 * before anything starts, pool-wide: codex and chatgpt-plan share one ChatGPT quota.
 * No provider is ever reached: the refusal comes before the launch, and the fake chatgpt-plan
 * refuses every fetch.
 */
import './test-home.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

await import('../tests/helpers/all-backends.js');
const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude', 'codex');
await mountOfficialProviders();
const { mountFakeChatgptPlan } = await import('../tests/helpers/chatgpt-plan-fake.js');
await mountFakeChatgptPlan();

const { dbApi, db } = await import('./db.js');
const { summarizeMission, OneShotAtLimitError } = await import('./summary.js');
const { upsertAgent } = await import('./agent.js');

upsertAgent({
  name: 'summary-at-limit',
  system_prompt: 'You are a witness.',
  config: { backend: 'claude', cwd: process.cwd(), skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'default' },
});

function missionWithTranscript(): string {
  const id = randomUUID();
  dbApi.createMission(id, 'summary-at-limit', 'talk');
  dbApi.insertEvent(id, 'user', { type: 'user', message: { content: 'Please plan the next step.' } });
  dbApi.insertEvent(id, 'assistant', { type: 'assistant', message: { content: [{ type: 'text', text: 'Here is the plan.' }] } });
  return id;
}

beforeEach(() => { db.prepare('DELETE FROM backend_cooldowns').run(); });

const HOUR = 3_600_000;

test('a summary on a backend at a usage limit is refused before any launch', async () => {
  dbApi.setBackendCooldown('codex', Date.now() + HOUR, '5h', false, 'rate_limit');
  await assert.rejects(
    summarizeMission(missionWithTranscript(), { llm: { backend: 'codex', model: null } }),
    (err: unknown) => err instanceof OneShotAtLimitError,
  );
});

test('an ESTIMATED limit on the ChatGPT pool still refuses after its estimate passed', async () => {
  dbApi.setBackendCooldown('codex', Date.now() - 1000, '5h', false, 'rate_limit');
  await assert.rejects(
    summarizeMission(missionWithTranscript(), { llm: { backend: 'codex', model: null } }),
    (err: unknown) => err instanceof OneShotAtLimitError,
  );
});

test('a limit on chatgpt-plan also refuses a one-shot on codex: one quota pool', async () => {
  dbApi.setBackendCooldown('chatgpt-plan', Date.now() + HOUR, '5h', false, 'rate_limit');
  await assert.rejects(
    summarizeMission(missionWithTranscript(), { llm: { backend: 'codex', model: null } }),
    (err: unknown) => err instanceof OneShotAtLimitError,
  );
});

test('a circuit-breaker outage is no usage limit: the one-shot is not refused for it', async () => {
  dbApi.setBackendCooldown('codex', Date.now() + HOUR, null, false, 'unavailable');
  await assert.rejects(
    summarizeMission(missionWithTranscript(), { llm: { backend: 'codex', model: null } }),
    (err: unknown) => !(err instanceof OneShotAtLimitError),
  );
});

test('a limit on claude@A does not refuse a one-shot on claude@B (wrong: claude@B refused while only claude@A is held)', async () => {
  const { createBackendAccount, accountInstance } = await import('./backends/accounts.js');
  const a = accountInstance(createBackendAccount({ backend: 'claude', name: 'OneShot-A', ownerUserId: null }));
  const b = accountInstance(createBackendAccount({ backend: 'claude', name: 'OneShot-B', ownerUserId: null }));
  dbApi.setBackendCooldown(a, Date.now() + HOUR, '5h', false, 'rate_limit');
  try {
    await summarizeMission(missionWithTranscript(), { llm: { backend: b, model: null } });
  } catch (err) {
    assert.ok(!(err instanceof OneShotAtLimitError), 'claude@B must not inherit claude@A\'s usage-limit hold');
  }
});

test('one-shot rechecks after prep (wrong: one-shot launches after a hold appears during preparation)', async () => {
  const { getBackend } = await import('./backends/index.js');
  const backend = getBackend('codex');
  const orig = backend.buildSpawn.bind(backend);
  // Hold appears while preparation is awaited — the first check already passed.
  // No real preparation: on a machine without a Codex sign-in it would throw
  // before the recheck this test is about.
  backend.buildSpawn = async () => {
    dbApi.setBackendCooldown('chatgpt-plan', Date.now() + HOUR, '5h', false, 'rate_limit');
    return { cmd: 'codex', args: [], initialStdin: null };
  };
  try {
    await assert.rejects(
      summarizeMission(missionWithTranscript(), { llm: { backend: 'codex', model: null } }),
      (err: unknown) => err instanceof OneShotAtLimitError,
    );
  } finally {
    backend.buildSpawn = orig;
  }
});
