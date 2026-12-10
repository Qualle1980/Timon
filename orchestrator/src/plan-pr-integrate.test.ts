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

/**
 * A forge whose branch starts at `remoteHead()` and then shows what a push sent.
 * `down`: every push fails (network); `lost`: git reports a push the forge never shows.
 */
function deps(remoteHead: () => string | null, forge: { down?: boolean; lost?: boolean } = {}): PlanPublishDeps {
  let shown: string | null | undefined;
  return {
    forge: () => ({
      async login() { return { ok: true, login: 'ai-bot' }; },
      async createPullRequest() { throw new Error('no pull request is opened here'); },
    }),
    transport: (repo) => ({
      async remoteBranchSha() { return { ok: true, sha: shown === undefined ? remoteHead() : shown }; },
      async fetchBranch() { return { ok: true }; },
      async pushBranch(url, branch) {
        calls.push.push(`${url} ${branch}`);
        if (forge.down) return { ok: false, code: 'failed', reason: 'Could not resolve host: github.com' };
        if (!forge.lost) shown = git(repo, 'rev-parse', branch);
        return { ok: true };
      },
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

test('acceptance: the last push fails, Timon restarts, the same commit reaches the pull request; no second integration, no merge', async () => {
  // Live test 2026-12-06: the package was integrated, the push failed, and the
  // pull request stayed empty while the General was told nothing went wrong.
  const f = planFixture(2);
  const c = packageChain(f, 0);
  const r = await integrateTaskBranch(c.mergeId, deps(() => f.start, { down: true }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.published, false, 'never "published" on a failed push');
  assert.match(r.note ?? '', /publishes it again/);
  const integrated = r.sha;
  assert.equal(dbApi.getTask(c.mergeId)?.status, 'DONE', 'the package is integrated locally');
  const row = dbApi.getIntegration(f.repo, f.planBranch)!;
  assert.equal(row.publish_pending_sha, integrated, 'the outbox keeps the commit');
  assert.equal(row.head_sha, f.start, 'the pull request does not have it');

  // A restart: nothing but the database and the repository survive.
  const { republishPendingPlans } = await import('./plan-publish-outbox.js');
  const mine = (outcomes: Awaited<ReturnType<typeof republishPendingPlans>>): string[] =>
    outcomes.filter((o) => o.integrationId === row.id).map((o) => o.result);
  assert.deepEqual(mine(await republishPendingPlans(deps(() => f.start))), ['published']);
  const after = dbApi.getIntegration(f.repo, f.planBranch)!;
  assert.equal(after.head_sha, integrated, 'the same commit is on the pull request');
  assert.equal(after.publish_pending_sha ?? null, null, 'the outbox is empty once the forge shows it');
  assert.equal(git(f.repo, 'rev-parse', f.planBranch), integrated, 'nothing was integrated again');
  assert.equal(dbApi.getTask(c.mergeId)?.merged_commit_sha, integrated);
  assert.equal(after.state, 'open', 'nothing merges the pull request');
  assert.deepEqual(calls.ready, [], 'one package of two: the draft stays a draft');

  // A second pass has nothing left; integrating the package again is refused.
  assert.deepEqual(mine(await republishPendingPlans(deps(() => integrated))), []);
  const again = await integrateTaskBranch(c.mergeId, deps(() => integrated));
  assert.equal(again.ok, false);
  assert.match(again.ok ? '' : JSON.stringify(again.body), /task_already_merged/);
});

test('a push git calls a success is not published until the forge shows it', async () => {
  const f = planFixture(2);
  const c = packageChain(f, 0);
  const r = await integrateTaskBranch(c.mergeId, deps(() => f.start, { lost: true }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.published, false);
  assert.match(r.note ?? '', /does not show/);
  assert.equal(dbApi.getIntegration(f.repo, f.planBranch)?.publish_pending_sha, r.sha);
  assert.equal(dbApi.getProjectTodo(f.items[0]!.id)?.published_at ?? null, null, 'never "in the pull request" for a push the forge does not show');
});

test('a package is stamped "in the pull request" only once the forge shows its merge, and only once', async () => {
  const f = planFixture(2);
  const c = packageChain(f, 0);
  const down = await integrateTaskBranch(c.mergeId, deps(() => f.start, { down: true }));
  assert.ok(down.ok, JSON.stringify(down));
  assert.equal(dbApi.getProjectTodo(f.items[0]!.id)?.published_at ?? null, null, 'a failed push stamps nothing');

  const { republishPendingPlans } = await import('./plan-publish-outbox.js');
  await republishPendingPlans(deps(() => f.start));
  const stamped = dbApi.getProjectTodo(f.items[0]!.id)?.published_at;
  assert.equal(typeof stamped, 'number', 'the forge shows it: the package is in the pull request');
  assert.equal(dbApi.getProjectTodo(f.items[1]!.id)?.published_at ?? null, null, 'a package not integrated yet is not stamped');

  // The next package's push keeps the first package's first time.
  const second = packageChain(f, 1);
  const head = git(f.repo, 'rev-parse', f.planBranch);
  const r2 = await integrateTaskBranch(second.mergeId, deps(() => head));
  assert.ok(r2.ok, JSON.stringify(r2));
  assert.equal(dbApi.getProjectTodo(f.items[0]!.id)?.published_at, stamped);
  assert.equal(typeof dbApi.getProjectTodo(f.items[1]!.id)?.published_at, 'number');
});

test('the outbox drops a commit the branch never got, and one whose pull request is concluded', async () => {
  const { republishPendingPlans } = await import('./plan-publish-outbox.js');
  const f = planFixture(1);
  const row = dbApi.getIntegration(f.repo, f.planBranch)!;
  // Recorded, then the daemon stopped before the branch moved.
  const stray = commit(f.repo, 'stray.txt', 'never integrated\n');
  git(f.repo, 'checkout', '-q', '--detach');
  dbApi.setIntegrationPublishPending(row.id, stray);
  const of = (id: string, outcomes: Awaited<ReturnType<typeof republishPendingPlans>>): string[] =>
    outcomes.filter((o) => o.integrationId === id).map((o) => o.result);
  assert.deepEqual(of(row.id, await republishPendingPlans(deps(() => f.start))), ['dropped']);
  assert.equal(dbApi.getIntegration(f.repo, f.planBranch)?.publish_pending_sha ?? null, null);

  const g = planFixture(1);
  const c = packageChain(g, 0);
  const r = await integrateTaskBranch(c.mergeId, deps(() => g.start, { down: true }));
  assert.ok(r.ok && r.published === false);
  const open = dbApi.getIntegration(g.repo, g.planBranch)!;
  dbApi.markIntegrationClosed(open.id);
  assert.deepEqual(of(open.id, await republishPendingPlans(deps(() => g.start))), ['dropped']);
  assert.equal(dbApi.getIntegration(g.repo, g.planBranch)?.publish_pending_sha ?? null, null);
});

test('routine (C6/C12): a plan package with a passed, checked review needs no card; anything less keeps it', async () => {
  const { routineRefusal } = await import('./general-integrate-approval.js');
  const f = planFixture(1);
  const c = packageChain(f, 0);
  assert.equal(routineRefusal(dbApi.getTask(c.mergeId)!), null, 'into the plan\'s branch, review passed with a check');

  const reviewId = (JSON.parse(dbApi.getTask(c.mergeId)!.deps) as string[])[0]!;
  const failed = 'verdict: pass\nchecks: npm test -> fail\n\n```json\n{"findings": []}\n```';
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: failed });
  assert.match(routineRefusal(dbApi.getTask(c.mergeId)!) ?? '', /no check that passed, or one that failed/);
  const severe = 'verdict: pass\nchecks: npm test -> pass\n\n```json\n{"findings": [{"severity": "high", "title": "x"}]}\n```';
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: severe });
  assert.match(routineRefusal(dbApi.getTask(c.mergeId)!) ?? '', /critical or high/);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: PASS_COMMENT });

  // Outside a plan the merge goes towards the target: the person's card, always.
  dbApi.setTaskTodoId(c.codeId, null);
  assert.match(routineRefusal(dbApi.getTask(c.mergeId)!) ?? '', /not a package of a work plan/);

  // A locally integrated project (no mode, as salon-termine in Livetest 9) never reaches a forge
  // by this merge: the General integrates its reviewed package himself, the review rules still hold.
  dbApi.setTaskIntegration(c.mergeId, null, null);
  assert.equal(routineRefusal(dbApi.getTask(c.mergeId)!), null, 'local project, review passed with a check');
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: failed });
  assert.match(routineRefusal(dbApi.getTask(c.mergeId)!) ?? '', /no check that passed, or one that failed/);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: PASS_COMMENT });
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
