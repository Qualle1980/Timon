/**
 * P13 S4 — the person's decision, shadow only (design 3.3, tests 12/12d/15b): shadow logs the task
 * drafts and creates no task; `on` is not executable yet; a stale card is plan_changed; a moved
 * branch HEAD sends the plan back to draft; only the owner decides, never the General itself.
 */
import '../tests/helpers/all-backends.js';
import { createTestAccount } from '../tests/helpers/accounts.js';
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

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-general-approve-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi, generalStore } = await import('./db.js');
const { hashPassword } = await import('./users/password.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { registerGeneralEvidenceRoutes } = await import('./plugins-bundled/general/evidence-routes.js');
const { registerGeneralPlanRoutes } = await import('./plugins-bundled/general/plan-routes.js');
const { createProject } = await import('./projects.js');
const { upsertAgent } = await import('./agent.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');

function mode(v: string): void { setSetting('TIMON_GENERAL', v); invalidateSettingsCache(); }
mode('shadow');

function repo(name: string): { dir: string; git: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), `timon-general-approve-${name}-`));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T');
  writeFileSync(join(dir, 'retry.ts'), 'export function backoffRetry() { return 1; }\n');
  git('add', '.'); git('commit', '-q', '-m', 'init');
  createProject(name, { name, cwd: dir });
  return { dir, git };
}
const main = repo('aprepo');
const orphan = repo('aporphan');   // a project no agent works in
upsertAgent({ name: 'aprepo-dev', system_prompt: 'dev', config: { cwd: main.dir, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });

const dev = createTestAccount(dbApi, { email: 'dev@example.com', name: 'Dev', passwordHash: await hashPassword('x-secret'), isSuperadmin: false });
const other = createTestAccount(dbApi, { email: 'o@example.com', name: 'O', passwordHash: await hashPassword('y-secret'), isSuperadmin: false });
const now = Date.now();
const generalMission = randomUUID();
dbApi.createMission(generalMission, 'general-ap', 'general conversation', undefined, dev.id);
generalStore.ensureInstance({ id: 'g-ap', ownerUserId: dev.id, agentName: 'general-ap', now });
generalStore.linkGeneralMission({ generalId: 'g-ap', missionId: generalMission, now });
const generalToken = issueMissionApiToken(generalMission);

const real = createDaemonAuthMiddleware({ token: 'daemon-token-for-test', required: true });
const app = express();
app.use(express.json());
// `x-test-person`: the signed-in person (a session); anything else goes through the real auth chain.
app.use((req, res, next) => {
  const who = req.header('x-test-person');
  if (!who) { real(req, res, next); return; }
  const user = who === 'dev' ? dev : other;
  (req as unknown as { auth: unknown }).auth = { kind: 'session', user, isSuperadmin: false };
  next();
});
registerGeneralEvidenceRoutes(app);
registerGeneralPlanRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); mode('off'); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function post(path: string, body: unknown, as: { token?: string; person?: 'dev' | 'other' } = { token: generalToken }) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (as.token) headers.authorization = `Bearer ${as.token}`;
  if (as.person) headers['x-test-person'] = as.person;
  const r = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, any> };
}

/** A plan of the General in `researched`, as the card shows it. */
async function researchedPlan(project = 'aprepo'): Promise<{ planId: string; version: number; evidenceSetId: string }> {
  const first = await post('/api/general/plans/submit', {
    goal: 'Add a retry with backoff to the sync client',
    steps: [
      { id: 's1', title: 'Retry', kind: 'code', repo: project, targetBranch: 'main', paths: ['retry.ts'], acceptance: 'a failing call is retried three times with backoff' },
      { id: 's2', title: 'Document it', kind: 'doc', acceptance: 'the retry is described in the sync client notes', dependsOn: ['s1'] },
    ],
  });
  const planId = first.body.plan.id as string;
  await post('/api/general/evidence/memory', { planId, queries: ['backoff retry'] });
  await post('/api/general/evidence/inventory', { planId, repo: project, queries: ['backoffRetry'] });
  await post('/api/general/evidence/upstream-record', { planId, none: true, reason: 'an internal retry helper, nothing to adopt' });
  await post('/api/general/evidence/license', { planId, noForeignCode: true });
  const passed = await post('/api/general/plans/submit', { planId, baseVersion: 1 });
  assert.equal(passed.body.plan.state, 'researched', JSON.stringify(passed.body));
  return { planId, version: passed.body.plan.version, evidenceSetId: passed.body.plan.evidenceSetId };
}

const decide = (planId: string, body: Record<string, unknown>, as: { token?: string; person?: 'dev' | 'other' } = { person: 'dev' }) =>
  post(`/api/general/plans/${planId}/decide`, body, as);

