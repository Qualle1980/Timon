/**
 * Codex p13s8codex1 Nr. 5 — the ChatGPT-plan General reaches its tools by the PRODUCTION path:
 * the official chatgpt-plan provider mounted as the loader mounts it (scripted Responses route and
 * OAuth session only), a real `spawnAgent` of a General mission → `spawnTurn` → `openMissionSession`
 * with the General source → `missionToolPort` → the P11 executor → a route-scoped token on the
 * daemon's own loopback → the auth middleware and the General route. Nothing hands the dialect a port
 * by hand: if `spawnTurn` stopped passing the source, no tool would be offered and the plan would
 * never land in the store.
 */
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
delete process.env.TIMON_HOST_TOOLS_ENABLED;

const { setSetting, invalidateSettingsCache } = await import('../settings.js');
setSetting('TIMON_GENERAL', 'shadow');
invalidateSettingsCache();

const { db, dbApi, generalStore } = await import('../db.js');
const { createTestAccount } = await import('../../tests/helpers/accounts.js');
const { hashPassword } = await import('../users/password.js');
const { createDaemonAuthMiddleware } = await import('../plugins-bundled/http/auth.js');
const { registerGeneralEvidenceRoutes } = await import('../plugins-bundled/general/evidence-routes.js');
const { recordListenAddresses } = await import('../api-url.js');
const { officialContext } = await import('../../tests/helpers/official-providers.js');
const { spawnAgent, upsertAgent, killAgent } = await import('../agent.js');
const journal = await import('./journal.js');
const { TOOL_NAMESPACE } = await import('../../official-providers/provider-chatgpt-plan/lib/dialect.js');

// ── the daemon: auth + General routes on a loopback listener, recorded as the boot records it ──
const app = express();
app.use(express.json());
app.use(createDaemonAuthMiddleware({ token: 'daemon-token-for-test', required: true }));
registerGeneralEvidenceRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
recordListenAddresses([{ address: '127.0.0.1', port: (server.address() as AddressInfo).port }]);

// ── the Responses route, scripted: a general_plan_submit call, then text ──
type Seen = { url: string; body: Record<string, any> };
const seen: Seen[] = [];
const PLAN = {
  goal: 'Add a retry with backoff to the sync client',
  steps: [{ id: 's1', title: 'Retry', kind: 'research', acceptance: 'the options for a retry are written down' }],
  dependencies: [],
};
function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}
const done = { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } };
const scripted: typeof fetch = async (input, init) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
  seen.push({ url: String(input), body });
  const outputs = (body.input as Array<Record<string, unknown>> | undefined ?? []).filter((i) => i.type === 'function_call_output');
  if (outputs.length === 0) {
    const item = { type: 'function_call', id: 'fc_0', status: 'completed', call_id: 'spawn_submit', namespace: TOOL_NAMESPACE, name: 'general_plan_submit', arguments: JSON.stringify(PLAN) };
    return sse([
      { type: 'response.created' },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
      { type: 'response.output_item.done', output_index: 0, item },
      done,
    ]);
  }
  return sse([{ type: 'response.created' }, { type: 'response.output_text.delta', delta: 'submitted' }, done]);
};
const active = { state: 'active' as const, sub: 'u', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
const oauthSession = {
  async startLogin() { return { authorizeUrl: 'https://auth.openai.com/x', attemptId: 'a', done: Promise.resolve(active) }; },
  async completeCallback() { return active; },
  async getAccessToken() { return { ok: true as const, accessToken: 'tok', expiresAt: Date.now() + 3600_000 }; },
  async logout() { return { remoteConfirmed: true }; },
  async status() { return active; },
};

// ── the official provider, mounted as the loader mounts it (enabled; fetch and session are the fakes) ──
const { ctx, dir } = await officialContext('provider-chatgpt-plan');
const entry = await import(pathToFileURL(join(dir, 'lib', 'index.js')).href) as { apply(ctx: unknown): void };
const settings = ctx.settings as { get(key: string): unknown };
entry.apply({
  ...ctx,
  settings: { ...settings, get: (key: string) => (key === 'enabled' || key === 'backgroundConsent' ? true : settings.get(key)) },
  fetch: scripted,
  provider: { ...ctx.provider, oauthSession: () => oauthSession },
});

const AGENT = 'chatgpt-plan.general';
upsertAgent({
  name: AGENT,
  system_prompt: 'general — plans.',
  config: { backend: 'chatgpt-plan', model: 'gpt-5', cwd: mkdtempSync(join(tmpdir(), 'timon-s8-spawn-')), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});
const owner = createTestAccount(dbApi, { email: 's8-spawn@example.com', name: 'Spawn', passwordHash: await hashPassword('x-secret'), isSuperadmin: false });
const GENERAL_ID = 'g-s8-spawn';
generalStore.ensureInstance({ id: GENERAL_ID, ownerUserId: owner.id, agentName: AGENT, now: Date.now() });

const missions: string[] = [];
after(() => {
  for (const id of missions) { try { killAgent(id, { source: 'test' }); } catch { /* ended */ } }
  server.closeAllConnections();
  server.close();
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

test('M5: spawnTurn hands the General source to the session; general_plan_submit lands by the daemon route; the route token is gone afterwards', async () => {
  const missionId = randomUUID();
  generalStore.linkGeneralMission({ generalId: GENERAL_ID, missionId, now: Date.now() });
  const turnId = randomUUID();
  const r = generalStore.reserveTurn({
    id: turnId, generalId: GENERAL_ID, ownerUserId: owner.id, kind: 'person', idemKey: randomUUID(), fingerprint: `fp-${turnId}`,
    surface: 'desktop', mode: null, inputText: 'plan', now: Date.now(),
  });
  assert.equal(r.kind, 'reserved');
  assert.equal(generalStore.updateTurn(turnId, 'reserved', { state: 'linked', missionId }, Date.now()), 'ok');
  await spawnAgent(AGENT, 'Plan a retry.', undefined, { missionId, ownerUserId: owner.id, general: { turnId, surface: 'desktop', kind: 'person' } });
  missions.push(missionId);

  const row = await until(() => { const j = journal.get(missionId, 'spawn_submit'); return j && ['succeeded', 'failed', 'denied', 'blocked'].includes(j.state) ? j : null; }, 'the journaled call');
  assert.equal(row.state, 'succeeded', JSON.stringify(row));
  // The first request offered the General tools under the namespace, from the session the daemon opened.
  const offered = ((seen[0]!.body.tools ?? []) as Array<{ tools: Array<{ name: string }> }>).flatMap((t) => t.tools.map((f) => f.name));
  assert.ok(offered.includes('general_plan_submit'), JSON.stringify(offered));
  assert.ok(offered.includes('question'));
  const reply = await until(() => seen.find((s) => (s.body.input as Array<Record<string, unknown>>).some((i) => i.type === 'function_call_output')), 'the tool result sent back');
  const out = JSON.parse(String((reply.body.input as Array<Record<string, unknown>>).find((i) => i.type === 'function_call_output')!.output)) as Record<string, any>;
  assert.equal(out.ok, true, JSON.stringify(out));
  const plan = generalStore.getPlan(out.output.plan.id as string);
  assert.equal(plan?.generalId, GENERAL_ID, 'the plan belongs to this mission\'s General');
  // No delegate of this call is left: the route token was revoked after the call.
  const left = db.prepare(`SELECT COUNT(*) AS n FROM api_tokens WHERE mission_id = ? AND label LIKE 'route:%'`).get(missionId) as { n: number };
  assert.equal(left.n, 0);
});
