/**
 * One pull request per plan (D10): the General integrates a package into the
 * plan's branch (real git in mkdtemp), the branch is pushed to the plan's open
 * pull request, and the draft turns ready once every package is integrated.
 * gh and the network side of git are stand-ins: nothing reaches GitHub.
 *
 * `npm test -- src/plan-pr-integrate.test.ts`
 */
import './test-home.js';
import '../tests/helpers/all-backends.js';
import '../tests/helpers/no-load-gate.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-plan-pr-integrate-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
const EMPTY_GLOBAL = join(ROOT, 'empty.gitconfig');
writeFileSync(EMPTY_GLOBAL, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { dbApi } = await import('./db.js');
const { config, setConfig } = await import('./config/load.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { GENERAL_LANDING, integrateTaskBranch } = await import('./general-integrate.js');
const { planBranchFor } = await import('./plan-pr.js');
const { updateProjectIntegration } = await import('./project-integration.js');
type PlanPublishDeps = import('./plan-pr.js').PlanPublishDeps;

const GENERAL = 'Jarvis';
const REMOTE_URL = 'git@github.com:acme/app.git';
const PASS_COMMENT = 'verdict: pass\nchecks: npm test -> pass\n\n```json\n{"findings": [], "suggested_fixes": ""}\n```';

const cfg = config();
setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: true } } } });
upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(repo: string, file: string, content: string): string {
  writeFileSync(join(repo, file), content);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', `feat: add ${file}`);
  return git(repo, 'rev-parse', 'HEAD');
}

let n = 0;

/** A pull-request project, a plan of `packages` code packages, its branch with
 *  its start commit pushed and its draft open, as the first start leaves them. */
