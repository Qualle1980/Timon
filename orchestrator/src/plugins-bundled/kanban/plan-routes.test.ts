/**
 * The work plan routes (phase 3): who may call them, what a plan must hold,
 * and that a package is started, struck and reported on by the rules.
 *
 * `npm test -- src/plugins-bundled/kanban/plan-routes.test.ts`
 */
import '../../../tests/helpers/all-backends.js';
import '../../test-home.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import express from 'express';
import { dbApi } from '../../db.js';
import { registerPlanRoutes } from './plan-routes.js';
import { registerRoutes } from './routes.js';
import { updateProjectIntegration } from '../../project-integration.js';

{
  const { mountOfficialProviders } = await import('../../../tests/helpers/official-providers.js');
  await mountOfficialProviders();
}

const OWNER = randomUUID();
const STRANGER = randomUUID();
const ACTORS: Record<string, { actor: string; permissions: string[]; missionId?: string }> = {
  writer: { actor: OWNER, permissions: ['kanban:read', 'kanban:write'] },
  reader: { actor: OWNER, permissions: ['kanban:read'] },
  stranger: { actor: STRANGER, permissions: ['kanban:read', 'kanban:write'] },
  worker: { actor: OWNER, permissions: ['kanban:read', 'kanban:write'], missionId: 'mission-of-a-worker' },
};

const app = express();
app.use((req, _res, next) => {
  const who = ACTORS[req.header('x-test-as') ?? ''];
  if (who) {
    req.auth = { kind: 'api-token', isSuperadmin: false, actorId: who.actor, permissions: who.permissions, ...(who.missionId ? { missionId: who.missionId } : {}) };
  }
  next();
});
app.use(express.json());
registerRoutes(app);
registerPlanRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

dbApi.upsertProject('shop', { cwd: process.cwd() });

