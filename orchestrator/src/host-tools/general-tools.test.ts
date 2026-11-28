/**
 * P13 S8 — the General's tools on a backend without Timon's MCP (chatgpt-plan), through the
 * HostToolPort. Real ChatGPT-plan dialect with a scripted fetch, real P11 executor and journal,
 * real auth middleware and General routes on a local listener: the plan lands in the store by the
 * same daemon path as the MCP tool. Each test names the wrong variant it catches.
 */
import { createTestAccount } from '../../tests/helpers/accounts.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-general-host-tools-'));
await import('../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
delete process.env.TIMON_HOST_TOOLS_ENABLED;

const { dbApi, generalStore } = await import('../db.js');
const { hashPassword } = await import('../users/password.js');
const { createDaemonAuthMiddleware } = await import('../plugins-bundled/http/auth.js');
const { registerGeneralEvidenceRoutes } = await import('../plugins-bundled/general/evidence-routes.js');
const { createProject } = await import('../projects.js');
const { setSetting, invalidateSettingsCache } = await import('../settings.js');
const { loadGeneralToolSource, missionToolPort, missionGeneralTools } = await import('./general-tools.js');
const { recordListenAddresses } = await import('../api-url.js');
const { issueRouteDelegateToken, revokeRouteDelegateToken } = await import('../users/api-tokens.js');
const { HOST_TOOLS_SETTING } = await import('./wiring.js');
const journal = await import('./journal.js');
const { createProviderContext } = await import('../../../packages/sdk/src/testing/index.js');
const { createChatgptPlanDialect, TOOL_NAMESPACE } = await import('../../official-providers/provider-chatgpt-plan/lib/dialect.js');
const { CHATGPT_PLAN_MODELS } = await import('../../official-providers/provider-chatgpt-plan/lib/profile.js');
import type { HostToolCallRequest, ProviderOAuthSession } from '../../../packages/sdk/src/provider.js';

function mode(v: string): void { setSetting('TIMON_GENERAL', v); invalidateSettingsCache(); }
function hostTools(on: boolean): void { setSetting(HOST_TOOLS_SETTING, on ? '1' : '0'); invalidateSettingsCache(); }
mode('shadow');
hostTools(false);

const repoDir = mkdtempSync(join(tmpdir(), 'timon-general-host-tools-repo-'));
execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
execFileSync('git', ['-C', repoDir, 'config', 'user.email', 't@example.com']);
execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'T']);
writeFileSync(join(repoDir, 'retry.ts'), 'export function backoffRetry() { return 1; }\n');
execFileSync('git', ['-C', repoDir, 'add', '.']);
execFileSync('git', ['-C', repoDir, 'commit', '-q', '-m', 'init']);
createProject('s8repo', { name: 's8repo', cwd: repoDir });

const AGENT = 'general-s8';
const pw = await hashPassword('x-secret');
const dev = createTestAccount(dbApi, { email: 's8-dev@example.com', name: 'Dev', passwordHash: pw, isSuperadmin: false });
const other = createTestAccount(dbApi, { email: 's8-other@example.com', name: 'Other', passwordHash: pw, isSuperadmin: false });

function generalMission(owner: string, generalId: string): string {
  const id = randomUUID();
  dbApi.createMission(id, AGENT, 'general conversation', undefined, owner);
  generalStore.ensureInstance({ id: generalId, ownerUserId: owner, agentName: AGENT, now: Date.now() });
  generalStore.linkGeneralMission({ generalId, missionId: id, now: Date.now() });
  return id;
}
const mine = generalMission(dev.id, 'g-s8-dev');
const theirs = generalMission(other.id, 'g-s8-other');
const plain = randomUUID();
dbApi.createMission(plain, AGENT, 'plain', undefined, dev.id);

const app = express();
app.use(express.json());
// A route that never answers (M4): registered before the auth, so only the hang is under test.
const hanging: Array<() => void> = [];
app.post('/api/general/test-hang', (req) => { hanging.push(() => req.socket.destroy()); });
app.use(createDaemonAuthMiddleware({ token: 'daemon-token-for-test', required: true }));
registerGeneralEvidenceRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const daemonPort = (server.address() as AddressInfo).port;
// Production path (H1): the host reaches the daemon at the loopback address it really listens on.
recordListenAddresses([{ address: '127.0.0.1', port: daemonPort }]);
const daemonUrl = `http://127.0.0.1:${daemonPort}`;
after(() => { for (const end of hanging) end(); server.closeAllConnections(); server.close(); mode('off'); });

