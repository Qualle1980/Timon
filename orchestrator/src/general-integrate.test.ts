/**
 * The General integrates a reviewed task branch (04/12/2026), with real git in
 * mkdtemp. Each test names the wrong variant it catches.
 *
 * `npm test -- src/general-integrate.test.ts`
 */
import './test-home.js';
import '../tests/helpers/all-backends.js';
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-general-integrate-test-'));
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
const { GENERAL_LANDING, awaitsGeneral, generalIntegrates, integrateTaskBranch } = await import('./general-integrate.js');
const { registerRoutes } = await import('./plugins-bundled/kanban/routes.js');
const { runVerificationChain } = await import('./verification-loop.js');
const { startDispatcher } = await import('./dispatcher.js');
const { WORKTREES_ROOT } = await import('./worktree.js');

const GENERAL = 'Jarvis';
// A pass names a check that ran (`review-verdict.ts` reviewRanChecks): without one the General is not handed the merge.
const PASS_COMMENT = 'verdict: pass\nchecks: npm test -> pass\n\n```json\n{"findings": [], "suggested_fixes": ""}\n```';

function fence(on: boolean): void {
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: on } } } });
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(repo: string, file: string, content: string): string {
  writeFileSync(join(repo, file), content);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', file);
  return git(repo, 'rev-parse', 'HEAD');
}

upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);
fence(true);

let n = 0;
/**
 * A code task whose fenced result sits on `timon/task/<id>` (B on top of main's A),
 * its passed review bound to B, and the General's merge task behind it.
 * `onMain`: the person has main checked out (fast-forward there), else update-ref.
 */
