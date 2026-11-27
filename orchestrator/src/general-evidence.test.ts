/**
 * P13 S3b — evidence tools and plan submission (design Kap. 4, tests 15/15b/17d) behind the real
 * auth middleware: only the General mission's token, daemon-run memory and inventory searches,
 * the model's verdicts labelled as such, the gate's refusal list, the pass to `researched`.
 */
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

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-general-evidence-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi, generalStore } = await import('./db.js');
const { hashPassword } = await import('./users/password.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { registerGeneralEvidenceRoutes } = await import('./plugins-bundled/general/evidence-routes.js');
const { createProject } = await import('./projects.js');
const { setSetting, invalidateSettingsCache } = await import('./settings.js');

function mode(v: string): void { setSetting('TIMON_GENERAL', v); invalidateSettingsCache(); }
mode('shadow');

// A project with a git repo: one file mentions the thing the plan wants to build.
const repoDir = mkdtempSync(join(tmpdir(), 'timon-general-evidence-repo-'));
const gitIn = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
execFileSync('git', ['init', '-q', '-b', 'main', repoDir]);
gitIn('config', 'user.email', 't@example.com'); gitIn('config', 'user.name', 'T');
writeFileSync(join(repoDir, 'retry.ts'), 'export function backoffRetry() { return 1; }\n');
gitIn('add', '.'); gitIn('commit', '-q', '-m', 'init');
createProject('evrepo', { name: 'evrepo', cwd: repoDir });

const dev = createTestAccount(dbApi, { email: 'dev@example.com', name: 'Dev', passwordHash: await hashPassword('x-secret'), isSuperadmin: false });
const now = Date.now();
const generalMission = randomUUID();
dbApi.createMission(generalMission, 'general-ev', 'general conversation', undefined, dev.id);
generalStore.ensureInstance({ id: 'g-ev', ownerUserId: dev.id, agentName: 'general-ev', now });
generalStore.linkGeneralMission({ generalId: 'g-ev', missionId: generalMission, now });
const generalToken = issueMissionApiToken(generalMission);
const plainMission = randomUUID();
dbApi.createMission(plainMission, 'orchestrator', 'plain', undefined, dev.id);
const plainToken = issueMissionApiToken(plainMission);

const app = express();
app.use(express.json());
app.use(createDaemonAuthMiddleware({ token: 'daemon-token-for-test', required: true }));
registerGeneralEvidenceRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); mode('off'); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function post(path: string, body: unknown, token = generalToken): Promise<{ status: number; body: Record<string, any> }> {
  const r = await fetch(base + path, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as Record<string, any> };
}

const PLAN = {
  goal: 'Add a retry with backoff to the sync client',
  steps: [{ id: 's1', title: 'Retry', kind: 'code', repo: 'evrepo', targetBranch: 'main', paths: ['retry.ts'], acceptance: 'a failing call is retried three times with backoff' }],
  dependencies: [],
};

test('only the General mission reaches the evidence routes; off answers 404', async () => {
  const plain = await post('/api/general/plans/submit', PLAN, plainToken);
  assert.equal(plain.status, 403);
  assert.equal(plain.body.code, 'general_only');
  mode('off');
  try {
    const off = await post('/api/general/plans/submit', PLAN);
    assert.equal(off.status, 404);
    assert.equal(off.body.code, 'general_off');
  } finally { mode('shadow'); }
});