/** What the question cards of the General port were asked, and how they answer. */
const asked: Array<Record<string, any>> = [];
let answer: (input: Record<string, any>) => Promise<{ behavior: 'allow' | 'deny'; updatedInput?: unknown; message?: string }> =
  async () => ({ behavior: 'deny', message: 'test denies' });

const source = await loadGeneralToolSource();
// The 7 General tools of the one source, plus its `question` (the timon_ask schema, S8-Offen).
const GENERAL_TOOL_NAMES = [...source.tools.map((t) => t.name), source.question.name];

function port(missionId: string) {
  return missionToolPort({
    missionId, agentName: AGENT, generalSource: source,
    requestPermission: async (input) => { asked.push(input as unknown as Record<string, any>); return answer(input as unknown as Record<string, any>) as never; },
    isUnattended: () => false,
  });
}

// ── scripted Responses route ────────────────────────────────────────────────
type Seen = { url: string; init: RequestInit };
type WireCall = { call_id: string; name: string; namespace?: string; arguments: string };
function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}
const done = { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } };
function toolRound(calls: WireCall[]): Response {
  const events: Array<Record<string, unknown>> = [{ type: 'response.created' }];
  calls.forEach((c, i) => {
    const item = { type: 'function_call', id: `fc_${i}`, status: 'completed', ...c };
    events.push({ type: 'response.output_item.added', output_index: i, item: { ...item, arguments: '' } });
    events.push({ type: 'response.output_item.done', output_index: i, item });
  });
  events.push(done);
  return sse(events);
}
const textRound = (text: string) => sse([{ type: 'response.created' }, { type: 'response.output_text.delta', delta: text }, done]);
function scriptedFetch(replies: Array<() => Response>) {
  const calls: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return replies[Math.min(calls.length - 1, replies.length - 1)]!();
  };
  return { calls, fetchImpl };
}
const bodyOf = (c: Seen) => JSON.parse(c.init.body as string) as Record<string, unknown>;
function outputsOf(c: Seen): Array<Record<string, any>> {
  return (bodyOf(c).input as Array<Record<string, unknown>>)
    .filter((i) => i.type === 'function_call_output')
    .map((i) => JSON.parse(String(i.output)) as Record<string, any>);
}
function offered(c: Seen): string[] {
  const tools = (bodyOf(c).tools ?? []) as Array<{ tools: Array<{ name: string }> }>;
  return tools.flatMap((t) => t.tools.map((f) => f.name)).sort();
}
function session(): ProviderOAuthSession {
  const active = { state: 'active' as const, sub: 'u', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
  return {
    async startLogin() { return { authorizeUrl: 'https://auth.openai.com/x', attemptId: 'a', done: Promise.resolve(active) }; },
    async completeCallback() { return active; },
    async getAccessToken() { return { ok: true as const, accessToken: 'tok', expiresAt: Date.now() + 3600_000 }; },
    async logout() { return { remoteConfirmed: true }; },
    async status() { return active; },
  };
}
async function turn(missionId: string, replies: Array<() => Response>, hostPort = port(missionId)) {
  const { calls, fetchImpl } = scriptedFetch(replies);
  const s = session();
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: s }).provider.runtime, {
    fetch: fetchImpl, session: s, backgroundConsent: false, isBackgroundTurn: () => false,
  });
  const driver = dialect.openSession({
    spawn: { agentName: AGENT, systemPrompt: 'Plan.', message: '', resumeSession: null, cfg: { model: CHATGPT_PLAN_MODELS[0]! }, missionId },
    host: {
      emit: () => {}, requestPermission: async () => ({ allow: false }), end: () => {},
      saveResume: () => { throw new Error('no resume state'); },
      ...(hostPort ? { tools: hostPort.tools, callTool: hostPort.callTool } : {}),
    },
    env: {}, profileId: 'chatgpt-plan',
  });
  await driver.start();
  await driver.prompt('Plan a retry.');
  driver.close();
  return calls;
}
const fc = (call_id: string, name: string, args: unknown): WireCall => ({ call_id, namespace: TOOL_NAMESPACE, name, arguments: JSON.stringify(args) });