function chain(options: { onMain: boolean; conflict?: boolean }) {
  const repo = join(ROOT, `repo-${++n}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  // Contents carry the repo's number: two chains built in the same second must
  // not produce the same commits, or the merge guard sees one sha for two tasks.
  const a = commit(repo, 'a.txt', `a ${n}\n`);
  const codeId = randomUUID();
  const branch = `timon/task/${codeId}`;
  git(repo, 'checkout', '-q', '-b', branch);
  const b = commit(repo, options.conflict ? 'a.txt' : 'b.txt', options.conflict ? `branch side ${n}\n` : `b ${n}\n`);
  git(repo, 'checkout', '-q', 'main');
  // Main moved on the same lines meanwhile: the merge cannot be clean.
  if (options.conflict) commit(repo, 'a.txt', 'main side\n');
  // Not checked out: the compare-and-swap path; checked out: the fast-forward in that copy.
  if (!options.onMain) git(repo, 'checkout', '-q', '--detach');

  dbApi.createTask(codeId, 'fenced work', 'p.coder', { type: 'code', baseBranch: 'main' });
  dbApi.setTaskWorktree(codeId, repo, branch, 'main');
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'done' });
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review iter:1 — fenced work', 'p.coder', { type: 'review', deps: [codeId], baseBranch: 'main' });
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  dbApi.setTaskReviewedCommit(reviewId, b);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: PASS_COMMENT });
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge — fenced work', GENERAL, { type: 'merge', deps: [reviewId], baseBranch: 'main', landing: GENERAL_LANDING });
  return { repo, a, b, branch, codeId, reviewId, mergeId };
}

test('integrate: main gets a --no-ff merge of the reviewed branch, the merge task is DONE with its sha (Wrong: nothing moves, or a worker had to do it)', async () => {
  const c = chain({ onMain: false });
  const r = await integrateTaskBranch(c.mergeId);
  assert.ok(r.ok, JSON.stringify(r));
  const main = git(c.repo, 'rev-parse', 'main');
  assert.equal(main, r.sha);
  assert.equal(git(c.repo, 'rev-parse', `${main}^1`), c.a);
  assert.equal(git(c.repo, 'rev-parse', `${main}^2`), c.b);
  const merge = dbApi.getTask(c.mergeId);
  assert.equal(merge?.status, 'DONE');
  assert.equal(merge?.merged_commit_sha, main);
  assert.equal(existsSync(join(WORKTREES_ROOT, `integrate-${c.mergeId}`)), false);
  // A second call changes nothing.
  const again = await integrateTaskBranch(c.mergeId);
  assert.equal(again.ok, false);
  assert.equal(git(c.repo, 'rev-parse', 'main'), main);
});

test('integrate with main checked out: fast-forward in that checkout, files follow (Wrong: the ref moves under the person\'s files)', async () => {
  const c = chain({ onMain: true });
  const r = await integrateTaskBranch(c.mergeId);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(git(c.repo, 'rev-parse', 'HEAD'), r.sha);
  assert.ok(existsSync(join(c.repo, 'b.txt')));
  assert.equal(git(c.repo, 'status', '--porcelain'), '');
});

test('conflict: aborted, main unchanged, merge task BLOCKED naming the file, no worktree left (Wrong: a half merge, or a silent failure)', async () => {
  const c = chain({ onMain: false, conflict: true });
  const before = git(c.repo, 'rev-parse', 'main');
  const r = await integrateTaskBranch(c.mergeId);
  assert.equal(r.ok, false);
  assert.equal(r.ok ? '' : r.body.code, 'integrate_conflict');
  assert.equal(git(c.repo, 'rev-parse', 'main'), before);
  const merge = dbApi.getTask(c.mergeId);
  assert.equal(merge?.status, 'BLOCKED');
  assert.match(merge?.blocked_reason ?? '', /a\.txt/);
  assert.equal(existsSync(join(WORKTREES_ROOT, `integrate-${c.mergeId}`)), false);
});

test('main checked out and dirty: refused, nothing moves, the person\'s work stays (Wrong: landing over unsaved work)', async () => {
  const c = chain({ onMain: true });
  writeFileSync(join(c.repo, 'a.txt'), 'unsaved\n');
  const r = await integrateTaskBranch(c.mergeId);
  assert.equal(r.ok, false);
  assert.equal(r.ok ? '' : r.body.code, 'integrate_checkout_dirty');
  assert.equal(git(c.repo, 'rev-parse', 'main'), c.a);
  assert.equal(git(c.repo, 'status', '--porcelain', '--untracked-files=no'), 'M a.txt');
  assert.equal(dbApi.getTask(c.mergeId)?.status, 'PENDING');
});

test('a branch moved after its review: refused, nothing moves (Wrong: unreviewed commits reach main)', async () => {
  const c = chain({ onMain: false });
  git(c.repo, 'checkout', '-q', c.branch);
  commit(c.repo, 'c.txt', 'unreviewed\n');
  git(c.repo, 'checkout', '-q', '--detach');
  const r = await integrateTaskBranch(c.mergeId);
  assert.equal(r.ok, false);
  assert.equal(r.ok ? '' : r.body.code, 'integrate_not_approved');
  assert.equal(git(c.repo, 'rev-parse', 'main'), c.a);
});

/**
 * Since 09/12/2026 a clean review of a local project integrates at once (`routineRefusal`). The card
 * still comes when the review named no check that ran: these tests exercise the card on that case.
 */
const NO_CHECK_COMMENT = 'verdict: pass\n\n```json\n{"findings": [], "suggested_fixes": ""}\n```';
function cardCase<T extends { reviewId: string }>(c: T): T {
  dbApi.updateTaskStatus(c.reviewId, 'DONE', { doneComment: NO_CHECK_COMMENT });
  return c;
}

test('the General integrates a cleanly reviewed package of a local project at once, no card (Wrong: Livetest 9, the person clicked through every package)', async () => {
  const { listPending } = await import('./permissions.js');
  const { INTEGRATE_TOOL } = await import('./general-integrate-approval.js');
  const c = chain({ onMain: false });
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  await withApi(async (base) => {
    const res = await post(base, `/api/tasks/${c.mergeId}/integrate`, { 'X-Test-Mission': general });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(listPending(general).filter((p) => p.tool_name === INTEGRATE_TOOL).length, 0);
    assert.equal(dbApi.getTask(c.mergeId)!.status, 'DONE');
  });
});

test('a passed review makes the merge the General\'s, never dispatched to a mission (Wrong: a worker merger moves main)', async () => {
  assert.equal(generalIntegrates(), true);
  const c = chain({ onMain: false });
  // A second review of the chain passes: its merge is created by the chain, as live.
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review iter:1 — again', 'p.coder', { type: 'review', deps: [c.codeId], baseBranch: 'main' });
  dbApi.setTaskVerificationMeta(reviewId, 1, c.codeId);
  dbApi.setTaskReviewedCommit(reviewId, c.b);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: PASS_COMMENT });
  await runVerificationChain(dbApi.getTask(reviewId)!);
  const merge = dbApi.listTasks('PENDING').find((t) => t.type === 'merge' && t.deps.includes(reviewId));
  assert.ok(merge, 'a merge task follows the passed review');
  assert.equal(merge.agent_name, GENERAL);
  assert.equal(merge.landing, GENERAL_LANDING);
  assert.equal(awaitsGeneral(merge), true);

  const stop = startDispatcher(20);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    stop();
  }
  assert.equal(dbApi.listMissionsByTask(merge.id).length, 0);
  assert.equal(dbApi.getTask(merge.id)?.status, 'PENDING');
});

/** `X-Test-Mission` stands for that mission's token; `X-Test-Anonymous` for no auth at all. */
async function withApi<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.header('X-Test-Anonymous')) { next(); return; }
    const mission = req.header('X-Test-Mission');
    req.auth = mission
      ? { kind: 'api-token', user: null, actorId: 'u-owner', isSuperadmin: true, missionId: mission, permissions: ['kanban:write'] } as unknown as typeof req.auth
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

const post = (base: string, path: string, headers: Record<string, string>) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });

test('a merge task created by hand waits for the General, whatever landing it names; without the fence it keeps it (Wrong: app test 8, a hand merge starts at once without the person\'s yes)', async () => {
  const create = (base: string, landing?: string) => fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'merge by hand', agent_name: GENERAL, type: 'merge', ...(landing ? { landing } : {}) }),
  });
  await withApi(async (base) => {
    for (const landing of [undefined, 'local', 'pr']) {
      const r = await create(base, landing);
      assert.equal(r.status, 201, await r.clone().text());
      const { task } = await r.json() as { task: { id: string } };
      const row = dbApi.getTask(task.id)!;
      assert.equal(row.landing, GENERAL_LANDING, `landing ${landing ?? '(none)'}`);
      assert.equal(awaitsGeneral(row), true);
    }
    fence(false);
    try {
      const r = await create(base, 'local');
      const { task } = await r.json() as { task: { id: string } };
      assert.equal(dbApi.getTask(task.id)?.landing, 'local');
    } finally {
      fence(true);
    }
  });
  const stop = startDispatcher(20);
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
  } finally {
    stop();
  }
  for (const t of dbApi.listTasks().filter((x) => x.title === 'merge by hand' && x.landing === GENERAL_LANDING)) {
    assert.equal(dbApi.listMissionsByTask(t.id).length, 0);
  }
});

test('route: anonymous 401, a worker\'s mission 403, the person\'s own call integrates (Wrong: any caller moves main)', async () => {
  const c = chain({ onMain: false });
  const worker = randomUUID();
  dbApi.createMission(worker, 'p.coder', 'a worker');
  await withApi(async (base) => {
    const anon = await post(base, `/api/tasks/${c.mergeId}/integrate`, { 'X-Test-Anonymous': '1' });
    assert.equal(anon.status, 401);
    const byWorker = await post(base, `/api/tasks/${c.mergeId}/integrate`, { 'X-Test-Mission': worker });
    assert.equal(byWorker.status, 403, await byWorker.clone().text());
    assert.equal(git(c.repo, 'rev-parse', 'main'), c.a);
    const byPerson = await post(base, `/api/tasks/${c.mergeId}/integrate`, {});
    assert.equal(byPerson.status, 200, await byPerson.clone().text());
    const body = await byPerson.json() as { sha: string; base: string; branch: string };
    assert.equal(body.base, 'main');
    assert.equal(body.branch, c.branch);
    assert.equal(git(c.repo, 'rev-parse', 'main'), body.sha);
  });
});

test('the General\'s call waits for the person: a card, no merge, one card for two calls; the yes merges and wakes the General (Wrong: the General moves main on its own, cycle test 3b)', async () => {
  const { listPending, resolvePermission } = await import('./permissions.js');
  const { INTEGRATE_TOOL, INTEGRATE_WAKE_WORD } = await import('./general-integrate-approval.js');
  const c = cardCase(chain({ onMain: false }));
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  await withApi(async (base) => {
    const first = await fetch(`${base}/api/tasks/${c.mergeId}/integrate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Test-Mission': general },
      body: JSON.stringify({ summary: 'Coupon codes land in main. I ran npm test: 42 passed. I recommend yes.' }),
    });
    assert.equal(first.status, 202, await first.clone().text());
    assert.equal((await first.json() as { status: string }).status, 'waiting_for_person');
    assert.equal(git(c.repo, 'rev-parse', 'main'), c.a, 'nothing moves before the person answers');
    const again = await post(base, `/api/tasks/${c.mergeId}/integrate`, { 'X-Test-Mission': general });
    assert.equal((await again.json() as { reused: boolean }).reused, true);
    const cards = listPending(general).filter((p) => p.tool_name === INTEGRATE_TOOL);
    assert.equal(cards.length, 1, 'one card for two calls');
    assert.equal((cards[0].input as { sha?: unknown }).sha, c.b, 'the card names the reviewed commit');
    assert.match(String((cards[0].input as { summary?: unknown }).summary), /I ran npm test: 42 passed/, 'the card carries the General\'s summary');
    assert.ok(resolvePermission(cards[0].id, { behavior: 'allow' }, 'user'));
    for (let i = 0; i < 100 && dbApi.getTask(c.mergeId)?.status !== 'DONE'; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(dbApi.getTask(c.mergeId)?.status, 'DONE');
    assert.notEqual(git(c.repo, 'rev-parse', 'main'), c.a, 'the yes merged it');
    let woken = false;
    for (let i = 0; i < 40 && !woken; i++) {
      woken = dbApi.listMessagesForMission(general).some((m) => String(m.payload).includes(INTEGRATE_WAKE_WORD));
      if (!woken) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(woken, 'the General hears the outcome');
  });
});

