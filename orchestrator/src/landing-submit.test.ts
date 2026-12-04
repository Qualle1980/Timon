/**
 * P16d-5 Teil B: `timon task done --merged-sha` of a fenced task is a
 * submission (202), every other task keeps today's checks. Each test names the
 * wrong variant it catches.
 *
 * `node --test --import tsx src/landing-submit.test.ts`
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

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-landing-submit-test-'));
const EMPTY_GLOBAL = join(process.env.TIMON_HOME, 'empty.gitconfig');
writeFileSync(EMPTY_GLOBAL, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { dbApi } = await import('./db.js');
const { config, setConfig } = await import('./config/load.js');
const { registerRoutes } = await import('./plugins-bundled/kanban/routes.js');
const { landingOf, openLanding } = await import('./task-landings.js');
const { setLandingPumpDepsForTest } = await import('./landing-pump.js');

// The pump a submission starts is another test's subject: inert here.
setLandingPumpDepsForTest({ enabled: () => false });

/** The one owner of every task here: a mission token sees its launcher's tasks only. */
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

/** A repository with main and a commit on a side branch: in the clone, not in the base. */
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

/** A dispatched code task: its mission runs, its worktree is the repository above. */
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

/**
 * `X-Test-Mission-Token: <id>` stands for that mission's API token (no
 * `kanban:write` unless `X-Test-Grants` names it); `X-Test-Person` for a person's session.
 */
async function withApi<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const mission = req.header('X-Test-Mission-Token');
    const grants = (req.header('X-Test-Grants') ?? '').split(',').filter(Boolean);
    const person = req.header('X-Test-Person');
    req.auth = person
      ? { kind: 'session', user: { id: OWNER }, actorId: OWNER, isSuperadmin: true } as unknown as typeof req.auth
      : mission
      ? { kind: 'api-token', user: null, actorId: OWNER, isSuperadmin: false, missionId: mission, permissions: grants } as unknown as typeof req.auth
      : { kind: 'daemon-token', user: null, isSuperadmin: true };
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

test('a fenced task submits: 202, still IN_PROGRESS, no merged sha (Wrong: DONE before anything landed)', async () => {
  fence(true);
  const { missionId, taskId, outside } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'result bundled', merged_sha: outside }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 202, await r.clone().text());
    assert.deepEqual(await r.json(), { landing: 'result_submitted', sha: outside });
  });
  const task = dbApi.getTask(taskId);
  assert.equal(task?.status, 'IN_PROGRESS');
  assert.equal(task?.merged_commit_sha ?? null, null);
  assert.equal(landingOf(taskId)?.result_sha, outside);
  assert.equal(landingOf(taskId)?.state, 'result_submitted');
});

test('the PUT submits the same way (Wrong: one of the two closing paths still writes the sha)', async () => {
  fence(true);
  const { taskId, outside } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'PUT', `/api/tasks/${taskId}`, { status: 'DONE', merged_commit_sha: outside, done_comment: 'done' });
    assert.equal(r.status, 202, await r.clone().text());
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
  assert.equal(dbApi.getTask(taskId)?.merged_commit_sha ?? null, null);
  assert.equal(landingOf(taskId)?.result_sha, outside);
});

test('a short sha is no submission (Wrong: a landing of an ambiguous abbreviation)', async () => {
  fence(true);
  const { missionId, taskId, outside } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'x', merged_sha: outside.slice(0, 12) }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 400);
  });
  assert.equal(landingOf(taskId)?.result_sha, null);
});

test('an unfenced task keeps 409 sha_not_in_base (Wrong: the existing check softened)', async () => {
  fence(true);
  const { missionId, taskId, outside } = dispatched({ fenced: false });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'merged', merged_sha: outside }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 409);
    assert.equal((await r.json() as { code?: string }).code, 'sha_not_in_base');
  });
  assert.equal(dbApi.getTask(taskId)?.status, 'IN_PROGRESS');
  assert.equal(landingOf(taskId), null);
});

test('fence off: even a task with a landing row answers as today (Wrong: the switch does not gate the routes)', async () => {
  fence(false);
  const { missionId, taskId, outside } = dispatched({ fenced: true });
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'merged', merged_sha: outside }, { 'X-TIMON-Mission': missionId });
    assert.equal(r.status, 409);
    const put = await call(base, 'PUT', `/api/tasks/${taskId}`, { merged_commit_sha: outside });
    assert.equal(put.status, 409);
  });
  assert.equal(landingOf(taskId)?.result_sha, null);
});