const PLAN = {
  goal: 'Add a retry with backoff to the sync client',
  steps: [{ id: 's1', title: 'Retry', kind: 'code', repo: 's8repo', targetBranch: 'main', paths: ['retry.ts'], acceptance: 'a failing call is retried three times with backoff' }],
  dependencies: [],
};

test('chatgpt-plan General: the General tools are in body.tools; general_plan_submit stores the plan by the daemon route (wrong: no tools / a second store path)', async () => {
  const calls = await turn(mine, [() => toolRound([fc('call_submit', 'general_plan_submit', PLAN)]), () => textRound('submitted')]);
  assert.deepEqual(offered(calls[0]!), [...GENERAL_TOOL_NAMES].sort(), 'only the General tools while P11 is off');
  const [out] = outputsOf(calls[1]!);
  assert.equal(out!.ok, true, JSON.stringify(out));
  const planId = out!.output.plan.id as string;
  assert.equal(out!.output.plan.state, 'draft');
  assert.deepEqual(out!.output.gate.missing, ['memory', 'inventory', 'upstream', 'license']);
  const stored = generalStore.getPlan(planId);
  assert.ok(stored, 'the plan is in the store');
  assert.equal(stored!.generalId, 'g-s8-dev', 'bound to the mission\'s General, not to anything the model wrote');
  // Journaled like a P11 call, under this mission.
  const row = journal.get(mine, 'call_submit');
  assert.equal(row?.state, 'succeeded');
  assert.equal(row?.tool, 'general_plan_submit');
});

test('the other General tools run the same way: evidence, then the gate passes (wrong: only plan_submit wired)', async () => {
  const first = await turn(mine, [() => toolRound([fc('c0', 'general_plan_submit', PLAN)]), () => textRound('ok')]);
  const planId = outputsOf(first[1]!)[0]!.output.plan.id as string;
  const version = outputsOf(first[1]!)[0]!.output.plan.version as number;
  const calls = await turn(mine, [
    () => toolRound([fc('c1', 'general_memory_check', { planId, queries: ['backoff retry'] })]),
    () => toolRound([fc('c2', 'general_inventory_check', { planId, repo: 's8repo', queries: ['backoffRetry'] })]),
    () => toolRound([fc('c3', 'general_upstream_record', { planId, none: true, reason: 'an internal retry helper, nothing to adopt' })]),
    () => toolRound([fc('c4', 'general_license_record', { planId, noForeignCode: true })]),
    () => toolRound([fc('c5', 'general_plan_submit', { planId, baseVersion: version })]),
    () => textRound('researched'),
  ]);
  const results = calls.slice(1).map((c) => outputsOf(c).at(-1)!);
  for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(results[1]!.output.summary[0].searches[0].codeHits, 1, 'the daemon ran git grep');
  assert.equal(results[4]!.output.gate.ok, true, JSON.stringify(results[4]!.output.gate));
  assert.equal(results[4]!.output.plan.state, 'researched');
});

test('identity only from the host: a missionId/ownerUserId in the input is refused; another person\'s plan is not found (wrong: trust the model\'s ids)', async () => {
  const foreign = await turn(theirs, [() => toolRound([fc('t0', 'general_plan_submit', PLAN)]), () => textRound('ok')]);
  const foreignPlan = outputsOf(foreign[1]!)[0]!.output.plan.id as string;
  const calls = await turn(mine, [
    () => toolRound([fc('m1', 'general_plan_submit', { ...PLAN, missionId: theirs })]),
    () => toolRound([fc('m2', 'general_memory_check', { planId: foreignPlan, queries: ['backoff retry'] })]),
    () => textRound('done'),
  ]);
  const extra = outputsOf(calls[1]!).at(-1)!;
  assert.equal(extra.ok, false);
  const notMine = outputsOf(calls[2]!).at(-1)!;
  assert.equal(notMine.ok, false);
  assert.match(JSON.stringify(notMine), /general_plan_not_found/);
  assert.equal(generalStore.listEvidence(foreignPlan, 1).length, 0, 'nothing recorded on the other person\'s plan');
  // The driver cannot name a mission either: the request schema is strict.
  const p = port(mine)!;
  const d = p.tools.find((t) => t.name === 'general_memory_check')!;
  const r = await p.callTool({ callId: 'x1', tool: d.name, version: d.version, schemaHash: d.schemaHash, input: { planId: foreignPlan, queries: ['abc'] }, missionId: theirs } as unknown as HostToolCallRequest);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.error.code, 'invalid_input');
});