test('the person\'s no leaves main alone and tells the General (Wrong: a declined merge still lands, or the General keeps waiting)', async () => {
  const { listPending, resolvePermission } = await import('./permissions.js');
  const { INTEGRATE_TOOL, INTEGRATE_WAKE_WORD } = await import('./general-integrate-approval.js');
  const c = cardCase(chain({ onMain: false }));
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  await withApi(async (base) => {
    await post(base, `/api/tasks/${c.mergeId}/integrate`, { 'X-Test-Mission': general });
    const card = listPending(general).find((p) => p.tool_name === INTEGRATE_TOOL)!;
    assert.ok(resolvePermission(card.id, { behavior: 'deny', message: 'first the test on the phone' }, 'user'));
    let message = '';
    for (let i = 0; i < 40 && !message; i++) {
      message = dbApi.listMessagesForMission(general).map((m) => String(m.payload)).find((p) => p.includes(INTEGRATE_WAKE_WORD)) ?? '';
      if (!message) await new Promise((r) => setTimeout(r, 50));
    }
    assert.match(message, /declined/);
    assert.match(message, /first the test on the phone/);
    assert.equal(git(c.repo, 'rev-parse', 'main'), c.a);
  });
});

/** The General's merge message once it arrives, or '' after two seconds. */
async function mergeAnswer(general: string, word: string): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const found = dbApi.listMessagesForMission(general).map((m) => String(m.payload)).find((p) => p.includes(word));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 50));
  }
  return '';
}

