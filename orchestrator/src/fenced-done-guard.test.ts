/**
 * B7 (05/12/2026): a fenced code task with an open landing goes DONE only
 * through the pump. A close without `merged_sha`, `PUT status DONE` and the
 * plugin facade are refused (409 `landing_pending`); a close with the sha still
 * submits; an unfenced task and the pump's own `closeTask` are untouched. Each
 * test names the wrong variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-fenced-done-guard-test-'));
const EMPTY_GLOBAL = join(process.env.TIMON_HOME, 'empty.gitconfig');
writeFileSync(EMPTY_GLOBAL, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { dbApi } = await import('./db.js');
const { config, setConfig } = await import('./config/load.js');
const { closeTask, fencedLandingCloseRefusal, registerRoutes } = await import('./plugins-bundled/kanban/routes.js');
const { landingHolds, landingOf, moveLanding, openLanding, submitResult } = await import('./task-landings.js');
const { setLandingPumpDepsForTest } = await import('./landing-pump.js');
const { PluginTaskError, tasksFor } = await import('./plugins/tasks-facade.js');
const { fencedDirective } = await import('./fenced-landing.js');

// The pump a submission starts is another test's subject: inert here.
setLandingPumpDepsForTest({ enabled: () => false });

const OWNER = 'u-owner';

function fence(on: boolean): void {
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: on } } } });
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A repository with main and a commit on a side branch (the worker's result, not in the base). */
function repoWithSideCommit(): { repo: string; outside: string } {
  const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID().slice(0, 8)}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'A');
  git(repo, 'checkout', '-q', '-b', 'side');
  writeFileSync(join(repo, 'b.txt'), 'b\n');
  git(repo, 'add', 'b.txt');
  git(repo, 'commit', '-q', '-m', 'B');
  const outside = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  return { repo, outside };
}

/** A dispatched code task (`code-only`: the review-start guard has nothing to say). */
function dispatched(options: { fenced: boolean }) {
  const { repo, outside } = repoWithSideCommit();
  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'p.coder', 'brief');
  dbApi.createTask(taskId, 'fenced code', 'p.coder', { type: 'code', ownerUserId: OWNER });
  dbApi.assignTaskMission(taskId, missionId);
  dbApi.setTaskWorktree(taskId, repo, 'side', 'main');
  if (options.fenced) {
    openLanding({ task_id: taskId, mission_id: missionId, slot: 'w1', base_branch: 'main', base_sha: git(repo, 'rev-parse', 'main') });
  }
  return { missionId, taskId, outside };
}

async function withApi<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true } as unknown as typeof req.auth;
    next();
  });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

function call(base: string, method: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

const facade = () => tasksFor({
  pluginId: 'acme-sync',
  viewer: { id: OWNER, isSuperadmin: true, permissions: [] } as unknown as Parameters<typeof tasksFor>[0]['viewer'],
  ownerUserId: OWNER,
  job: false,
  unattended: false,
  superadmin: true,
  projects: [],
});

test('close without merged_sha on a fenced code task: 409 landing_pending, still IN_PROGRESS (Wrong: DONE, bundle never landed)', async () => {
  fence(true);
  const { missionId, taskId } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'done', summary: 'Done' }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 409, await r.clone().text());
    const body = await r.json() as { code?: string; error?: string };
    assert.equal(body.code, 'landing_pending');
    assert.match(body.error ?? '', /merged_sha/);
    assert.match(body.error ?? '', /kanban_mark_as_done/);
    assert.match(body.error ?? '', /out\\result\.bundle/);
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
  assert.equal(landingOf(taskId)?.state, 'result_submitted');
  assert.equal(landingOf(taskId)?.result_sha, null);
});

test('a sha written into the comment is no way around it (Wrong: effectiveMergeSha passes the guard)', async () => {
  fence(true);
  const { missionId, taskId, outside } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: `merged ${outside}` }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 409, await r.clone().text());
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
});

test('PUT status DONE without a sha: 409 landing_pending (Wrong: kanban_update closes past the landing)', async () => {
  fence(true);
  const { taskId } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE', done_comment: 'done' });
    assert.equal(r.status, 409, await r.clone().text());
    assert.equal((await r.json() as { code?: string }).code, 'landing_pending');
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
});

