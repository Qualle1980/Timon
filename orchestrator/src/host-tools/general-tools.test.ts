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
const { loadGeneralToolSource, missionToolPort } = await import('./general-tools.js');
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
app.use(createDaemonAuthMiddleware({ token: 'daemon-token-for-test', required: true }));
registerGeneralEvidenceRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const daemonUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
after(() => { server.close(); mode('off'); });

const source = await loadGeneralToolSource();
const GENERAL_TOOL_NAMES = source.tools.map((t) => t.name);

function port(missionId: string) {
  return missionToolPort({
    missionId, agentName: AGENT, generalSource: source, daemonUrl,
    requestPermission: async () => ({ behavior: 'deny', message: 'test denies' }),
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
