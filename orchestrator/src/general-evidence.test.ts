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
const { INVENTORY_FORMAT } = await import('./general/plan-gate.js');
const { hashPassword } = await import('./users/password.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { registerGeneralEvidenceRoutes } = await import('./plugins-bundled/general/evidence-routes.js');
const { createProject, readMeta, writeMeta } = await import('./projects.js');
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
  // genmodels-s2: a model sent the same plan four times. The answer says a retry changes nothing
  // and where to go instead: the person registers the project, or the step goes without a repo.
  const said = String(badRepo.body.error);
  assert.match(said, /again fails the same way/, said);
  assert.match(said, /ask the person to register project nope/, said);
  assert.match(said, /Research, doc and chore steps may leave repo and targetBranch out/, said);
  // That way is open: a doc step without a repo is a valid plan.
  const noRepo = await post('/api/general/plans/submit', {
    ...PLAN, steps: [{ id: 'd1', title: 'Notes', kind: 'doc', acceptance: 'the notes name the three retry delays' }],
  });
  assert.equal(noRepo.status, 200, JSON.stringify(noRepo.body));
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

// ── Codex p13s3codex1 ──────────────────────────────────────────────────────

test('p13s3codex1 H1: a General mission reaches no relayed MCP server; a normal mission still does', async () => {
  const { missionHasServer } = await import('./mcp-relay-server.js');
  const { upsertAgent } = await import('./agent.js');
  upsertAgent({ name: 'relay-general', system_prompt: 'x', config: { cwd: tmpdir(), backend: 'claude', skills: [], mcp_servers: ['srv-oauth'], memory_scope: 'NONE' } });
  const g = randomUUID();
  dbApi.createMission(g, 'relay-general', 'general relay', undefined, dev.id);
  generalStore.ensureInstance({ id: 'g-relay', ownerUserId: 'u-relay', agentName: 'relay-general', now: Date.now() });
  generalStore.linkGeneralMission({ generalId: 'g-relay', missionId: g, now: Date.now() });
  const p = randomUUID();
  dbApi.createMission(p, 'relay-general', 'plain relay', undefined, dev.id);
  assert.equal(missionHasServer(p, 'relay-general', 'srv-oauth'), true);
  assert.equal(missionHasServer(g, 'relay-general', 'srv-oauth'), false);
});

test('p13s3codex1 H2: a search still running when the plan is revised does not count for the revision', async () => {
  const { upstreamRouteDeps } = await import('./plugins-bundled/general/evidence-routes.js');
  const { Readable } = await import('node:stream');
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  // The transport says when the search is under way: the revision lands after the plan was read.
  let entered!: () => void;
  const searching = new Promise<void>((r) => { entered = r; });
  upstreamRouteDeps.current = {
    lookup: async () => [{ address: '140.82.112.6', family: 4 as const }],
    transport: (async () => {
      entered();
      await gate;
      return { status: 200, headers: { 'content-type': 'application/json' }, body: Readable.from([Buffer.from(JSON.stringify({ total_count: 1, total: 1, items: [], objects: [] }))]) };
    }) as never,
  };
  try {
    const first = await post('/api/general/plans/submit', PLAN);
    const planId = first.body.plan.id as string;
    const pending = post('/api/general/evidence/upstream-search', { planId, queries: ['backoff retry'] });
    await searching;
    const revised = await post('/api/general/plans/submit', { planId, baseVersion: 1, ...PLAN, goal: 'Something else entirely, with a queue' });
    assert.equal(revised.body.plan.version, 2);
    release();
    const late = await pending;
    assert.equal(late.status, 409, JSON.stringify(late.body));
    assert.equal(late.body.code, 'general_plan_changed');
    assert.equal(generalStore.listEvidence(planId, 2).filter((e) => e.kind === 'upstream').length, 0);
  } finally {
    upstreamRouteDeps.current = {};
  }
});

test('p13s3codex1 M3: a project whose .git points elsewhere is not read', async () => {
  const pointer = mkdtempSync(join(tmpdir(), 'timon-general-evidence-pointer-'));
  writeFileSync(join(pointer, '.git'), `gitdir: ${join(repoDir, '.git')}\n`);
  createProject('evpointer', { name: 'evpointer', cwd: pointer });
  const r = await post('/api/general/plans/submit', { ...PLAN, steps: [{ ...PLAN.steps[0], repo: 'evpointer' }] });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'general_repo_unavailable');
});

