/**
 * The plan's draft pull request is opened before the worker of its first code
 * package starts (D10): an empty start commit, the usual checks, a push never
 * forced, a draft. A failure blocks the task; nothing starts. A pull request
 * the forge already has is taken over.
 *
 * A real throwaway repository for what git answers locally; gh and the network
 * side of git are stand-ins: nothing here reaches GitHub or pushes anywhere.
 *
 * `npm test -- src/draft-pr-before-start.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import { dbApi, type TaskRow } from './db.js';
import type { CreatePullRequestOutcome, Forge, GitTransport, PullRequestInput } from './host/forge.js';
import type { GhLoginOutcome } from './host/gh.js';
import type { PrOpenDeps } from './pr-open.js';
import { blockIfDraftPullRequestFails, ensurePlanDraftPullRequest, planBranchFor } from './plan-pr.js';
import { updateProjectIntegration } from './project-integration.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'timon-draft-pr-')));
after(() => rmSync(root, { recursive: true, force: true }));
const REMOTE_URL = 'git@github.com:acme/app.git';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

type Fixture = { repo: string; branch: string; task: TaskRow; planId: string };
let counter = 0;

/** A plan of a pull-request project whose first code package was started, its
 *  branch cut from `origin/main` and recorded as the dispatcher does. */