test('the review ran again on another commit while the card was open: the yes merges nothing and tells the General (Wrong: the person\'s yes lands a commit they never saw)', async () => {
  const { listPending, resolvePermission } = await import('./permissions.js');
  const { INTEGRATE_TOOL, INTEGRATE_WAKE_WORD } = await import('./general-integrate-approval.js');
  const c = cardCase(chain({ onMain: false }));
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  await withApi(async (base) => {
    await post(base, `/api/tasks/${c.mergeId}/integrate`, { 'X-Test-Mission': general });
    const card = listPending(general).find((p) => p.tool_name === INTEGRATE_TOOL)!;
    assert.equal((card.input as { sha?: unknown }).sha, c.b);
    // A new commit on the branch, and the review run again on it: on its own the branch is
    // approved again, so only the binding to the card's commit stops the merge.
    git(c.repo, 'checkout', '-q', c.branch);
    const later = commit(c.repo, 'c.txt', `later ${n}\n`);
    git(c.repo, 'checkout', '-q', '--detach');
    dbApi.setTaskReviewedCommit(c.reviewId, later);
    assert.ok(resolvePermission(card.id, { behavior: 'allow' }, 'user'));
    const message = await mergeAnswer(general, INTEGRATE_WAKE_WORD);
    assert.match(message, /reviewed commit changed after the person was asked/);
    assert.match(message, new RegExp(c.b.slice(0, 12)));
    assert.equal(git(c.repo, 'rev-parse', 'main'), c.a, 'nothing moves');
    assert.equal(dbApi.getTask(c.mergeId)?.status, 'PENDING');
  });
});