function planFixture(packages: number, opts: { draftOpen?: boolean } = {}) {
  const repo = join(ROOT, `repo-${++n}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 't');
  git(repo, 'config', 'user.email', 't@t');
  commit(repo, 'a.txt', `a ${n}\n`);
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'remote', 'add', 'origin', REMOTE_URL);
  git(repo, 'checkout', '-q', '--detach');
  const slug = `pp-${n}`;
  dbApi.upsertProject(slug, { cwd: repo });
  updateProjectIntegration(slug, { mode: 'pr', account: 'ai-bot', remote_url: REMOTE_URL });
  const { plan, items } = dbApi.createPlanWithItems({
    project: slug, title: `Plan number ${'x'.repeat(n)}`,
    items: Array.from({ length: packages }, (_, i) => ({ text: `Package ${i + 1}`, kind: 'code' as const, acceptance: ['the change is there and tested'], base: 'main' })),
  });
  const landing = planBranchFor(plan);
  assert.equal(landing.kind, 'pr');
  const planBranch = landing.kind === 'pr' ? landing.branch : '';
  git(repo, 'branch', '--no-track', planBranch, 'main');
  const tip = git(repo, 'rev-parse', 'main');
  const start = git(repo, 'commit-tree', `${tip}^{tree}`, '-p', tip, '-m', 'chore: start the plan');
  git(repo, 'update-ref', `refs/heads/${planBranch}`, start, tip);
  const row = dbApi.recordIntegration({ repo, branch: planBranch, remote: 'origin', target: 'main', mode: 'pr', project: slug });
  if (opts.draftOpen !== false) dbApi.markIntegrationOpen(row.id, { number: 3, url: 'https://github.com/acme/app/pull/3', headSha: start });
  return { repo, slug, plan, items, planBranch, start };
}

/** A package's chain: its code on `timon/task/<id>` from the plan's branch, a passed review, the General's merge. */
function packageChain(f: ReturnType<typeof planFixture>, index: number) {
  const codeId = randomUUID();
  const branch = `timon/task/${codeId}`;
  git(f.repo, 'checkout', '-q', '-b', branch, f.planBranch);
  const b = commit(f.repo, `p${index}.txt`, `package ${index} of ${n}\n`);
  git(f.repo, 'checkout', '-q', '--detach');
  const item = f.items[index]!;
  dbApi.createTask(codeId, item.text, 'p.coder', { type: 'code', project: f.slug, baseBranch: f.planBranch, integrationMode: 'pr', baseRef: 'origin/main' });
  dbApi.setTaskWorktree(codeId, f.repo, branch, f.planBranch);
  dbApi.setTaskTodoId(codeId, item.id);
  dbApi.markProjectTodoPromoted(item.id, codeId);
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'done' });
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, `review iter:1 — ${item.text}`, 'p.coder', { type: 'review', deps: [codeId], baseBranch: f.planBranch, integrationMode: 'pr' });
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  dbApi.setTaskReviewedCommit(reviewId, b);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: PASS_COMMENT });
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, `merge — ${item.text}`, GENERAL, {
    type: 'merge', deps: [reviewId], baseBranch: f.planBranch, integrationMode: 'pr', baseRef: 'origin/main',
    landing: GENERAL_LANDING, parentTaskId: reviewId, project: f.slug,
  });
  return { codeId, mergeId, b };
}

type Calls = { push: string[]; ready: Array<{ repo: string; number: number }> };
let calls: Calls;
beforeEach(() => { calls = { push: [], ready: [] }; });

function deps(remoteHead: () => string | null): PlanPublishDeps {
  return {
    forge: () => ({
      async login() { return { ok: true, login: 'ai-bot' }; },
      async createPullRequest() { throw new Error('no pull request is opened here'); },
    }),
    transport: () => ({
      async remoteBranchSha() { return { ok: true, sha: remoteHead() }; },
      async fetchBranch() { return { ok: true }; },
      async pushBranch(url, branch) { calls.push.push(`${url} ${branch}`); return { ok: true }; },
    }),
    publicTree: async () => ({ ran: false }),
    readyMarker: () => ({ async markReady(repo, number) { calls.ready.push({ repo, number }); return { ok: true }; } }),
  };
}

test('a package is merged into the plan\'s branch, never into main, and pushed to the plan\'s pull request', async () => {
  const f = planFixture(2);
  const c = packageChain(f, 0);
  const mainBefore = git(f.repo, 'rev-parse', 'main');
  const r = await integrateTaskBranch(c.mergeId, deps(() => f.start));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.base, f.planBranch);
  const tip = git(f.repo, 'rev-parse', f.planBranch);
  assert.equal(tip, r.sha);
  assert.equal(git(f.repo, 'rev-parse', `${tip}^1`), f.start);
  assert.equal(git(f.repo, 'rev-parse', `${tip}^2`), c.b);
  assert.equal(git(f.repo, 'rev-parse', 'main'), mainBefore, 'main is only reached through the pull request');
  assert.equal(dbApi.getTask(c.mergeId)?.status, 'DONE');
  assert.deepEqual(calls.push, [`${REMOTE_URL} ${f.planBranch}`]);
  assert.equal(dbApi.getIntegration(f.repo, f.planBranch)?.head_sha, tip);
  // One package of two: the draft stays a draft.
  assert.deepEqual(calls.ready, []);
  assert.match(r.ok ? r.note ?? '' : '', /pushed/);
});

test('a package whose code task still has its linked worktree is pushed to the plan\'s pull request (C8)', async () => {
  // Live 06/12: the code task's checkout is a linked worktree of the project
  // until the collector disposes it; the integration row sits under the
  // project's folder, and was not found from the worktree's path.
  const f = planFixture(2);
  const c = packageChain(f, 0);
  const wt = join(ROOT, `wt-${n}`);
  git(f.repo, 'worktree', 'add', '-q', '--detach', wt, `timon/task/${c.codeId}`);
  dbApi.setTaskWorktree(c.codeId, wt, `timon/task/${c.codeId}`, f.planBranch);
  const r = await integrateTaskBranch(c.mergeId, deps(() => f.start));
  assert.ok(r.ok, JSON.stringify(r));
  const tip = git(f.repo, 'rev-parse', f.planBranch);
  assert.equal(tip, r.sha);
  assert.deepEqual(calls.push, [`${REMOTE_URL} ${f.planBranch}`]);
  assert.equal(dbApi.getIntegration(f.repo, f.planBranch)?.head_sha, tip);
  assert.match(r.ok ? r.note ?? '' : '', /pushed/);
});

test('the last package integrated turns the draft ready; merging stays the person\'s', async () => {
  const f = planFixture(2);
  const first = packageChain(f, 0);
  const r1 = await integrateTaskBranch(first.mergeId, deps(() => f.start));
  assert.ok(r1.ok, JSON.stringify(r1));
  const second = packageChain(f, 1);
  const pushedHead = git(f.repo, 'rev-parse', f.planBranch);
  const r2 = await integrateTaskBranch(second.mergeId, deps(() => pushedHead));
  assert.ok(r2.ok, JSON.stringify(r2));
  assert.deepEqual(calls.ready, [{ repo: 'acme/app', number: 3 }]);
  assert.match(r2.ok ? r2.note ?? '' : '', /ready/);
  assert.equal(dbApi.getIntegration(f.repo, f.planBranch)?.state, 'open', 'nothing merges the pull request here');
});

test('a draft that is not open yet: the package is integrated locally, nothing is pushed', async () => {
  const f = planFixture(1, { draftOpen: false });
  const c = packageChain(f, 0);
  const r = await integrateTaskBranch(c.mergeId, deps(() => null));
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(calls.push, []);
  assert.deepEqual(calls.ready, []);
  assert.match(r.ok ? r.note ?? '' : '', /not open yet/);
});

test('a job on a pull request branch outside a plan is still refused', async () => {
  const f = planFixture(1);
  const c = packageChain(f, 0);
  dbApi.setTaskTodoId(c.codeId, null);
  const r = await integrateTaskBranch(c.mergeId, deps(() => f.start));
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : JSON.stringify(r.body), /integrate_remote_not_yet/);
  assert.deepEqual(calls.push, []);
});