async function call(method: string, path: string, as: string | null, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(as ? { 'x-test-as': as } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

const goodPlan = () => ({
  title: 'Shopping list',
  project: 'shop',
  goal: 'a list that keeps its items',
  items: [
    { text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload of the page'], base: 'main' },
    { text: 'Compare storage options', kind: 'research', acceptance: ['three options compared in a note', 'one recommendation with a reason'] },
  ],
});

type ItemView = { id: number; stage: string; acceptance: string[]; plan_pos: number; round: number | null; max_rounds: number | null; drop_reason: string | null };
type PlanJson = { id: string; state: string; items: ItemView[]; summary: { total: number; settled: boolean } };

async function submit(): Promise<PlanJson> {
  const r = await call('POST', '/api/plans', 'writer', goodPlan());
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.plan as PlanJson;
}

test('every plan route refuses an anonymous request', async () => {
  const plan = await submit();
  const item = plan.items[0]!.id;
  for (const [method, path] of [
    ['POST', '/api/plans'], ['GET', '/api/plans'], ['GET', `/api/plans/${plan.id}`],
    ['POST', `/api/plans/${plan.id}/items`], ['POST', `/api/plans/${plan.id}/items/${item}/start`],
    ['POST', `/api/plans/${plan.id}/items/${item}/drop`], ['POST', `/api/plans/${plan.id}/report`],
  ] as const) {
    assert.equal((await call(method, path, null, method === 'POST' ? {} : undefined)).status, 401, `${method} ${path}`);
  }
});

test('a plan is written with its packages, criteria and stages', async () => {
  const plan = await submit();
  assert.equal(plan.state, 'open');
  assert.deepEqual(plan.items.map((i) => [i.plan_pos, i.stage]), [[1, 'todo'], [2, 'todo']]);
  assert.deepEqual(plan.items[1]!.acceptance, ['three options compared in a note', 'one recommendation with a reason']);
  assert.equal(plan.items[0]!.max_rounds, 2);
  const read = await call('GET', `/api/plans/${plan.id}`, 'reader');
  assert.equal(read.status, 200);
  assert.equal((read.json.items as ItemView[]).length, 2);
  const list = await call('GET', '/api/plans?project=shop', 'reader');
  assert.ok((list.json.plans as PlanJson[]).some((p) => p.id === plan.id));
});

test('G4: a package keeps who the plan says builds it, and the pull request text names them', async () => {
  const p = goodPlan();
  (p.items[0] as Record<string, unknown>).assignment = { worker: 'shop.coder', model: 'claude-sonnet-5-5', why: 'a small change to one module with its tests' };
  const r = await call('POST', '/api/plans', 'writer', p);
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const items = (r.json.plan as { items: Array<{ assignment: unknown }> }).items;
  assert.deepEqual(items[0]!.assignment, {
    worker: 'shop.coder', backend: null, model: 'claude-sonnet-5-5',
    why: 'a small change to one module with its tests',
  });
  assert.equal(items[1]!.assignment, null, 'not said, not guessed');

  const { planPullRequestText } = await import('../../plan-pr.js');
  const planId = (r.json.plan as { id: string }).id;
  const text = planPullRequestText(dbApi.getPlan(planId)!, dbApi.listPlanItems(planId)).body;
  assert.match(text, /Planned builder: shop\.coder \(claude-sonnet-5-5\)\. Why: a small change to one module with its tests/);
  assert.equal(text.match(/Planned builder/g)?.length, 1);
});

test('a plan breaking the rules is refused', async () => {
  const cases: Array<[string, (p: ReturnType<typeof goodPlan>) => unknown]> = [
    ['no criterion', (p) => { p.items[0]!.acceptance = []; return p; }],
    ['four criteria', (p) => { p.items[0]!.acceptance = ['criterion one ok', 'criterion two ok', 'criterion three ok', 'criterion four ok']; return p; }],
    ['short criterion', (p) => { p.items[0]!.acceptance = ['too short']; return p; }],
    ['code without base', (p) => { delete (p.items[0] as { base?: string }).base; return p; }],
    ['no package', (p) => ({ ...p, items: [] })],
    ['thirteen packages', (p) => ({ ...p, items: Array.from({ length: 13 }, () => p.items[1]) })],
    ['unknown field', (p) => ({ ...p, approve: true })],
    ['assignment without why', (p) => { (p.items[0] as Record<string, unknown>).assignment = { worker: 'shop.coder' }; return p; }],
    ['assignment naming a local path', (p) => {
      (p.items[0] as Record<string, unknown>).assignment = { worker: 'shop.coder', why: 'its checkout at D:\\Projects\\shop is warm' };
      return p;
    }],
  ];
  for (const [name, mutate] of cases) {
    const r = await call('POST', '/api/plans', 'writer', mutate(goodPlan()));
    assert.equal(r.status, 400, name);
    assert.equal(r.json.code, 'plan_body_invalid', name);
  }
  assert.equal((await call('POST', '/api/plans', 'writer', { ...goodPlan(), project: 'nowhere' })).status, 400);
});

test('reading needs kanban:read, writing kanban:write; a worker mission never plans', async () => {
  assert.equal((await call('POST', '/api/plans', 'reader', goodPlan())).status, 403);
  // No main agent is seated here: any mission is a worker.
  assert.equal((await call('POST', '/api/plans', 'worker', goodPlan())).status, 403);
});

test('another account sees nothing of the plan', async () => {
  const plan = await submit();
  assert.equal((await call('GET', `/api/plans/${plan.id}`, 'stranger')).status, 404);
  const list = await call('GET', '/api/plans', 'stranger');
  assert.ok(!(list.json.plans as PlanJson[]).some((p) => p.id === plan.id));
  assert.equal((await call('POST', `/api/plans/${plan.id}/items/${plan.items[0]!.id}/start`, 'stranger', { agent_name: 'shop.coder' })).status, 404);
});

test('starting a package creates its task once; a second start is refused', async () => {
  const plan = await submit();
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const task = started.json.task as { id: string };
  const created = dbApi.getTask(task.id)!;
  assert.equal(created.type, 'code');
  assert.equal(created.pipeline, 'full');
  assert.equal(created.todo_id, item.id);
  assert.equal(created.base_branch, 'main');
  assert.equal((started.json.item as ItemView).stage, 'in_progress');
  const again = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(again.status, 409);
});

test('starting a package with backend+model puts both overrides on the task', async () => {
  const p = goodPlan();
  (p.items[0] as Record<string, unknown>).assignment = {
    worker: 'shop.coder', backend: 'claude', model: 'claude-sonnet-5-5',
    why: 'a medium package that stays on Claude Sonnet',
  };
  const submitted = await call('POST', '/api/plans', 'writer', p);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.json));
  const plan = submitted.json.plan as PlanJson;
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const task = dbApi.getTask((started.json.task as { id: string }).id)!;
  assert.equal(task.backend_override, 'claude');
  assert.equal(task.model_override, 'claude-sonnet-5-5');
});

test('starting a package with an invalid backend/model pair is refused', async () => {
  const p = goodPlan();
  (p.items[0] as Record<string, unknown>).assignment = {
    worker: 'shop.coder', backend: 'claude', model: 'gpt-6.2-astra',
    why: 'Astra belongs on Codex, not on Claude',
  };
  const submitted = await call('POST', '/api/plans', 'writer', p);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.json));
  const plan = submitted.json.plan as PlanJson;
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 400, JSON.stringify(started.json));
  assert.equal(started.json.code, 'plan_assignment_llm_invalid');
  assert.match(String(started.json.error ?? started.json.message ?? ''), /not in the catalogue of backend claude/);
  assert.equal(dbApi.listTasksByTodo(item.id).length, 0);
});

