/**
 * P13 S4 — the person's decision, shadow only (design 3.3, tests 12/12d/15b): shadow logs the task
 * drafts and creates no task; `on` is not executable yet; a stale card is plan_changed; a moved
 * branch HEAD sends the plan back to draft; only the owner decides, never the General itself.
 */
import '../tests/helpers/all-backends.js';
import { createTestAccount, grantTestPermissions } from '../tests/helpers/accounts.js';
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
// The owner may create tasks (`POST /api/tasks` needs kanban:write); the reader may only read the board.
const reader = createTestAccount(dbApi, { email: 'r@example.com', name: 'R', passwordHash: await hashPassword('z-secret'), isSuperadmin: false });
grantTestPermissions(dbApi, dev.id, ['kanban:read', 'kanban:write']);
grantTestPermissions(dbApi, reader.id, ['kanban:read']);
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
  const user = who === 'dev' ? dev : who === 'reader' ? reader : other;
  (req as unknown as { auth: unknown }).auth = { kind: 'session', user, isSuperadmin: false };
  next();
});
registerGeneralEvidenceRoutes(app);
registerGeneralPlanRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); mode('off'); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type As = { token?: string; person?: 'dev' | 'other' | 'reader' };
async function post(path: string, body: unknown, as: As = { token: generalToken }) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (as.token) headers.authorization = `Bearer ${as.token}`;
  if (as.person) headers['x-test-person'] = as.person;
  const r = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as Record<string, any> };
}

/** A plan of the General in `researched`, as the card shows it. */
async function researchedPlan(project = 'aprepo', token = generalToken, extraRepo?: string): Promise<{ planId: string; version: number; evidenceSetId: string }> {
  const as = { token };
  const first = await post('/api/general/plans/submit', {
    goal: 'Add a retry with backoff to the sync client',
    steps: [
      { id: 's1', title: 'Retry', kind: 'code', repo: project, targetBranch: 'main', paths: ['retry.ts'], acceptance: 'a failing call is retried three times with backoff' },
      ...(extraRepo ? [{ id: 's3', title: 'Retry there too', kind: 'code', repo: extraRepo, targetBranch: 'main', paths: ['retry.ts'], acceptance: 'the second client retries three times as well' }] : []),
      { id: 's2', title: 'Document it', kind: 'doc', acceptance: 'the retry is described in the sync client notes', dependsOn: ['s1'] },
    ],
  }, as);
  const planId = first.body.plan.id as string;
  await post('/api/general/evidence/memory', { planId, queries: ['backoff retry'] }, as);
  for (const r of [project, ...(extraRepo ? [extraRepo] : [])]) await post('/api/general/evidence/inventory', { planId, repo: r, queries: ['backoffRetry'] }, as);
  await post('/api/general/evidence/upstream-record', { planId, none: true, reason: 'an internal retry helper, nothing to adopt' }, as);
  await post('/api/general/evidence/license', { planId, noForeignCode: true }, as);
  const passed = await post('/api/general/plans/submit', { planId, baseVersion: 1 }, as);
  assert.equal(passed.body.plan.state, 'researched', JSON.stringify(passed.body));
  return { planId, version: passed.body.plan.version, evidenceSetId: passed.body.plan.evidenceSetId };
}

const decide = (planId: string, body: Record<string, unknown>, as: As = { person: 'dev' }) =>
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

// ── Codex p13s4codex1 ──────────────────────────────────────────────────────

/** Runs `fn` with a hook in front of every git call the daemon makes; the hook may act before the call. */
async function withGitHook<T>(hook: (args: string[]) => void, fn: () => Promise<T>): Promise<T> {
  const { getHost } = await import('./host/index.js');
  const host = getHost();
  const original = host.execAsync.bind(host);
  host.execAsync = (async (name: string, args: string[], opts?: unknown) => {
    if (name === 'git') hook(args);
    return original(name, args, opts as never);
  }) as typeof host.execAsync;
  try { return await fn(); } finally { host.execAsync = original; }
}

const isRevParseIn = (args: string[], dirPart: string) => args.includes('rev-parse') && args.some((a) => a.includes(dirPart));