test('p13s3codex1 M4: a code search that did not complete is no inventory', async () => {
  const { getHost } = await import('./host/index.js');
  const host = getHost();
  const original = host.execAsync.bind(host);
  const first = await post('/api/general/plans/submit', PLAN);
  const planId = first.body.plan.id as string;
  host.execAsync = (async (name: string, args: string[], opts?: unknown) => {
    if (name === 'git' && args.includes('grep')) return { code: 128, stdout: '', stderr: 'fatal: timeout' };
    return original(name, args, opts as never);
  }) as typeof host.execAsync;
  try {
    const r = await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['backoffRetry'] });
    assert.equal(r.status, 502, JSON.stringify(r.body));
    assert.equal(r.body.code, 'general_inventory_failed');
    assert.equal(generalStore.listEvidence(planId, 1).filter((e) => e.kind === 'inventory').length, 0);
  } finally {
    host.execAsync = original;
  }
});

test('p13s3codex1 M5: a step naming a repo needs its branch, whatever its kind', async () => {
  const r = await post('/api/general/plans/submit', {
    ...PLAN, steps: [{ id: 'd1', title: 'Notes', kind: 'doc', repo: 'evrepo', paths: ['retry.ts'], acceptance: 'the retry notes describe the backoff' }],
  });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'general_plan_invalid');
});

test('p13s3codex1 M6: memory evidence reads the scope\'s projects only, not another project\'s rules', async () => {
  dbApi.insertRule({ scope: 'project', project: 'evrepo', kind: 'pitfall', text: 'zebracrossing rule of the plan repo' });
  dbApi.insertRule({ scope: 'project', project: 'unrelated', kind: 'pitfall', text: 'zebracrossing rule of another project' });
  const first = await post('/api/general/plans/submit', PLAN);
  const planId = first.body.plan.id as string;
  const r = await post('/api/general/evidence/memory', { planId, queries: ['zebracrossing'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.summary, [{ query: 'zebracrossing', project: 'evrepo', count: 1 }]);
});

test('the memory check also searches the person\'s vault: a few short hits per query come back, the paths are kept as evidence (wrong: the vault is never consulted)', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'timon-general-evidence-vault-'));
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(vault, 'Fehler'));
  writeFileSync(join(vault, 'Fehler', 'epipe-stdin-cli-beendet.md'), 'Kurz: write EPIPE when a CLI exits before reading stdin. Stichworte: epipe stdin one-shot\n');
  for (let i = 0; i < 5; i += 1) writeFileSync(join(vault, 'Fehler', `stdin-note-${i}.md`), 'Kurz: something about epipe and stdin\n');
  setSetting('TIMON_VAULT_PATH', vault); invalidateSettingsCache();
  try {
    const first = await post('/api/general/plans/submit', PLAN);
    const planId = first.body.plan.id as string;
    const r = await post('/api/general/evidence/memory', { planId, queries: ['epipe stdin'] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const hit = r.body.summary.find((s: { source?: string }) => s.source === 'vault');
    assert.ok(hit, JSON.stringify(r.body.summary));
    assert.equal(hit.hits.length, 3, 'at most three hits per query: the General never reads the vault whole');
    assert.equal(hit.hits[0].path, 'Fehler/epipe-stdin-cli-beendet.md', 'the path weighs most');
    assert.ok(hit.hits[0].snippet.length <= 240);
    assert.deepEqual(hit.hits.map((h: { trust: string }) => h.trust), ['person', 'person', 'person'], 'every vault hit names its trust');
  } finally {
    setSetting('TIMON_VAULT_PATH', ''); invalidateSettingsCache();
  }
});