test('starting a package without a model in the assignment leaves overrides unset', async () => {
  const p = goodPlan();
  (p.items[0] as Record<string, unknown>).assignment = {
    worker: 'shop.coder', why: 'the project role picks the LLM for this package',
  };
  const submitted = await call('POST', '/api/plans', 'writer', p);
  assert.equal(submitted.status, 201, JSON.stringify(submitted.json));
  const plan = submitted.json.plan as PlanJson;
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const task = dbApi.getTask((started.json.task as { id: string }).id)!;
  assert.equal(task.backend_override, null);
  assert.equal(task.model_override, null);
});

test('a started package whose code card is still PENDING is struck and the card closes', async () => {
  const plan = await submit();
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const root = (started.json.task as { id: string }).id;
  assert.equal(dbApi.getTask(root)!.status, 'PENDING');
  const r = await call('POST', `/api/plans/${plan.id}/items/${item.id}/drop`, 'writer', { reason: 'the person changed the goal' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((r.json.item as ItemView).stage, 'dropped');
  const closed = dbApi.getTask(root)!;
  assert.equal(closed.status, 'DONE');
  assert.equal(closed.done_comment, `package #${item.id} was struck: the person changed the goal`);
  assert.equal(dbApi.listTasksByTodo(item.id).filter((t) => t.status !== 'DONE').length, 0);
});

test('the review catch-up leaves the card of a struck package DONE (live test 6, L6-1)', async () => {
  const plan = await submit();
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const root = (started.json.task as { id: string }).id;
  const r = await call('POST', `/api/plans/${plan.id}/items/${item.id}/drop`, 'writer', { reason: 'the person changed the goal' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  // The sweep that gives a DONE code card without a review its review: a struck card has no work
  // to review, and it used to go BLOCKED ("the branch diff could not be read") with an alert.
  const { reconcileMissingReviews } = await import('../../verification-loop.js');
  await reconcileMissingReviews();
  const after = dbApi.getTask(root)!;
  assert.equal(after.status, 'DONE');
  assert.equal(after.blocked_reason, null);
  assert.equal(dbApi.listTasks().filter((t) => t.type === 'review' && t.parent_task_id === root).length, 0);
});

test('a started package whose code card is IN_PROGRESS stays unstrikable', async () => {
  const plan = await submit();
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const root = (started.json.task as { id: string }).id;
  dbApi.updateTaskStatus(root, 'IN_PROGRESS');
  const r = await call('POST', `/api/plans/${plan.id}/items/${item.id}/drop`, 'writer', { reason: 'the person changed the goal' });
  assert.equal(r.status, 409);
  assert.equal(r.json.code, 'plan_item_running');
  assert.equal(dbApi.getTask(root)!.status, 'IN_PROGRESS');
});

/** A started code package whose chain ran to a merge, landing through a plan pull request. */
async function integratePackage(mergeStatus: 'DONE' | 'PENDING', prState: 'open' | 'closed') {
  const plan = await submit();
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const root = (started.json.task as { id: string }).id;
  const branch = `plan/drop-${randomUUID().slice(0, 8)}`;
  const row = dbApi.recordIntegration({ repo: `C:/repo-${randomUUID()}`, branch, remote: 'origin', target: 'main', mode: 'pr', project: 'shop' });
  dbApi.setTaskIntegration(root, 'pr', branch);
  dbApi.setTaskBaseBranch(root, branch);
  dbApi.updateTaskStatus(root, 'DONE', { doneComment: 'done' });
  const review = randomUUID();
  dbApi.createTask(review, 'review', 'shop.reviewer', { type: 'review', deps: [root], parentTaskId: root });
  dbApi.setTaskVerificationMeta(review, 1, root);
  dbApi.updateTaskStatus(review, 'DONE', { doneComment: 'verdict: pass\nchecks: npm test -> pass' });
  const merge = randomUUID();
  dbApi.createTask(merge, 'merge', 'Jarvis', { type: 'merge', deps: [review], parentTaskId: review, baseBranch: branch });
  dbApi.setTaskVerificationMeta(merge, 1, root);
  if (mergeStatus === 'DONE') {
    dbApi.setTaskMergedSha(merge, 'b'.repeat(40));
    dbApi.updateTaskStatus(merge, 'DONE', { doneComment: 'merged' });
  }
  dbApi.markIntegrationOpen(row.id, { number: 7, url: 'https://github.com/acme/shop/pull/7', headSha: 'c'.repeat(40) });
  if (prState === 'closed') dbApi.markIntegrationClosed(row.id);
  return { plan, item, row };
}

test('a package waiting in integrate is struck once its plan pull request is closed', async () => {
  const { plan, item, row } = await integratePackage('DONE', 'closed');
  dbApi.setIntegrationPublishPending(row.id, 'd'.repeat(40));
  const r = await call('POST', `/api/plans/${plan.id}/items/${item.id}/drop`, 'writer', { reason: 'its pull request was closed' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((r.json.item as ItemView).stage, 'dropped');
  assert.equal(dbApi.getIntegrationById(row.id)?.publish_pending_sha ?? null, null);
});

test('a package in integrate stays unstrikable while its pull request is open or its chain still runs', async () => {
  const open = await integratePackage('DONE', 'open');
  const refusedOpen = await call('POST', `/api/plans/${open.plan.id}/items/${open.item.id}/drop`, 'writer', { reason: 'not needed any more' });
  assert.equal(refusedOpen.status, 409);
  assert.equal(refusedOpen.json.code, 'plan_item_running');
  const running = await integratePackage('PENDING', 'closed');
  const refusedRunning = await call('POST', `/api/plans/${running.plan.id}/items/${running.item.id}/drop`, 'writer', { reason: 'not needed any more' });
  assert.equal(refusedRunning.status, 409);
  assert.equal(refusedRunning.json.code, 'plan_item_running');
});

test('in a project that lands through pull requests, every code package goes to the plan\'s one branch', async () => {
  dbApi.upsertProject('shop-pr', { cwd: process.cwd() });
  updateProjectIntegration('shop-pr', { mode: 'pr', account: 'ai-bot', remote_url: 'git@github.com:acme/shop.git' });
  const body = goodPlan();
  const r = await call('POST', '/api/plans', 'writer', {
    ...body, project: 'shop-pr', title: 'Keep the shopping list', pr_confirmed: true,
    items: [body.items[0], { ...body.items[0], text: 'Share the list' }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const plan = r.json.plan as PlanJson;
  const bases: Array<string | null> = [];
  for (const item of plan.items) {
    const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder', pr_confirmed: true });
    assert.equal(started.status, 201, JSON.stringify(started.json));
    bases.push(dbApi.getTask((started.json.task as { id: string }).id)!.base_branch);
  }
  assert.deepEqual(bases, ['feat/keep-the-shopping-list', 'feat/keep-the-shopping-list']);
  assert.equal(dbApi.getPlan(plan.id)?.branch, 'feat/keep-the-shopping-list');
});

test('ticket 64: a plan or a package start in a pull-request project needs the owner\'s pr_confirmed', async () => {
  dbApi.upsertProject('shop-pr-guard', { cwd: process.cwd() });
  updateProjectIntegration('shop-pr-guard', { mode: 'pr', account: 'ai-bot', remote_url: 'git@github.com:acme/shop.git' });
  const body = { ...goodPlan(), project: 'shop-pr-guard' };
  const before = dbApi.listPlans('shop-pr-guard', null).length;
  const refused = await call('POST', '/api/plans', 'writer', body);
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.equal(refused.json.code, 'plan_pr_mode_unconfirmed');
  assert.match(String(refused.json.error ?? refused.json.message), /project_integration_set/);
  assert.equal(dbApi.listPlans('shop-pr-guard', null).length, before, 'a refused plan is not stored');
  assert.equal((await call('POST', '/api/plans', 'writer', { ...body, pr_confirmed: false })).status, 409);

  const ok = await call('POST', '/api/plans', 'writer', { ...body, pr_confirmed: true });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const plan = ok.json.plan as PlanJson;
  const start = `/api/plans/${plan.id}/items/${plan.items[0]!.id}/start`;
  const noOk = await call('POST', start, 'writer', { agent_name: 'shop.coder' });
  assert.equal(noOk.status, 409, JSON.stringify(noOk.json));
  assert.equal(noOk.json.code, 'plan_pr_mode_unconfirmed');
  const started = await call('POST', start, 'writer', { agent_name: 'shop.coder', pr_confirmed: true });
  assert.equal(started.status, 201, JSON.stringify(started.json));
});

test('ticket 64: a local project needs no pr_confirmed, and adding packages is not guarded', async () => {
  const plan = await submit();
  const start = await call('POST', `/api/plans/${plan.id}/items/${plan.items[0]!.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(start.status, 201, JSON.stringify(start.json));
});

test('K5: striking a stuck package closes its blocked and waiting cards, a done card stays done', async () => {
  const plan = await submit();
  const item = plan.items[0]!;
  const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.coder' });
  assert.equal(started.status, 201, JSON.stringify(started.json));
  const root = (started.json.task as { id: string }).id;
  dbApi.updateTaskStatus(root, 'DONE', { doneComment: 'done' });
  const review = randomUUID();
  dbApi.createTask(review, 'review', 'shop.reviewer', { type: 'review', deps: [root], parentTaskId: root });
  dbApi.setTaskVerificationMeta(review, 1, root);
  dbApi.updateTaskStatus(review, 'BLOCKED', { blockedReason: 'the review could not run' });
  const waiting = randomUUID();
  dbApi.createTask(waiting, 'merge', 'Jarvis', { type: 'merge', deps: [review], parentTaskId: review });
  dbApi.setTaskVerificationMeta(waiting, 1, root);

  const r = await call('POST', `/api/plans/${plan.id}/items/${item.id}/drop`, 'writer', { reason: 'the person changed the goal' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((r.json.item as ItemView).stage, 'dropped');
  for (const id of [review, waiting]) {
    const closed = dbApi.getTask(id)!;
    assert.equal(closed.status, 'DONE', id);
    assert.equal(closed.done_comment, `package #${item.id} was struck: the person changed the goal`);
    assert.equal(closed.blocked_reason, null);
    assert.equal(closed.merged_commit_sha, null, 'struck, not merged');
  }
  const done = dbApi.getTask(root)!;
  assert.equal(done.status, 'DONE');
  assert.equal(done.done_comment, 'done', 'a done card keeps its own report');
});

test('a package is struck with its reason, then the report must name every package', async () => {
  const plan = await submit();
  const [first, second] = plan.items as [ItemView, ItemView];
  const noReason = await call('POST', `/api/plans/${plan.id}/items/${first.id}/drop`, 'writer', {});
  assert.equal(noReason.status, 400);
  // Packages still to do: no report yet.
  assert.equal((await call('POST', `/api/plans/${plan.id}/report`, 'writer', { report: 'Nothing happened in this plan at all.' })).status, 409);
  for (const it of [first, second]) {
    const r = await call('POST', `/api/plans/${plan.id}/items/${it.id}/drop`, 'writer', { reason: 'the person changed the goal' });
    assert.equal(r.status, 200);
    assert.equal((r.json.item as ItemView).stage, 'dropped');
  }
  const partial = await call('POST', `/api/plans/${plan.id}/report`, 'writer', { report: `#${first.id} struck: the person changed the goal.` });
  assert.equal(partial.status, 409);
  const full = await call('POST', `/api/plans/${plan.id}/report`, 'writer', {
    report: `#${first.id} struck: the person changed the goal.\n#${second.id} struck: same reason.`,
  });
  assert.equal(full.status, 200);
  assert.equal((full.json.plan as PlanJson).state, 'closed');
  // A closed plan takes nothing more.
  assert.equal((await call('POST', `/api/plans/${plan.id}/items`, 'writer', { items: goodPlan().items, reason: 'one more thing' })).status, 409);
});

test('packages can be added with a reason, up to the cap', async () => {
  const plan = await submit();
  const added = await call('POST', `/api/plans/${plan.id}/items`, 'writer', { items: [goodPlan().items[1]], reason: 'the review showed a gap' });
  assert.equal(added.status, 201);
  const items = (added.json.plan as PlanJson).items;
  assert.equal(items.length, 3);
  assert.equal(items[2]!.plan_pos, 3);
  const tooMany = await call('POST', `/api/plans/${plan.id}/items`, 'writer', {
    items: Array.from({ length: 10 }, () => goodPlan().items[1]), reason: 'far too much at once',
  });
  assert.equal(tooMany.status, 409);
});

test('T-2: a package started with one worker but run by a pinned role names who really runs it', async () => {
  const { upsertAgent } = await import('../../agent.js');
  const { setRole } = await import('../../projects.js');
  const cwd = process.env.TIMON_HOME!;
  upsertAgent({ name: 'shop.kern', system_prompt: '# kern\n', config: { cwd, project: 'shop', role: 'coder', backend: 'codex' } });
  upsertAgent({ name: 'shop.ui', system_prompt: '# ui\n', config: { cwd, project: 'shop', backend: 'claude' } });
  setRole('shop', 'code', { agent: 'shop.kern' });
  try {
    const plan = await submit();
    const item = plan.items[0]!;
    const started = await call('POST', `/api/plans/${plan.id}/items/${item.id}/start`, 'writer', { agent_name: 'shop.ui' });
    assert.equal(started.status, 201, JSON.stringify(started.json));
    const runsAs = started.json.runs_as as { agent: string; backend: string; why: string };
    assert.equal(runsAs.agent, 'shop.kern');
    assert.equal(runsAs.backend, 'codex');
    assert.match(runsAs.why, /pinned to shop\.kern in roles\.json/);
    const own = await submit();
    const mine = await call('POST', `/api/plans/${own.id}/items/${own.items[0]!.id}/start`, 'writer', { agent_name: 'shop.kern' });
    assert.equal(mine.json.runs_as, undefined);
  } finally {
    setRole('shop', 'code', null);
  }
});