test('a failed landing is still refused, and names its reason (Wrong: landing_failed counts as landed)', async () => {
  fence(true);
  const { taskId, outside } = dispatched({ fenced: true });
  moveLanding(taskId, 'result_submitted', 'landing_failed', { reason: 'sha_mismatch', result_sha: outside });
  const refusal = fencedLandingCloseRefusal(dbApi.getTask(taskId)!);
  assert.match(refusal ?? '', /sha_mismatch/);
  await withApi(async (base) => {
    const r = await call(base, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE', done_comment: 'done' });
    assert.equal(r.status, 409);
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
});

test('the plugin facade cannot close it either (Wrong: ctx.kanban.done as the third way round)', () => {
  fence(true);
  const { taskId } = dispatched({ fenced: true });
  const tasks = facade();
  assert.throws(() => tasks.done(taskId, { comment: 'closed from an external system' }), (err: unknown) =>
    err instanceof PluginTaskError && err.code === 'conflict' && err.reason === 'landing_pending');
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
});

test('close WITH merged_sha still submits: 202, task stays IN_PROGRESS (Wrong: the guard refuses the hand-in)', async () => {
  fence(true);
  const { missionId, taskId, outside } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'bundled', summary: 'Done', merged_sha: outside }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 202, await r.clone().text());
    // After the hand-in a plain close says there is nothing left to do.
    const again = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'again' }, { 'X-TIMON-Mission': missionId });
    assert.equal(again.status, 409);
    assert.match((await again.json() as { error?: string }).error ?? '', /already handed in/);
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
  assert.equal(landingOf(taskId)?.result_sha, outside);
});

test('a task without a landing row closes as today (Wrong: every code task held)', async () => {
  fence(true);
  const http = dispatched({ fenced: false });
  const put = dispatched({ fenced: false });
  const plugin = dispatched({ fenced: false });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'done' }, { 'X-TIMON-Mission': http.missionId });
    assert.equal(r.status, 200, await r.clone().text());
    const p = await call(base, 'PUT', `/api/tasks/${put.taskId}`, { status: 'DONE', done_comment: 'done' });
    assert.equal(p.status, 200, await p.clone().text());
  });
  facade().done(plugin.taskId, { comment: 'closed' });
  for (const id of [http.taskId, put.taskId, plugin.taskId]) assert.equal(dbApi.getTask(id)?.status, 'DONE');
});

test('fence off: a leftover landing row holds nothing (Wrong: a task nobody can close once the fence is off)', async () => {
  fence(false);
  const { missionId, taskId } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'done' }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 200, await r.clone().text());
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'DONE');
});

test('the pump still closes through closeTask (Wrong: the guard sits in closeTask and blocks the landing)', () => {
  fence(true);
  const { taskId, outside } = dispatched({ fenced: true });
  // What `closeOnBranch` / `closeLanded` do once the result is on the branch.
  const task = dbApi.getTask(taskId)!;
  closeTask(taskId, task, 'DONE', { doneComment: `Result ${outside} on branch side, up for review` });
  assert.equal(dbApi.getTask(taskId)?.status, 'DONE');
});

