/**
 * P14 S2 by the PRODUCTION path: the official chatgpt-plan provider mounted as the loader mounts
 * it (scripted Responses route and OAuth session only), the General's queue (`submit` → pump →
 * boundary → delivery) and the fresh-session recovery (`respawnWithResume` → `spawnRecoveredTurn`).
 * `TIMON_CONTEXT_MODE=on` rebases at the boundary and seeds a reopened session; off changes nothing.
 */
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
delete process.env.TIMON_HOST_TOOLS_ENABLED;
delete process.env.TIMON_CONTEXT_MODE;

const { setSetting, invalidateSettingsCache } = await import('../settings.js');
setSetting('TIMON_GENERAL', 'on');
invalidateSettingsCache();
const { dbApi, generalStore } = await import('../db.js');
const { createTestAccount } = await import('../../tests/helpers/accounts.js');
const { hashPassword } = await import('../users/password.js');
const { officialContext } = await import('../../tests/helpers/official-providers.js');
const { spawnAgent, upsertAgent, killAgent, respawnWithResume, sendToAgent } = await import('../agent.js');
const { submit, startGeneralQueue } = await import('../general-port.js');

type Body = { model: string; input: Array<Record<string, unknown>>; tools?: unknown };
const bodies: Body[] = [];
const raws: string[] = [];
function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}
const scripted: typeof fetch = async (_input, init) => {
  const body = JSON.parse(String(init?.body ?? '{}')) as Body;
  bodies.push(body);
  raws.push(String(init?.body ?? ''));
  const last = body.input[body.input.length - 1]!;
  return sse([
    { type: 'response.created' },
    { type: 'response.output_text.delta', delta: `answer to ${String(last.content)}` },
    { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 2 } } },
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

const AGENT = 'chatgpt-plan.rebase';
upsertAgent({
  name: AGENT,
  system_prompt: 'rebase tester.',
  config: { backend: 'chatgpt-plan', model: 'gpt-5', cwd: mkdtempSync(join(tmpdir(), 'timon-p14-rebase-')), skills: [], mcp_servers: [], memory_scope: 'NONE' },
});

const stopQueue = startGeneralQueue();
const missions: string[] = [];
after(() => {
  stopQueue();
  for (const id of missions) { try { killAgent(id, { source: 'test' }); } catch { /* ended */ } }
  for (const key of ['TIMON_CONTEXT_MODE', 'TIMON_CONTEXT_THRESHOLD_TOKENS', 'TIMON_CONTEXT_BUDGET_TOKENS', 'TIMON_GENERAL']) setSetting(key, null);
  invalidateSettingsCache();
});

function mode(value: 'on' | null): void {
  setSetting('TIMON_CONTEXT_MODE', value);
  // The lowest threshold the setting allows (16 000 tokens = 64 000 bytes of history).
  setSetting('TIMON_CONTEXT_THRESHOLD_TOKENS', value ? '16000' : null);
  invalidateSettingsCache();
}

async function until<T>(read: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = read();
    if (v) return v;
    if (Date.now() - start > ms) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const prefixHash = (b: Body) => createHash('sha256').update(JSON.stringify([b.model, b.input[0], b.tools ?? null])).digest('hex');
const userTexts = (b: Body) => b.input.slice(1).filter((i) => i.role === 'user').map((i) => String(i.content));
const resultCount = (missionId: string) => dbApi.listEvents(missionId).filter((e: { type: string }) => e.type === 'result').length;

let owners = 0;
async function general() {
  owners += 1;
  const owner = createTestAccount(dbApi, { email: `p14-rebase-${owners}@example.com`, name: 'Rebase', passwordHash: await hashPassword('x-secret'), isSuperadmin: false });
  generalStore.ensureInstance({ id: `g-p14-rebase-${owners}`, ownerUserId: owner.id, agentName: AGENT, now: Date.now() });
  const say = async (text: string) => {
    const r = await submit({ actor: { person: true, userId: owner.id }, surface: 'chat', text, idempotencyKey: randomUUID() });
    assert.equal(r.ok, true, JSON.stringify(r));
    const turnId = (r as { turnId: string }).turnId;
    const t = await until(() => { const row = generalStore.getTurn(turnId); return row?.state === 'answered' ? row : null; }, `answer to ${text}`);
    if (!missions.includes(t.missionId!)) missions.push(t.missionId!);
    return t;
  };
  return { say };
}

// 19 000 × '€' = 57 000 bytes: one message stays under the 64 000-byte threshold, two turns pass it.
const big = (tag: string) => `${tag} question ${'€'.repeat(19_000)} ${tag} end`;

test('on: after an answered person turn over the threshold, the next turn carries the seed, then its message once; prefix unchanged', async () => {
  mode('on');
  const { say } = await general();
  const before = bodies.length;
  const first = await say(big('alpha'));
  const second = await say(big('beta'));
  await say('gamma question');
  await say('delta question');
  const [a, b, c, d] = bodies.slice(before);
  assert.ok(a && b && c && d, 'four requests');
  assert.deepEqual(userTexts(a), [big('alpha')]);
  assert.equal(userTexts(b).length, 2, 'under the threshold after alpha (its fixed prefix not counted): no rebase yet');
  assert.equal(b.input.some((i) => i.role === 'assistant'), true);
  const texts = userTexts(c);
  assert.equal(texts.length, 2, JSON.stringify(texts.map((t) => t.length)));
  assert.match(texts[0]!, /^\[Timon context, rebuilt by Timon from its records through event \d+/);
  assert.match(texts[0]!, /beta end/);
  assert.equal(texts[1], 'gamma question');
  assert.equal(c.input.some((i) => i.role === 'assistant'), false, 'the old history is gone');
  assert.equal(prefixHash(c), prefixHash(a));
  // Everything but the history stays identical across the rebase (model, developer item, tools
  // and their order, parallel_tool_calls, reasoning): the seed follows the fixed developer item.
  const fixed = (x: Body) => JSON.stringify({ ...x, input: x.input.slice(0, 1) });
  assert.equal(fixed(c), fixed(a));
  const [ra, rc] = [raws[before]!, raws[before + 2]!];
  const head = (raw: string, x: Body) => raw.slice(0, raw.indexOf(JSON.stringify(x.input[1])));
  assert.ok(head(rc, c).length > 0);
  assert.equal(head(rc, c), head(ra, a), 'the request bytes before the history are byte-identical');
  // Hysteresis: the seed plus one short turn does not rebase again.
  assert.equal(userTexts(d)[0], texts[0], 'delta still continues from the same seed');
  const rebases = dbApi.listEvents(first.missionId!).filter((e: { type: string }) => e.type === 'context_rebase');
  assert.equal(rebases.length, 1, 'one rebase in four turns (wrong: one per turn)');
  assert.equal(JSON.parse(rebases[0]!.payload).through_event_id, second.answerEventId);
});

test('off: the same conversation keeps its whole history (wrong: a rebase without the setting)', async () => {
  mode(null);
  const { say } = await general();
  const before = bodies.length;
  const first = await say('gamma question');
  await say('delta question');
  const b = bodies[before + 1]!;
  assert.deepEqual(b.input.slice(1).map((i) => [i.role, i.content]), [
    ['user', 'gamma question'], ['assistant', 'answer to gamma question'], ['user', 'delta question'],
  ]);
  assert.equal(dbApi.listEvents(first.missionId!).some((e: { type: string }) => e.type === 'context_rebase'), false);
});

async function lostSession(firstText: string): Promise<string> {
  const missionId = randomUUID();
  await spawnAgent(AGENT, firstText, undefined, { missionId });
  missions.push(missionId);
  await until(() => resultCount(missionId) >= 1, 'the first result');
  await until(() => dbApi.getMission(missionId)?.session_id, 'the session id');
  killAgent(missionId, { source: 'test' });
  await new Promise((r) => setTimeout(r, 100));
  return missionId;
}

test('on: a session lost with its daemon restarts from the seed; the new message is sent exactly once, one request', async () => {
  mode('on');
  const missionId = await lostSession('epsilon first');
  const before = bodies.length;
  assert.equal(await respawnWithResume(missionId, 'zeta again', undefined, undefined, undefined, undefined, { replayContext: true }), true);
  await until(() => resultCount(missionId) >= 2, 'the recovered result');
  const sent = bodies.slice(before);
  assert.equal(sent.length, 1, 'no extra summary request, no tool rerun');
  const texts = userTexts(sent[0]!);
  assert.equal(texts.length, 2, JSON.stringify(texts));
  assert.match(texts[0]!, /epsilon first/);
  assert.equal(texts[1], 'zeta again');
  assert.equal(JSON.stringify(sent[0]).split('zeta again').length - 1, 1, 'the new message once');
  const recovery = dbApi.listEvents(missionId).filter((e: { type: string }) => e.type === 'context_recovery');
  assert.equal(recovery.length, 1);
  assert.equal(JSON.parse(recovery[0]!.payload).context_mode, 'seed');
});

test('off: the same restart opens an empty session as before (wrong: seeded without the setting)', async () => {
  mode(null);
  const missionId = await lostSession('eta first');
  const before = bodies.length;
  assert.equal(await respawnWithResume(missionId, 'theta again', undefined, undefined, undefined, undefined, { replayContext: true }), true);
  await until(() => resultCount(missionId) >= 2, 'the restarted result');
  assert.deepEqual(userTexts(bodies[before]!), ['theta again']);
  assert.equal(dbApi.listEvents(missionId).some((e: { type: string }) => e.type === 'context_recovery'), false);
});

test('on: a plain chat whose history passes the budget keeps answering, unchanged (wrong: every later turn context_over_budget)', async () => {
  // A probe measures a first request; the budget then sits just above it (read at session open):
  // the carried history passes it within two turns.
  mode(null);
  const probe = randomUUID();
  const probed = bodies.length;
  await spawnAgent(AGENT, 'iota 0', undefined, { missionId: probe });
  missions.push(probe);
  await until(() => resultCount(probe) >= 1, 'the probe result');
  const first = Buffer.byteLength(JSON.stringify(bodies[probed]!));
  mode('on');
  setSetting('TIMON_CONTEXT_BUDGET_TOKENS', Math.ceil((first + 120) / 4));
  invalidateSettingsCache();
  const missionId = randomUUID();
  const before = bodies.length;
  await spawnAgent(AGENT, 'iota 0', undefined, { missionId });
  missions.push(missionId);
  await until(() => resultCount(missionId) >= 1, 'the first result');
  for (let i = 1; i <= 4; i += 1) {
    assert.equal(await sendToAgent(missionId, `iota ${i}`), 'delivered');
    await until(() => resultCount(missionId) >= i + 1, `result ${i}`);
  }
  const results = dbApi.listEvents(missionId).filter((e: { type: string }) => e.type === 'result');
  assert.equal(results.some((e: { payload: string }) => e.payload.includes('context_over_budget')), false);
  assert.equal(bodies.length - before, 5);
  assert.ok(Buffer.byteLength(JSON.stringify(bodies[bodies.length - 1])) > first + 120, 'the last request is past the budget');
  setSetting('TIMON_CONTEXT_BUDGET_TOKENS', null);
  invalidateSettingsCache();
});