test('a plan without research is refused with the list; with three of four the missing one is named; all four → researched', async () => {
  const first = await post('/api/general/plans/submit', PLAN);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.plan.state, 'draft');
  assert.equal(first.body.gate.ok, false);
  assert.deepEqual(first.body.gate.missing, ['memory', 'inventory', 'upstream', 'license']);
  const planId = first.body.plan.id as string;
  const version = first.body.plan.version as number;

  const mem = await post('/api/general/evidence/memory', { planId, queries: ['backoff retry'] });
  assert.equal(mem.status, 200, JSON.stringify(mem.body));
  const inv = await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['backoffRetry'] });
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.equal(inv.body.summary[0].searches[0].codeHits, 1, 'the daemon ran git grep at HEAD and found the existing function');
  assert.match(inv.body.summary[0].headSha, /^[0-9a-f]{40}$/);
  const lic = await post('/api/general/evidence/license', { planId, noForeignCode: true });
  assert.equal(lic.status, 200, JSON.stringify(lic.body));

  // Three of four: only upstream missing.
  const three = await post('/api/general/plans/submit', { planId, baseVersion: version });
  assert.equal(three.body.gate.ok, false);
  assert.deepEqual(three.body.gate.missing, ['upstream']);

  // A model verdict alone is no search (17d): still missing.
  const verdict = await post('/api/general/evidence/upstream-record', { planId, sources: [{ url: 'https://github.com/x/y', verdict: 'idea' }] });
  assert.equal(verdict.status, 200, JSON.stringify(verdict.body));
  assert.equal(verdict.body.summary.mode, 'attestation');
  const still = await post('/api/general/plans/submit', { planId, baseVersion: version });
  assert.deepEqual(still.body.gate.missing, ['upstream']);

  // `{none, reason}` counts (decision 2).
  await post('/api/general/evidence/upstream-record', { planId, none: true, reason: 'an internal retry helper, nothing to adopt' });
  const passed = await post('/api/general/plans/submit', { planId, baseVersion: version });
  assert.equal(passed.body.gate.ok, true, JSON.stringify(passed.body.gate));
  assert.equal(passed.body.plan.state, 'researched');
  assert.equal(passed.body.plan.evidenceSetId, passed.body.gate.evidenceSetId);

  // A researched plan takes no new evidence.
  const late = await post('/api/general/evidence/memory', { planId, queries: ['late'] });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'general_plan_not_editable');
});

test('scope change: a revision adding a dependency leaves it uncovered; a stale baseVersion is plan_changed', async () => {
  const first = await post('/api/general/plans/submit', PLAN);
  const planId = first.body.plan.id as string;
  await post('/api/general/evidence/memory', { planId, queries: ['backoff retry'] });
  await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['backoffRetry'] });
  await post('/api/general/evidence/upstream-record', { planId, none: true, reason: 'an internal retry helper, nothing to adopt' });
  await post('/api/general/evidence/license', { planId, noForeignCode: true });

  const stale = await post('/api/general/plans/submit', { planId, baseVersion: 99 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'general_plan_changed');

  const revised = await post('/api/general/plans/submit', { planId, baseVersion: 1, ...PLAN, dependencies: ['p-retry'] });
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.equal(revised.body.plan.version, 2);
  assert.equal(revised.body.gate.ok, false);
  assert.ok(revised.body.gate.uncovered.includes('p-retry'), JSON.stringify(revised.body.gate));
});

test('inputs are checked: unknown repo, repo outside the scope, option-like paths, short queries, foreign plan', async () => {
  const badRepo = await post('/api/general/plans/submit', { ...PLAN, steps: [{ ...PLAN.steps[0], repo: 'nope' }] });
  assert.equal(badRepo.status, 400);
  assert.equal(badRepo.body.code, 'general_repo_unavailable');
  const optionPath = await post('/api/general/plans/submit', { ...PLAN, steps: [{ ...PLAN.steps[0], paths: ['--output=x'] }] });
  assert.equal(optionPath.status, 400);
  const parent = await post('/api/general/plans/submit', { ...PLAN, steps: [{ ...PLAN.steps[0], paths: ['../etc'] }] });
  assert.equal(parent.status, 400);
  const first = await post('/api/general/plans/submit', PLAN);
  const planId = first.body.plan.id as string;
  const short = await post('/api/general/evidence/memory', { planId, queries: ['ab'] });
  assert.equal(short.status, 400);
  const outside = await post('/api/general/evidence/inventory', { planId, repo: 'other', queries: ['backoffRetry'] });
  assert.equal(outside.status, 400);
  assert.equal(outside.body.code, 'general_repo_not_in_scope');
  const foreign = await post('/api/general/evidence/memory', { planId: 'gp_not-mine', queries: ['backoff'] });
  assert.equal(foreign.status, 404);
});