test('p13s4codex1 M4: an owner without kanban:write cannot record a shadow approval', async () => {
  const readerMission = randomUUID();
  dbApi.createMission(readerMission, 'general-rd', 'general conversation', undefined, reader.id);
  generalStore.ensureInstance({ id: 'g-rd', ownerUserId: reader.id, agentName: 'general-rd', now: Date.now() });
  generalStore.linkGeneralMission({ generalId: 'g-rd', missionId: readerMission, now: Date.now() });
  const card = await researchedPlan('aprepo', issueMissionApiToken(readerMission));
  const r = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-reader-1' }, { person: 'reader' });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.equal(r.body.code, 'general_step_invalid');
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 0);
});

test('p13s4codex1 M5: the project moved to another checkout at the same commit: stale, nothing recorded', async () => {
  const moving = repo('apmove');
  upsertAgent({ name: 'apmove-dev', system_prompt: 'dev', config: { cwd: moving.dir, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  const card = await researchedPlan('apmove');
  const clone = mkdtempSync(join(tmpdir(), 'timon-general-approve-apmove-b-'));
  execFileSync('git', ['clone', '-q', moving.dir, clone]);
  const { writeMeta } = await import('./projects.js');
  writeMeta('apmove', { name: 'apmove', cwd: clone });
  const r = await decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-move-1' });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'general_evidence_stale');
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 0);
});

test('p13s4codex1 M6: a branch that moves while another repo is still being read makes the decision stale', async () => {
  const first = repo('aptwoa');
  const second = repo('aptwob');
  upsertAgent({ name: 'aptwoa-dev', system_prompt: 'dev', config: { cwd: first.dir, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  upsertAgent({ name: 'aptwob-dev', system_prompt: 'dev', config: { cwd: second.dir, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  const card = await researchedPlan('aptwoa', generalToken, 'aptwob');
  let armed = true;
  const r = await withGitHook((args) => {
    // The second repository's HEAD is being read: the first one advances right now.
    if (armed && isRevParseIn(args, 'aptwob')) {
      armed = false;
      writeFileSync(join(first.dir, 'race.ts'), 'export const race = 1;\n');
      first.git('add', '.'); first.git('commit', '-q', '-m', 'race');
    }
  }, () => decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-race-1' }));
  assert.equal(armed, false, 'the hook ran');
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'general_evidence_stale');
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 0);
});

test('p13s4codex1 M8: `on` refuses before anything changes; a switch to `on` during the check records nothing', async () => {
  // Moved HEAD under `on`: refused as not executable, the plan stays researched.
  const moved = await researchedPlan();
  const orphanCard = await researchedPlan('aporphan');
  writeFileSync(join(main.dir, 'on-later.ts'), 'export const onLater = 1;\n');
  main.git('add', '.'); main.git('commit', '-q', '-m', 'on later');
  mode('on');
  try {
    const r = await decide(moved.planId, { decision: 'approve', version: moved.version, evidenceSetId: moved.evidenceSetId, idemKey: 'idem-on-moved' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'general_not_executable');
    assert.equal(generalStore.getPlan(moved.planId)!.state, 'researched', 'no transition under `on`');
    // A repo no agent works in: still not executable, not a draft validation error.
    const o = await decide(orphanCard.planId, { decision: 'approve', version: orphanCard.version, evidenceSetId: orphanCard.evidenceSetId, idemKey: 'idem-on-orphan' });
    assert.equal(o.body.code, 'general_not_executable', JSON.stringify(o.body));
  } finally { mode('shadow'); }

  // Starts in shadow, the mode switches to `on` while the gate reads git: nothing is recorded.
  const card = await researchedPlan();
  try {
    const r = await withGitHook((args) => { if (args.includes('rev-parse')) mode('on'); },
      () => decide(card.planId, { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-switch-1' }));
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'general_not_executable');
    assert.equal(generalStore.listShadowDecisions(card.planId).length, 0);
    assert.equal(generalStore.getPlan(card.planId)!.state, 'researched');
  } finally { mode('shadow'); }
});

test('p13s4codex1 M9: a retried shadow decision with the same idemKey replays; the key cannot be reused for another decision', async () => {
  const card = await researchedPlan();
  const body = { decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-retry-1' };
  const first = await decide(card.planId, body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.outcome, 'shadow_record');
  const again = await decide(card.planId, body);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.outcome, 'replay');
  assert.deepEqual(again.body.wouldCreate, first.body.wouldCreate, 'the stored answer');
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 1);
  const otherBody = await decide(card.planId, { ...body, decision: 'reject' });
  assert.equal(otherBody.status, 409, JSON.stringify(otherBody.body));
  assert.equal(otherBody.body.code, 'general_already_decided');
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 1);
});

test('p13s7codex3 H2: a decision for another expected person is 409 general_person_changed', async () => {
  const card = await researchedPlan();
  const r = await post(`/api/general/plans/${card.planId}/decide`, {
    decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: randomUUID(), expectedPersonId: other.id,
  }, { person: 'dev' });
  assert.equal(r.status, 409, 'wrong: a card of the previous account decides under the new session');
  assert.equal(r.body.code, 'general_person_changed');
  assert.equal(generalStore.getDecision(card.planId, card.version), null, 'nothing recorded');
  // Shadow mode writes an approval to the shadow log, not the decision slot (p13s7codex4 L6).
  assert.equal(generalStore.listShadowDecisions(card.planId).length, 0, 'wrong: a shadow approval was logged before the 409');
  const own = await post(`/api/general/plans/${card.planId}/decide`, {
    decision: 'approve', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: randomUUID(), expectedPersonId: dev.id,
  }, { person: 'dev' });
  assert.equal(own.status, 200, `the own person decides: ${JSON.stringify(own.body)}`);
  assert.equal(own.body.personId, dev.id, 'the answer names the verified person (p13s7codex4)');
});

test('p13s7codex4 M4: the plan list and a plan are bound to the expected person (409) and name the verified one', async () => {
  const card = await researchedPlan();
  const get = async (path: string) => {
    const r = await fetch(base + path, { headers: { 'x-test-person': 'dev' } });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  for (const path of ['/api/general/plans', `/api/general/plans/${card.planId}`]) {
    const foreign = await get(`${path}?person=${encodeURIComponent(other.id)}`);
    assert.equal(foreign.status, 409, `wrong: ${path} gives the new session's data to a page of the previous account`);
    assert.equal(foreign.body.code, 'general_person_changed');
    const own = await get(`${path}?person=${encodeURIComponent(dev.id)}`);
    assert.equal(own.status, 200, path);
    assert.equal(own.body.personId, dev.id, `${path} names the verified person`);
  }
});

test('remember at once: a recorded plan decision is one note in the vault inbox, a replay adds none', async () => {
  const { existsSync, readdirSync, readFileSync } = await import('node:fs');
  const { REMEMBER_DIR } = await import('./vault-remember.js');
  const vault = mkdtempSync(join(tmpdir(), 'timon-general-approve-vault-'));
  setSetting('TIMON_VAULT_PATH', vault); invalidateSettingsCache();
  try {
    const inbox = join(vault, ...REMEMBER_DIR.split('/'));
    const card = await researchedPlan();
    const body = { decision: 'reject', version: card.version, evidenceSetId: card.evidenceSetId, idemKey: 'idem-remember-1' };
    // Refused callers decide nothing and store nothing.
    assert.equal((await decide(card.planId, body, { token: generalToken })).status, 403);
    assert.equal(existsSync(inbox), false);
    assert.equal((await decide(card.planId, body)).status, 200);
    const names = readdirSync(inbox);
    assert.equal(names.length, 1);
    const note = readFileSync(join(inbox, names[0]!), 'utf8');
    assert.match(note, /kind: decision/);
    assert.match(note, /The person rejected version \d+ of a plan of the General \(shadow mode: recorded, no task was created\)\./);
    assert.match(note, /- Goal: Add a retry with backoff to the sync client/);
    assert.match(note, /- Step 1: Retry/);
    assert.ok(note.includes(`- Plan: ${card.planId}`));
    assert.ok(note.includes(dev.id), 'who decided');
    // The lost answer asked again: the stored decision, no second note.
    const again = await decide(card.planId, body);
    assert.equal(again.body.outcome, 'replay');
    assert.equal(readdirSync(inbox).length, 1);
  } finally { setSetting('TIMON_VAULT_PATH', ''); invalidateSettingsCache(); }
});