test('without a vault the memory check answers exactly as before', async () => {
  const first = await post('/api/general/plans/submit', PLAN);
  const r = await post('/api/general/evidence/memory', { planId: first.body.plan.id, queries: ['nothing-in-a-vault'] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.summary.every((s: { source?: string }) => s.source !== 'vault'));
});

// ── Codex p13s4codex1 ──────────────────────────────────────────────────────

test('p13s4codex1 M2: a timeout, an output overflow or a refused git call is no empty search', async () => {
  const { getHost } = await import('./host/index.js');
  const host = getHost();
  const original = host.execAsync.bind(host);
  const first = await post('/api/general/plans/submit', PLAN);
  const planId = first.body.plan.id as string;
  // What the host adapter answers in each case: all three carry exit code 1, like "no match".
  const failures = [
    { code: 1, stdout: '', stderr: '', timedOut: true },
    { code: 1, stdout: 'HEAD:retry.ts:1:export function backoffRetry', stderr: '' },
    { code: 1, stdout: '', stderr: 'git: refused: core.fsmonitor is set' },
  ];
  try {
    for (const answer of failures) {
      host.execAsync = (async (name: string, args: string[], opts?: unknown) => {
        if (name === 'git' && args.includes('grep')) return answer;
        return original(name, args, opts as never);
      }) as typeof host.execAsync;
      const r = await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['backoffRetry'] });
      assert.equal(r.status, 502, `${JSON.stringify(answer)} -> ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, 'general_inventory_failed');
    }
    assert.equal(generalStore.listEvidence(planId, 1).filter((e) => e.kind === 'inventory').length, 0);
  } finally {
    host.execAsync = original;
  }
  // A real empty search still counts as an empty finding.
  const none = await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['nothingmatchesthis'] });
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.equal(none.body.summary[0].searches[0].codeHits, 0);
});

// ── Codex p13s4codex2 ──────────────────────────────────────────────────────

test('p13s4codex2 M2: a git grep stopped by a signal is no empty search; a stored inventory carries its format', async () => {
  const { getHost } = await import('./host/index.js');
  const host = getHost();
  const original = host.execAsync.bind(host);
  const first = await post('/api/general/plans/submit', PLAN);
  const planId = first.body.plan.id as string;
  try {
    // The OS terminated `git grep` before it wrote anything: exit 1, no output, `signalled`.
    host.execAsync = (async (name: string, args: string[], opts?: unknown) => {
      if (name === 'git' && args.includes('grep')) return { code: 1, stdout: '', stderr: '', signalled: true };
      return original(name, args, opts as never);
    }) as typeof host.execAsync;
    const r = await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['backoffRetry'] });
    assert.equal(r.status, 502, JSON.stringify(r.body));
    assert.equal(r.body.code, 'general_inventory_failed');
    assert.equal(generalStore.listEvidence(planId, 1).filter((e) => e.kind === 'inventory').length, 0);
  } finally {
    host.execAsync = original;
  }
  const ok = await post('/api/general/evidence/inventory', { planId, repo: 'evrepo', queries: ['nothingmatchesthis'] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const stored = generalStore.listEvidence(planId, 1).filter((e) => e.kind === 'inventory');
  assert.equal(stored.length, 1);
  assert.equal((stored[0]!.payload as { format?: unknown }).format, INVENTORY_FORMAT);
});

test('p13s4codex1 M3: a .git folder whose commondir points to another repository is not read', async () => {
  const linked = mkdtempSync(join(tmpdir(), 'timon-general-evidence-commondir-'));
  execFileSync('git', ['init', '-q', '-b', 'main', linked]);
  writeFileSync(join(linked, '.git', 'commondir'), `${join(repoDir, '.git')}\n`);
  createProject('evcommondir', { name: 'evcommondir', cwd: linked });
  const r = await post('/api/general/plans/submit', { ...PLAN, steps: [{ ...PLAN.steps[0], repo: 'evcommondir' }] });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, 'general_repo_unavailable');
});

test('p14leancodex1 L4: a moved checkout of a registered project says to revise the plan with the same repo (wrong: register it or pick another)', async () => {
  const repoAt = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    writeFileSync(join(dir, 'retry.ts'), 'export const x = 1;\n');
    execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', '.']);
    execFileSync('git', ['-C', dir, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init']);
    return dir;
  };
  createProject('evmoved', { name: 'evmoved', cwd: repoAt('timon-general-evidence-before-') });
  const first = await post('/api/general/plans/submit', { ...PLAN, steps: [{ ...PLAN.steps[0], repo: 'evmoved' }] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  writeMeta('evmoved', { ...readMeta('evmoved'), cwd: repoAt('timon-general-evidence-after-') });
  const r = await post('/api/general/evidence/inventory', { planId: first.body.plan.id, repo: 'evmoved', queries: ['export'] });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'general_repo_unavailable');
  const message = JSON.stringify(r.body);
  assert.match(message, /revise the plan/i);
  assert.match(message, /same repo/i);
  assert.doesNotMatch(message, /register project/i);
});