test('General off, or not a General mission: no General tools, a call is refused (wrong: offer them to everyone)', async () => {
  // Not a General mission: nothing to offer while P11 is off.
  assert.equal(port(plain), null);
  mode('off');
  try {
    assert.equal(port(mine), null, 'off at session open: no port');
  } finally { mode('shadow'); }
  // Switched off while the session is open: the next call is refused before any effect.
  const p = port(mine)!;
  mode('off');
  try {
    const d = p.tools.find((t) => t.name === 'general_plan_submit')!;
    const r = await p.callTool({ callId: 'off1', tool: d.name, version: d.version, schemaHash: d.schemaHash, input: PLAN });
    assert.equal(r.ok, false);
  } finally { mode('shadow'); }
  // A plain mission with P11 on gets the P11 tools only, and general_plan_submit is unknown.
  hostTools(true);
  try {
    const q = port(plain)!;
    assert.equal(q.tools.some((t) => t.name.startsWith('general_')), false);
    const r = await q.callTool({ callId: 'p1', tool: 'general_plan_submit', version: 1, schemaHash: 'x', input: PLAN });
    assert.equal(!r.ok && r.error.code, 'unknown_tool');
  } finally { hostTools(false); }
});

test('P11 kill switch stays: on → a General mission sees General tools plus P11 reads only, never writes; off again → only General tools (wrong: General gets file_write / P11 ignores its switch)', async () => {
  hostTools(true);
  try {
    const names = port(mine)!.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...GENERAL_TOOL_NAMES, 'file_list', 'file_read', 'git_diff', 'git_log', 'git_status', 'status'].sort());
    const plainNames = port(plain)!.tools.map((t) => t.name);
    assert.ok(plainNames.includes('file_write'), 'an ordinary mission keeps its P11 set');
  } finally { hostTools(false); }
  const p = port(mine)!;
  assert.deepEqual(p.tools.map((t) => t.name).sort(), [...GENERAL_TOOL_NAMES].sort());
  const r = await p.callTool({ callId: 'k1', tool: 'file_read', version: 1, schemaHash: 'x', input: { path: 'a' } });
  assert.equal(!r.ok && r.error.code, 'unknown_tool');
});

// ── Codex p13s8codex1 ───────────────────────────────────────────────────────

/** One call on a port, by tool name. */
async function callOn(p: { tools: readonly { name: string; version: number; schemaHash: string; description: string }[]; callTool: (r: HostToolCallRequest, s?: AbortSignal) => Promise<any> }, callId: string, name: string, input: unknown, signal?: AbortSignal) {
  const d = p.tools.find((t) => t.name === name)!;
  assert.ok(d, `${name} is offered`);
  return p.callTool({ callId, tool: d.name, version: d.version, schemaHash: d.schemaHash, input }, signal);
}
const denyAll = async () => ({ behavior: 'deny', message: 'x' }) as never;

test('H1: the host calls the daemon on its own loopback, never TIMON_ORCH_URL (wrong: a proxy receives the bearer)', async () => {
  const proxySeen: string[] = [];
  const proxy = express();
  proxy.use((req, res) => { proxySeen.push(`${req.method} ${req.path}`); res.status(502).end(); });
  const proxyServer = proxy.listen(0, '127.0.0.1');
  await once(proxyServer, 'listening');
  const before = process.env.TIMON_ORCH_URL;
  process.env.TIMON_ORCH_URL = `http://127.0.0.1:${(proxyServer.address() as AddressInfo).port}`;
  invalidateSettingsCache();
  try {
    const r = await callOn(port(mine)!, 'h1-loop', 'general_plan_submit', PLAN);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(proxySeen, [], 'nothing reached the configured URL');
  } finally {
    if (before === undefined) delete process.env.TIMON_ORCH_URL; else process.env.TIMON_ORCH_URL = before;
    invalidateSettingsCache();
    proxyServer.close();
  }
});

test('H1: no loopback listener recorded → the call fails without any request (wrong: fall back to apiBaseUrl)', async () => {
  recordListenAddresses([{ address: '192.0.2.10', port: daemonPort }]);
  try {
    const r = await callOn(port(mine)!, 'h1-nolo', 'general_plan_submit', PLAN);
    assert.equal(r.ok, false);
    assert.match(JSON.stringify(r), /loopback/);
  } finally { recordListenAddresses([{ address: '127.0.0.1', port: daemonPort }]); }
});