test('shadow: approval logs the task drafts in dependency order and creates no task; the slot stays free', async () => {
  const card = await researchedPlan();
  const tasksBefore = dbApi.listTasks().length;
  const r = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-shadow-1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.outcome, 'shadow_record');
  assert.equal(r.body.plan.state, 'researched');
  const drafts = r.body.wouldCreate as { stepId: string; agentName: string; body: Record<string, unknown> }[];
  assert.deepEqual(drafts.map((d) => d.stepId), ['s1', 's2']);
  assert.equal(drafts[0]!.agentName, 'aprepo-dev', 'the agent whose folder is the repo');
  assert.equal(drafts[0]!.body.project, 'aprepo');
  assert.equal(drafts[0]!.body.base, 'main');
  assert.equal(drafts[0]!.body.pipeline, 'full');
  assert.equal(drafts[0]!.body.plan_group, card.planId);
  assert.equal(drafts[1]!.agentName, 'general-ap', 'a step without repo goes to the person\'s main agent');
  assert.deepEqual(drafts[1]!.body.deps, ['step:s1']);
  assert.equal(dbApi.listTasks().length, tasksBefore, 'shadow creates no task');
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 1);
  assert.equal(generalStore.getDecision(card.planId, card.version), null, 'the executable slot stays free');
  // on: not executable before S6, still no task.
  mode('on');
  try {
    const on = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-on-1' });
    assert.equal(on.status, 409);
    assert.equal(on.body.code, 'general_not_executable');
    assert.equal(dbApi.listTasks().length, tasksBefore);
  } finally { mode('shadow'); }
});

test('a stale card is plan_changed; the General itself and another person cannot decide', async () => {
  const card = await researchedPlan();
  const stale = await decide(card.planId, { decision: 'approve', version: card.version + 1, evidenceSetId: card.evidenceSetId, idemKey: 'idem-stale-1' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'general_plan_changed');
  const self = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-self-1' }, { token: generalToken });
  assert.equal(self.status, 403);
  assert.equal(self.body.code, 'general_no_direct_work');
  const foreign = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-foreign' }, { person: 'other' });
  assert.equal(foreign.status, 404);
  const bad = await decide(card.planId, { decision: 'maybe', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-bad-1' });
  assert.equal(bad.status, 400);
});

test('the branch moved after the research: the plan goes back to draft, nothing is recorded', async () => {
  const card = await researchedPlan();
  writeFileSync(join(main.dir, 'later.ts'), 'export const later = 1;\n');
  main.git('add', '.'); main.git('commit', '-q', '-m', 'later');
  const r = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-moved-1' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'general_evidence_stale');
  assert.equal(generalStore.getPlan(card.planId)!.state, 'draft');
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 0);
});

test('a repo no agent works in is refused as repo_agent_mismatch', async () => {
  const card = await researchedPlan('aporphan');
  const r = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-orphan-1' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'general_repo_agent_mismatch');
  assert.equal(orphan.dir.length > 0, true);
});

test('S7-0: the owner reads the plan list and a plan with labelled evidence; another person sees none', async () => {
  const card = await researchedPlan();
  const get = async (path: string, person: 'dev' | 'other') => {
    const r = await fetch(base + path, { headers: { 'x-test-person': person } });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const list = await get('/api/general/plans', 'dev');
  assert.equal(list.status, 200);
  const row = (list.body.plans as Record<string, any>[]).find((p) => p.id === card.planId)!;
  assert.equal(row.state, 'researched');
  assert.equal(row.percent, 25);
  const one = await get(`/api/general/plans/${card.planId}`, 'dev');
  assert.equal(one.status, 200);
  const origins = new Map((one.body.evidence as Record<string, any>[]).map((e) => [e.kind, e.origin]));
  assert.equal(origins.get('memory'), 'daemon_search');
  assert.equal(origins.get('inventory'), 'daemon_search');
  assert.equal(origins.get('upstream'), 'model', '{none, reason} is the model\'s statement');
  assert.equal(origins.get('license'), 'model');
  assert.ok((one.body.transitions as unknown[]).length >= 2);
  assert.deepEqual((await get('/api/general/plans', 'other')).body.plans, []);
  assert.equal((await get(`/api/general/plans/${card.planId}`, 'other')).status, 404);
  const asGeneral = await fetch(base + `/api/general/plans/${card.planId}`, { headers: { authorization: `Bearer ${generalToken}` } });
  assert.equal(asGeneral.status, 403, 'the General reads its plans through its tools, not the person\'s view');
});