function fixture(opts: { mode?: 'pr' | 'local'; title?: string } = {}): Fixture {
  counter += 1;
  const repo = join(root, `repo-${counter}`);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  git(repo, 'config', 'user.name', 'Acme Bot');
  git(repo, 'config', 'user.email', 'bot@acme.test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), 'app\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-q', '-m', 'chore: start');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'remote', 'add', 'origin', REMOTE_URL);

  const slug = `acme-${counter}`;
  dbApi.upsertProject(slug, { cwd: repo });
  updateProjectIntegration(slug, { mode: 'pr', account: 'ai-bot', remote_url: REMOTE_URL });
  const { plan, items } = dbApi.createPlanWithItems({
    project: slug, title: opts.title ?? 'Shopping list', goal: 'a list that keeps its items',
    items: [{ text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload of the page'], base: 'main' }],
  });
  const landing = planBranchFor(plan);
  assert.equal(landing.kind, 'pr');
  const branch = landing.kind === 'pr' ? landing.branch : '';
  git(repo, 'branch', '--no-track', branch, 'origin/main');
  const mode = opts.mode ?? 'pr';
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'Save the list', 'acme.coder', {
    type: 'code', project: slug, baseBranch: branch, integrationMode: mode, baseRef: 'origin/main',
  });
  dbApi.setTaskTodoId(taskId, items[0]!.id);
  dbApi.markProjectTodoPromoted(items[0]!.id, taskId);
  dbApi.recordIntegration({ repo, branch, remote: 'origin', target: 'main', mode, project: slug });
  return { repo, branch, task: dbApi.getTask(taskId)!, planId: plan.id };
}

type Calls = { push: string[]; created: PullRequestInput[]; order: string[] };
let calls: Calls;
let login: GhLoginOutcome;
let createAnswer: CreatePullRequestOutcome;

beforeEach(() => {
  calls = { push: [], created: [], order: [] };
  login = { ok: true, login: 'ai-bot' };
  createAnswer = { ok: true, pr: { number: 5, url: 'https://github.com/acme/app/pull/5' }, existing: false };
});

function deps(repo: string): PrOpenDeps {
  const forge: Forge = {
    async login() { return login; },
    async createPullRequest(input) { calls.order.push('create'); calls.created.push(input); return createAnswer; },
  };
  const transport: GitTransport = {
    async remoteBranchSha() { return { ok: true, sha: null }; },
    async fetchBranch() { return { ok: true }; },
    async pushBranch(url, branch) { calls.order.push('push'); calls.push.push(`${url} ${branch}`); return { ok: true }; },
  };
  return { forge: () => forge, transport: () => transport, publicTree: async () => ({ ran: false }), agentCwd: () => repo };
}

test('the first package opens the plan\'s draft: start commit, push, draft, row open', async () => {
  const f = fixture();
  const before = git(f.repo, 'rev-parse', f.branch);
  const out = await ensurePlanDraftPullRequest(f.task, deps(f.repo));
  assert.deepEqual(out, { ok: true, skipped: false, prUrl: 'https://github.com/acme/app/pull/5', opened: true });
  // An empty commit on the branch, written without a checkout: same tree, one ahead.
  const head = git(f.repo, 'rev-parse', f.branch);
  assert.notEqual(head, before);
  assert.equal(git(f.repo, 'rev-parse', `${head}^`), before);
  assert.equal(git(f.repo, 'rev-parse', `${head}^{tree}`), git(f.repo, 'rev-parse', `${before}^{tree}`));
  assert.equal(git(f.repo, 'log', '-1', '--format=%s', f.branch), 'chore: start Shopping list');
  assert.equal(git(f.repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main', 'the checkout never moved');
  assert.deepEqual(calls.order, ['push', 'create']);
  assert.equal(calls.created[0]?.draft, true);
  assert.equal(calls.created[0]?.head, f.branch);
  assert.equal(calls.created[0]?.base, 'main');
  assert.match(calls.created[0]?.body ?? '', /the list survives a reload of the page/);
  const row = dbApi.getIntegration(f.repo, f.branch);
  assert.equal(row?.state, 'open');
  assert.equal(row?.pr_number, 5);
  assert.equal(row?.head_sha, head);

  // The next package of the plan finds it open: nothing is written again.
  const again = await ensurePlanDraftPullRequest(f.task, deps(f.repo));
  assert.deepEqual(again, { ok: true, skipped: false, prUrl: 'https://github.com/acme/app/pull/5', opened: false });
  assert.equal(calls.created.length, 1);
  assert.equal(git(f.repo, 'rev-parse', f.branch), head);
});

test('a draft the forge already has is taken over; a replayed start writes no second commit', async () => {
  const f = fixture({ title: 'Replayed start' });
  createAnswer = { ok: false, code: 'gh_failed', reason: 'network down' };
  assert.equal(await blockIfDraftPullRequestFails(f.task, deps(f.repo)), true);
  const afterFirst = git(f.repo, 'rev-parse', f.branch);
  dbApi.updateTaskStatus(f.task.id, 'PENDING');
  createAnswer = { ok: true, pr: { number: 9, url: 'https://github.com/acme/app/pull/9' }, existing: true };
  assert.equal(await blockIfDraftPullRequestFails(f.task, deps(f.repo)), false);
  assert.equal(git(f.repo, 'rev-parse', f.branch), afterFirst, 'the start commit is written once');
  assert.equal(dbApi.getIntegration(f.repo, f.branch)?.pr_number, 9);
});

test('a failed draft blocks the task with its reason, and no worker starts', async () => {
  const f = fixture({ title: 'Failing draft' });
  createAnswer = { ok: false, code: 'gh_failed', reason: 'HTTP 403' };
  assert.equal(await blockIfDraftPullRequestFails(f.task, deps(f.repo)), true);
  const task = dbApi.getTask(f.task.id)!;
  assert.equal(task.status, 'BLOCKED');
  assert.match(task.blocked_reason ?? '', /draft pull request .* could not be opened: .*HTTP 403/);
  assert.match(task.blocked_reason_code ?? '', /draft_pr_failed/);
  assert.equal(dbApi.getIntegration(f.repo, f.branch)?.state, 'branch');
});

test('a failed check pushes nothing and blocks', async () => {
  const f = fixture({ title: 'Wrong account' });
  login = { ok: true, login: 'someone-else' };
  assert.equal(await blockIfDraftPullRequestFails(f.task, deps(f.repo)), true);
  assert.deepEqual(calls.push, []);
  assert.deepEqual(calls.created, []);
  assert.match(dbApi.getTask(f.task.id)!.blocked_reason ?? '', /account/);
});

test('a task outside a plan, or a job that does not land by pull request, is left alone', async () => {
  const f = fixture({ title: 'Local job', mode: 'local' });
  assert.deepEqual(await ensurePlanDraftPullRequest(f.task, deps(f.repo)), { ok: true, skipped: true });
  const loose = randomUUID();
  dbApi.createTask(loose, 'Loose task', 'acme.coder', { type: 'code', baseBranch: f.branch, integrationMode: 'pr', baseRef: 'origin/main' });
  assert.deepEqual(await ensurePlanDraftPullRequest(dbApi.getTask(loose)!, deps(f.repo)), { ok: true, skipped: true });
  assert.deepEqual(calls.order, []);
});
