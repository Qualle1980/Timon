/**
 * P14 S0 by the PRODUCTION path: the official chatgpt-plan provider mounted as the loader mounts
 * it (scripted Responses route and OAuth session only), a real `spawnAgent` → `openMissionSession`
 * → the remote host → the backend wrapper → the dialect. In shadow mode each request lands as a
 * content-free row under the mission and its logical turn key; off stores nothing.
 */
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
delete process.env.TIMON_HOST_TOOLS_ENABLED;
delete process.env.TIMON_CONTEXT_MODE;

const { setSetting, invalidateSettingsCache } = await import('../settings.js');
const { db, dbApi } = await import('../db.js');
const { officialContext } = await import('../../tests/helpers/official-providers.js');
const { spawnAgent, upsertAgent, killAgent } = await import('../agent.js');
const { createContextMeasureStore } = await import('./measure-store.js');

const PRIVATE = 'private words that must never be stored';
const bodies: string[] = [];
function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}
const scripted: typeof fetch = async (_input, init) => {
  bodies.push(String(init?.body ?? ''));
  return sse([
    { type: 'response.created' },
    { type: 'response.output_text.delta', delta: 'ok' },
    { type: 'response.completed', response: { usage: { input_tokens: 321, output_tokens: 4, input_tokens_details: { cached_tokens: 256 } } } },
  ]);
};
const active = { state: 'active' as const, sub: 'u', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
const oauthSession = {
  async startLogin() { return { authorizeUrl: 'https://auth.openai.com/x', attemptId: 'a', done: Promise.resolve(active) }; },
  async completeCallback() { return active; },
  async getAccessToken() { return { ok: true as const, accessToken: 'tok', expiresAt: Date.now() + 3600_000 }; },
  async logout() { return { remoteConfirmed: true }; },
  async status() { return active; },
};

const { ctx, dir } = await officialContext('provider-chatgpt-plan');
const entry = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href) as { apply(ctx: unknown): void };
const settings = ctx.settings as { get(key: string): unknown };
entry.apply({
  ...ctx,
  settings: { ...settings, get: (key: string) => (key === 'enabled' || key === 'backgroundConsent' ? true : settings.get(key)) },
  fetch: scripted,
  provider: { ...ctx.provider, oauthSession: () => oauthSession },
});

const AGENT = 'chatgpt-plan.shadow';
upsertAgent({
  name: AGENT,
  system_prompt: 'shadow tester.',
  config: { backend: 'chatgpt-plan', model: 'gpt-5', cwd: mkdtempSync(join(tmpdir(), 'timon-p14-shadow-')), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const missions: string[] = [];
after(() => {
  for (const id of missions) { try { killAgent(id, { source: 'test' }); } catch { /* ended */ } }
  setSetting('TIMON_CONTEXT_MODE', null);
  invalidateSettingsCache();
});

async function until<T>(read: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = read();
    if (v) return v;
    if (Date.now() - start > ms) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const store = createContextMeasureStore(db);
const turnDone = (missionId: string) => dbApi.listEvents(missionId).some((e: { type: string }) => e.type === 'result');

test('shadow: one content-free row per request under the mission and its turn key', async () => {
  setSetting('TIMON_CONTEXT_MODE', 'shadow');
  invalidateSettingsCache();
  const missionId = randomUUID();
  const before = bodies.length;
  await spawnAgent(AGENT, PRIVATE, undefined, { missionId });
  missions.push(missionId);
  await until(() => turnDone(missionId), 'the turn result');
  const rows = await until(() => { const r = store.list(missionId); return r.length > 0 ? r : null; }, 'a measurement');
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(row.backend.startsWith('chatgpt-plan'), true, row.backend);
  assert.equal(row.turn_key, `${missionId}:turn:1`);
  assert.deepEqual([row.attempt, row.turn, row.round, row.outcome], [1, 1, 0, 'ok']);
  assert.equal(row.request_bytes, Buffer.byteLength(bodies[before]!));
  assert.deepEqual([row.input_tokens, row.cached_input_tokens, row.output_tokens, row.usage_status], [321, 256, 4, 'partial']);
  assert.equal(JSON.stringify(rows).includes(PRIVATE), false);
});

test('off: nothing is measured', async () => {
  setSetting('TIMON_CONTEXT_MODE', null);
  invalidateSettingsCache();
  const missionId = randomUUID();
  await spawnAgent(AGENT, 'hello', undefined, { missionId });
  missions.push(missionId);
  await until(() => turnDone(missionId), 'the turn result');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(store.list(missionId).length, 0);
});