test("another mission's token cannot submit for this task (Wrong: submission as a way around the token's scope)", async () => {
  fence(true);
  const target = dispatched({ fenced: true });
  const other = dispatched({ fenced: true });
  await withApi(async (base) => {
    const headers = { 'X-Test-Mission-Token': other.missionId };
    const byId = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', id: target.taskId, comment: 'x', merged_sha: target.outside }, headers);
    assert.equal(byId.status, 403);
    const byClaim = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'x', merged_sha: target.outside }, { ...headers, 'X-TIMON-Mission': target.missionId });
    assert.equal(byClaim.status, 403);
    const put = await call(base, 'PUT', `/api/tasks/${target.taskId}`, { status: 'DONE', merged_commit_sha: target.outside, done_comment: 'x' }, headers);
    assert.equal(put.status, 403);
    // Its own task, by its own token: accepted.
    const own = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'x', merged_sha: other.outside }, headers);
    assert.equal(own.status, 202, await own.clone().text());
  });
  assert.equal(landingOf(target.taskId)?.result_sha, null);
  assert.equal(dbApi.getTask(target.taskId)?.status, 'IN_PROGRESS');
});

/** The task's first mission, stopped when the task was requeued: the task's row now belongs to `current`. */
function requeuedTo(f: ReturnType<typeof dispatched>): { old: string; current: string } {
  const current = randomUUID();
  dbApi.createMission(current, 'p.coder', 'brief');
  dbApi.assignTaskMission(f.taskId, current);
  const row = landingOf(f.taskId)!;
  openLanding({ task_id: f.taskId, mission_id: current, slot: 'w2', base_branch: row.base_branch, base_sha: row.base_sha });
  return { old: f.missionId, current };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("an older mission of the same task cannot submit (Wrong: its sha checked against the current mission's slot)", async () => {
  fence(true);
  const f = dispatched({ fenced: true });
  const { old, current } = requeuedTo(f);
  const before = landingOf(f.taskId);
  await withApi(async (base) => {
    // By its own token, with the right to close any task: the token is the mission, whatever it names.
    const token = { 'X-Test-Mission-Token': old, 'X-Test-Grants': 'kanban:write' };
    const byToken = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', id: f.taskId, comment: 'x', merged_sha: f.outside }, token);
    assert.equal(byToken.status, 409, await byToken.clone().text());
    const body = await byToken.json() as { code?: string; error?: string };
    assert.equal(body.code, 'submission_not_current_mission');
    assert.match(body.error ?? '', new RegExp(`${old.slice(0, 8)}.*${current.slice(0, 8)}`));
    // A token claiming the current mission in the header is still its own mission.
    const spoof = await call(base, 'PUT', `/api/tasks/${f.taskId}`, { status: 'DONE', merged_commit_sha: f.outside, done_comment: 'x' }, { ...token, 'X-TIMON-Mission': current });
    assert.equal(spoof.status, 409);
    // The CLI from inside the old mission (daemon token + header), on both closing paths.
    const cliClose = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', id: f.taskId, comment: 'x', merged_sha: f.outside }, { 'X-TIMON-Mission': old });
    assert.equal(cliClose.status, 409);
    const cliPut = await call(base, 'PUT', `/api/tasks/${f.taskId}`, { status: 'DONE', merged_commit_sha: f.outside, done_comment: 'x' }, { 'X-TIMON-Mission': old });
    assert.equal(cliPut.status, 409);
  });
  assert.deepEqual(landingOf(f.taskId), before);
  assert.equal(dbApi.getTask(f.taskId)?.status, 'IN_PROGRESS');
  // A submission stops the task's mission after a delay: a refused one stops nobody.
  await sleep(1_300);
  assert.equal(dbApi.getMission(current)?.status, 'running');
  assert.equal(dbApi.getMission(old)?.status, 'running');
});

test("the row's own mission still submits after a requeue (Wrong: the check refuses the current mission)", async () => {
  fence(true);
  const f = dispatched({ fenced: true });
  const { current } = requeuedTo(f);
  await withApi(async (base) => {
    const r = await call(base, 'POST', '/api/tasks/close', { outcome: 'done', comment: 'x', merged_sha: f.outside }, { 'X-Test-Mission-Token': current });
    assert.equal(r.status, 202, await r.clone().text());
  });
  assert.equal(landingOf(f.taskId)?.result_sha, f.outside);
  assert.equal(landingOf(f.taskId)?.mission_id, current);
});

test("a person's submission is taken as before, from no mission (Wrong: the check needs a mission)", async () => {
  fence(true);
  const f = dispatched({ fenced: true });
  requeuedTo(f);
  await withApi(async (base) => {
    // A header on a person's request says nothing about who calls.
    const r = await call(base, 'PUT', `/api/tasks/${f.taskId}`, { status: 'DONE', merged_commit_sha: f.outside, done_comment: 'x' }, { 'X-Test-Person': '1', 'X-TIMON-Mission': f.missionId });
    assert.equal(r.status, 202, await r.clone().text());
  });
  assert.equal(landingOf(f.taskId)?.result_sha, f.outside);
});