const post = (path: string, token: string, body: unknown = {}) => fetch(`${daemonUrl}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'X-TIMON-Mission': mine, 'X-TIMON-Agent': AGENT },
  body: JSON.stringify(body),
});

test('H1/M5 auth boundary: a route token opens its one route once; another route 403; reuse, expiry, revocation 401 (wrong: mission-wide reusable bearer)', async () => {
  const route = { method: 'POST', path: '/api/general/plans/submit' };
  const t = issueRouteDelegateToken(mine, route, 30_000, AGENT, 'test-route');
  try {
    const wrong = await post('/api/general/evidence/memory', t.raw, { planId: 'x', queries: ['abc'] });
    assert.equal(wrong.status, 403, 'another General route');
    const wrongMethod = await fetch(`${daemonUrl}/api/general/plans/submit`, { headers: { authorization: `Bearer ${t.raw}` } });
    assert.equal(wrongMethod.status, 403, 'another method on the same path');
    const first = await post(route.path, t.raw, PLAN);
    assert.equal(first.status, 200, await first.text());
    const again = await post(route.path, t.raw, PLAN);
    assert.equal(again.status, 401, 'a second use');
  } finally { revokeRouteDelegateToken(t.hash); }
  const expired = issueRouteDelegateToken(mine, route, 1, AGENT, 'test-route');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await post(route.path, expired.raw, PLAN)).status, 401, 'expired');
  revokeRouteDelegateToken(expired.hash);
  const revoked = issueRouteDelegateToken(mine, route, 30_000, AGENT, 'test-route');
  revokeRouteDelegateToken(revoked.hash);
  assert.equal((await post(route.path, revoked.raw, PLAN)).status, 401, 'revoked');
  // A route token whose grant the process no longer holds (a restarted daemon) is no mission bearer.
  const orphan = issueRouteDelegateToken(mine, route, 30_000, AGENT, 'test-route');
  revokeRouteDelegateToken(orphan.hash, { keepRow: true });
  assert.ok(dbApi.getApiTokenByHash(orphan.hash), 'the row is still there');
  assert.equal((await post(route.path, orphan.raw, PLAN)).status, 401, 'grant gone, row left');
  dbApi.revokeApiToken(orphan.hash);
});

test('H1: the token the effect used is route-scoped and revoked after the call (wrong: left live / reusable)', async () => {
  let seen: Record<string, string> | null = null;
  const spySource = { ...source, httpCaller: (base: string, headers: Record<string, string>, o?: { signal?: AbortSignal }) => {
    seen = headers;
    return source.httpCaller(base, headers, o);
  } };
  const p = missionGeneralTools({ missionId: mine, agentName: AGENT, source: spySource, requestPermission: denyAll });
  const r = await callOn(p, 'h1-spy', 'general_plan_submit', PLAN);
  assert.equal(r.ok, true, JSON.stringify(r));
  const bearer = String(seen!['Authorization']).replace(/^Bearer /, '');
  assert.equal((await post('/api/general/plans/submit', bearer, PLAN)).status, 401, 'revoked after the call');
});

test('M4: Stop aborts a hanging General route; a stalled route ends at its deadline (wrong: the turn waits forever)', async () => {
  const hangTool = { name: 'general_test_hang', description: 'hangs', inputSchema: { type: 'object', properties: {}, additionalProperties: false } };
  const hangSource = {
    ...source,
    tools: [...source.tools, hangTool],
    handlers: { ...source.handlers, general_test_hang: async (_a: Record<string, unknown>, { call }: { call: (m: string, p: string, b?: unknown) => Promise<unknown> }) => call('POST', '/api/general/test-hang', {}) },
  };
  const p = missionGeneralTools({ missionId: mine, agentName: AGENT, source: hangSource, requestPermission: denyAll });
  const stop = new AbortController();
  const started = Date.now();
  const pending = callOn(p, 'm4-stop', 'general_test_hang', {}, stop.signal);
  setTimeout(() => stop.abort(), 150);
  const r = await pending;
  assert.ok(Date.now() - started < 5_000, 'Stop ended the open request');
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'outcome_unknown');
  assert.equal(journal.get(mine, 'm4-stop')?.state, 'failed');
  const short = missionGeneralTools({ missionId: mine, agentName: AGENT, source: hangSource, deadlineMs: 200, requestPermission: denyAll });
  const t0 = Date.now();
  const late = await callOn(short, 'm4-deadline', 'general_test_hang', {});
  assert.ok(Date.now() - t0 < 5_000, 'the deadline ended it');
  assert.equal(late.ok, false);
  assert.equal(late.error.code, 'outcome_unknown');
  assert.match(late.error.message, /200 ms/);
});

test('S8-Offen: `question` reaches the person through the permission gate as the ask_user card (wrong: no way to ask / a second card path)', async () => {
  asked.length = 0;
  answer = async () => ({ behavior: 'allow', updatedInput: { answers: { 'Which repo?': 's8repo' } } });
  try {
    const q = { questions: [{ question: 'Which repo?', header: 'Repo', options: [{ label: 's8repo' }, { label: 'other' }] }] };
    const r = await callOn(port(mine)!, 'q1', 'question', q, new AbortController().signal);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.output, { answers: { 'Which repo?': 's8repo' } });
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.tool_name, 'ask_user');
    assert.equal(asked[0]!.mission_id, mine);
    // The validated input (the schema's defaults filled in), nothing else.
    assert.deepEqual(asked[0]!.input, { questions: [{ ...q.questions[0]!, multiSelect: false }] });
    assert.ok(asked[0]!.signal instanceof AbortSignal, 'the turn signal reaches the card');
    answer = async () => ({ behavior: 'deny', message: 'closed without an answer' });
    const no = await callOn(port(mine)!, 'q2', 'question', q);
    assert.equal(no.ok, false);
    assert.match(JSON.stringify(no), /closed without an answer/);
    // The General's question names no planner it cannot use.
    assert.doesNotMatch(port(mine)!.tools.find((t) => t.name === 'question')!.description, /kanban_plan/);
  } finally { answer = async () => ({ behavior: 'deny', message: 'test denies' }); }
});

test('S8-Offen: Stop before the call or while the gate loads opens no question card (wrong: a card after its own permission_expired, unanswerable)', async () => {
  // The real gate, loaded the way production loads it; `hold` stands in for the module load.
  let hold: Promise<void> = Promise.resolve();
  const realGate = missionGeneralTools({
    missionId: mine, agentName: AGENT, source,
    requestPermission: async (input) => { await hold; return (await import('../permissions.js')).requestPermission(input); },
  });
  const { listPending } = await import('../permissions.js');
  const q = { questions: [{ question: 'Stop test?', header: 'Stop', options: [{ label: 'a' }, { label: 'b' }] }], message: 'S8 stop note' };
  const cardEvents = (callId: string) => dbApi.listEvents(mine).filter((e) => {
    const p = JSON.parse(String(e.payload ?? '{}')) as { tool_use_id?: string; text?: string };
    return (e.type === 'permission_request' && p.tool_use_id === `general-question:${callId}`) || JSON.stringify(p).includes('S8 stop note');
  });

  // 1. Stopped before the call.
  const before = new AbortController();
  before.abort();
  const r1 = await callOn(realGate, 'stop-before', 'question', q, before.signal);
  assert.equal(r1.ok, false);
  assert.equal(r1.error.code, 'denied');
  assert.deepEqual(cardEvents('stop-before'), [], 'no card, no message');

  // 2. Stopped while the gate module loads.
  let release!: () => void;
  hold = new Promise<void>((r) => { release = r; });
  const during = new AbortController();
  const pending = callOn(realGate, 'stop-loading', 'question', q, during.signal);
  await new Promise((r) => setTimeout(r, 20));
  during.abort();
  release();
  const r2 = await pending;
  assert.equal(r2.ok, false);
  assert.match(r2.error.message, /stopped before its card opened/);
  assert.deepEqual(cardEvents('stop-loading'), [], 'no card, no message');
  assert.equal(listPending(mine).length, 0, 'no open card');
  hold = Promise.resolve();
});

test('S8-Offen: the namespace of a General mission says what its tools do, not "change files" (wrong: the P11 wording)', async () => {
  const calls = await turn(mine, [() => textRound('hi')]);
  const ns = (bodyOf(calls[0]!).tools as Array<{ name: string; description: string }>)[0]!;
  assert.equal(ns.name, TOOL_NAMESPACE);
  assert.match(ns.description, /plan/i);
  assert.doesNotMatch(ns.description, /change files/);
});