test('upstream through the daemon: a search with an answer counts, an all-failed search and a fetch do not (17d)', async () => {
  const { upstreamRouteDeps } = await import('./plugins-bundled/general/evidence-routes.js');
  const { Readable } = await import('node:stream');
  const lookup = async (host: string) => {
    if (!['api.github.com', 'registry.npmjs.org', 'github.com'].includes(host)) throw new Error('ENOTFOUND');
    return [{ address: '140.82.112.6', family: 4 as const }];
  };
  let rateLimited = false;
  const transport = async (req: { url: URL }) => {
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      ({ status, headers: { 'content-type': 'application/json', ...headers }, body: Readable.from([Buffer.from(JSON.stringify(body))]) });
    if (rateLimited) return json(429, { message: 'rate' }, { 'x-ratelimit-remaining': '0' });
    if (req.url.host === 'github.com') return { status: 200, headers: { 'content-type': 'text/html' }, body: Readable.from([Buffer.from('<h1>repo</h1>')]) };
    if (req.url.pathname === '/search/repositories') return json(200, { total_count: 1, items: [{ full_name: 'a/retry', html_url: 'https://github.com/a/retry', updated_at: '2026-01-01T00:00:00Z' }] });
    if (req.url.pathname === '/search/code') return json(401, { message: 'auth' });
    return json(200, { total: 1, objects: [{ package: { name: 'p-retry', version: '6.0.0', links: { npm: 'https://www.npmjs.com/package/p-retry' } } }] });
  };
  upstreamRouteDeps.current = { lookup, transport: transport as never };
  try {
    const mk = async () => {
      const first = await post('/api/general/plans/submit', PLAN);
      const planId = first.body.plan.id as string;
      await post('/api/general/evidence/memory', { planId, queries: ['backoff retry'] });
      await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['backoffRetry'] });
      await post('/api/general/evidence/license', { planId, noForeignCode: true });
      return planId;
    };
    // A fetched page alone is no search.
    const a = await mk();
    const check = await post('/api/general/evidence/upstream-check', { planId: a, url: 'https://github.com/a/retry' });
    assert.equal(check.status, 200, JSON.stringify(check.body));
    assert.equal(check.body.summary.status, 200);
    assert.deepEqual((await post('/api/general/plans/submit', { planId: a, baseVersion: 1 })).body.gate.missing, ['upstream']);
    // Every source rate-limited: kept, but no search.
    rateLimited = true;
    const failed = await post('/api/general/evidence/upstream-search', { planId: a, queries: ['backoff retry'] });
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.counts, false);
    assert.deepEqual((await post('/api/general/plans/submit', { planId: a, baseVersion: 1 })).body.gate.missing, ['upstream']);
    // One source answered: a daemon search, the gate passes.
    rateLimited = false;
    const ok = await post('/api/general/evidence/upstream-search', { planId: a, queries: ['backoff retry'] });
    assert.equal(ok.body.counts, true, JSON.stringify(ok.body));
    const passed = await post('/api/general/plans/submit', { planId: a, baseVersion: 1 });
    assert.equal(passed.body.gate.ok, true, JSON.stringify(passed.body.gate));
    // A destination off the list is blocked and stored as a check, not fetched.
    const b = await mk();
    const blocked = await post('/api/general/evidence/upstream-check', { planId: b, url: 'https://example.com/x' });
    assert.equal(blocked.body.summary.blocked, true);
    const short = await post('/api/general/evidence/upstream-search', { planId: b, queries: ['ab'] });
    assert.equal(short.status, 400);
  } finally {
    upstreamRouteDeps.current = {};
  }
});