test('the directive names kanban_mark_as_done with merged_sha, not the missing CLI (Wrong: `timon task done`, exit 127)', () => {
  const branch = 'timon/task/abc';
  const start = 'a'.repeat(40);
  const d = fencedDirective(branch, start);
  assert.equal(d.includes('timon task done'), false);
  assert.match(d, /`kanban_mark_as_done`/);
  for (const field of ['`comment`', '`summary`', '`merged_sha`']) assert.ok(d.includes(field), field);
  assert.match(d, /git rev-parse HEAD/);
  assert.match(d, /without `merged_sha` is refused/);
  assert.match(d, /git bundle create \.\.\\out\\result\.bundle HEAD/);
  // A later turn works in the `repo` already in its own folder; the first one clones it there.
  assert.match(d, /this mission's own folder/);
  assert.match(d, /already here, it is this mission's from an earlier turn: work in it/);
  assert.match(d, /git clone --branch timon\/task\/abc in\\base\.bundle repo/);
  // Fable 09/12 #4b: heredoc and script writes each became a permission request.
  assert.match(d, /Write and edit files only with the Write\/Edit tools, never via `sed -i`, `cat >`, `echo >`, shell heredocs, python or node scripts/);
  // A6 (App-Test 8): the brief once told the worker to delete the slot's shared `repo`.
  assert.equal(/\bdelete\b|rm -rf|Remove-Item|rmdir/i.test(d), false, 'no instruction to delete a folder');
  assert.match(d, /Remove no folder/);
  // No `git -C`: the task envelope does not read it as local and would ask the person.
  assert.equal(d.includes('git -C'), false);
});

test('kanban_mark_as_done returns the submission answer, not undefined (Wrong: "returned a malformed result")', async () => {
  const { loadMcpCatalog } = await import('./remote-mcp/catalog.js');
  const { runTool } = await loadMcpCatalog();
  const sent: Array<{ method: string; path: string; body: unknown }> = [];
  const answer = { landing: 'result_submitted', sha: 'b'.repeat(40) };
  const callApi = async (method: string, path: string, body: unknown) => { sent.push({ method, path, body }); return answer; };
  const ctx = { call: callApi, env: {}, hostFiles: true };
  const done = await runTool('kanban_mark_as_done', { comment: 'c', summary: 's', merged_sha: answer.sha }, ctx);
  assert.deepEqual(done, answer);
  assert.equal(typeof JSON.stringify(done), 'string');
  assert.deepEqual(sent[0], { method: 'POST', path: '/api/tasks/close', body: { outcome: 'done', comment: 'c', merged_sha: answer.sha, summary: 's' } });
  // Compact by default: submission keeps landing/sha; pass full: true for the raw body.
  const updated = await runTool('kanban_update', { id: 't1', status: 'DONE', merged_commit_sha: answer.sha }, ctx);
  assert.deepEqual(updated, { id: 't1', landing: answer.landing, sha: answer.sha });
  assert.deepEqual(
    await runTool('kanban_update', { id: 't1', status: 'DONE', merged_commit_sha: answer.sha, full: true }, ctx),
    answer,
  );
  // A closing answer still hands back the task itself.
  const task = { id: 't1', status: 'DONE' };
  const closed = await runTool('kanban_mark_as_done', { comment: 'c' }, { ...ctx, call: async () => ({ task }) });
  assert.deepEqual(closed, task);
  const compactEdit = await runTool('kanban_update', { id: 't1', title: 'x' }, { ...ctx, call: async () => ({ task }) });
  assert.deepEqual(compactEdit, { id: 't1', status: 'DONE' });
});

test('the reuse check of step 1 runs without a permission card (Wrong: every follow-up round asks the person)', async () => {
  const { localCommand } = await import('./general/task-envelope.js');
  for (const command of ['cd repo', 'git branch --show-current', 'git rev-parse HEAD']) assert.equal(localCommand(command), true, command);
});

/** A fenced task blocked with a submitted result that never landed (App-Test 8, 676754a4). */
function blockedWithHeldResult() {
  const d = dispatched({ fenced: true });
  submitResult(d.taskId, d.outside, d.missionId);
  moveLanding(d.taskId, 'result_submitted', 'landing_failed', { reason: 'the task branch is checked out' });
  dbApi.updateTaskStatus(d.taskId, 'BLOCKED', { blockedReason: 'failed to land 3 times in a row' });
  return d;
}

test('an agent moving a task with a held result back to Pending: 409, the result kept (Wrong: App-Test 8, the re-dispatch erased it)', async () => {
  fence(true);
  const { taskId, outside } = blockedWithHeldResult();
  const generalMission = randomUUID();
  dbApi.createMission(generalMission, 'general', 'orchestrate');
  await withApi(async (base) => {
    const r = await call(base, 'PUT', `/api/tasks/${taskId}`, { status: 'PENDING' }, { 'X-TIMON-Mission': generalMission });
    assert.equal(r.status, 409, await r.clone().text());
    const body = await r.json() as { code?: string; error?: string };
    assert.equal(body.code, 'landing_pending');
    assert.match(body.error ?? '', /has not landed yet/);
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
  assert.equal(landingOf(taskId)?.result_sha, outside);
});

test('a person or an operator moving it back to Pending goes ahead and drops the result with a reason (Wrong: nobody can start the task again)', async () => {
  fence(true);
  const { taskId } = blockedWithHeldResult();
  await withApi(async (base) => {
    const r = await call(base, 'PUT', `/api/tasks/${taskId}`, { status: 'PENDING' });
    assert.equal(r.status, 200, await r.clone().text());
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'PENDING');
  assert.equal(landingHolds(taskId), false);
  assert.match(landingOf(taskId)?.reason ?? '', /moved back to Pending/);
});