test('a card with no reviewed commit to name: the yes merges nothing (Wrong: a yes that covers no commit still merges)', async () => {
  const { listPending, resolvePermission } = await import('./permissions.js');
  const { INTEGRATE_TOOL, INTEGRATE_WAKE_WORD, requestIntegrateApproval } = await import('./general-integrate-approval.js');
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  // A merge task whose only dependency is no review: no commit can be named.
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'no review', 'p.coder', { type: 'code', baseBranch: 'main' });
  const mergeId = randomUUID();
  dbApi.createTask(mergeId, 'merge — no review', GENERAL, { type: 'merge', deps: [codeId], baseBranch: 'main', landing: GENERAL_LANDING });
  let calls = 0;
  requestIntegrateApproval({ agent: GENERAL, missionId: general }, dbApi.getTask(mergeId)!, async () => {
    calls++;
    return { ok: true, sha: 'x', base: 'main', branch: 'b' } as unknown as Awaited<ReturnType<typeof integrateTaskBranch>>;
  });
  const card = listPending(general).find((p) => p.tool_name === INTEGRATE_TOOL)!;
  assert.equal((card.input as { sha?: unknown }).sha, null);
  assert.ok(resolvePermission(card.id, { behavior: 'allow' }, 'user'));
  const message = await mergeAnswer(general, INTEGRATE_WAKE_WORD);
  assert.match(message, /covers no commit/);
  assert.equal(calls, 0, 'integrate is never called');
});

test('a package the forge does not show yet is never reported as published (Wrong: live test 2026-12-06, an empty pull request)', async () => {
  const { answerMessage } = await import('./general-integrate-approval.js');
  const task = { id: 't-1', title: 'Package 1' };
  const allow = { behavior: 'allow' as const, updatedInput: {} };
  const waiting = answerMessage(task, allow, {
    ok: true, sha: 'abc', base: 'timon/plan', branch: 'timon/task/1', published: false, note: 'the push failed',
  });
  assert.match(waiting.body, /NOT on the pull request yet/);
  assert.match(waiting.body, /do not push the plan's branch yourself/);
  const shown = answerMessage(task, allow, { ok: true, sha: 'abc', base: 'timon/plan', branch: 'timon/task/1', published: true, note: 'pushed' });
  assert.doesNotMatch(shown.body, /NOT on the pull request/);
});

test('MERGE-ANSWER names the person\'s yes in host local time with UTC offset (Wrong: bare UTC clock)', async () => {
  const { answerMessage } = await import('./general-integrate-approval.js');
  const { messageDateTime } = await import('./message-dates.js');
  const at = Date.parse('2026-12-07T16:01:00.000Z');
  const when = messageDateTime(at);
  const body = answerMessage(
    { id: 't-ok', title: 'Package' },
    { behavior: 'allow', updatedInput: {} },
    { ok: true, sha: 'abc', base: 'main', branch: 'feat', published: true },
    at,
  ).body;
  assert.ok(body.includes(`allowed it at ${when}`), body);
  assert.match(when, /UTC[+-]/);
  assert.doesNotMatch(body, /allowed it at 2026-12-07T16:01/);
});
test('route: a body field other than summary is a 400 and nothing moves (Wrong: unchecked input reaches the card)', async () => {
  const c = chain({ onMain: false });
  await withApi(async (base) => {
    const r = await fetch(`${base}/api/tasks/${c.mergeId}/integrate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ summary: 'fine', force: true }),
    });
    assert.equal(r.status, 400);
    assert.equal(git(c.repo, 'rev-parse', 'main'), c.a);
  });
});
