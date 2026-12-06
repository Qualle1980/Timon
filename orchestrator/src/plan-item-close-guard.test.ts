/**
 * Nobody ticks a plan package done by hand (phase 3): the notebook PATCH and
 * an agent's merged sha are refused; the package closes once its merge is
 * proven, and a research package closes as done.
 *
 * `npm test -- src/plan-item-close-guard.test.ts`
 */
import './test-home.js';
import '../tests/helpers/all-backends.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

const { dbApi } = await import('./db.js');
const { registerRoutes } = await import('./plugins-bundled/kanban/routes.js');
const todoRoutes = await import('./plugins-bundled/kanban/project-todo-routes.js');
const { applyTodoClosure } = await import('./todo-closure.js');
const { planItemView } = await import('./plan-service.js');

const OWNER = randomUUID();
const app = express();
app.use((req, _res, next) => {
  const as = req.header('x-test-as');
  const permissions = ['kanban:read', 'kanban:write'];
  if (as === 'agent') req.auth = { kind: 'api-token', isSuperadmin: false, actorId: OWNER, permissions, missionId: 'some-mission' };
  if (as === 'operator') req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true };
  next();
});
app.use(express.json());
registerRoutes(app);
todoRoutes.registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function send(method: string, path: string, as: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-as': as, ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

function codePackage() {
  const { items } = dbApi.createPlanWithItems({
    project: 'shop', title: 'Guard', ownerUserId: OWNER,
    items: [{ text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload'], base: 'main' }],
  });
  const item = items[0]!;
  const root = randomUUID();
  dbApi.createTask(root, 'Save the list', 'shop.coder', { type: 'code', ownerUserId: OWNER, baseBranch: 'main' });
  dbApi.setTaskTodoId(root, item.id);
  dbApi.markProjectTodoPromoted(item.id, root);
  return { item, root };
}

test('ticking a package done through the notebook is refused, for anyone', async () => {
  const { item } = codePackage();
  for (const body of [{ status: 'done' }, { progress: 'done' }]) {
    const r = await send('PATCH', `/api/project-todo/${item.id}`, 'agent', body);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(r.json.code, 'plan_item_closed_by_daemon');
  }
  assert.equal((await send('PATCH', `/api/project-todo/${item.id}`, 'operator', { status: 'done' })).status, 409);
  assert.equal(dbApi.getProjectTodo(item.id)?.status, 'promoted');
  // A plain idea is ticked as before.
  const idea = dbApi.insertProjectTodo({ text: 'plain idea', ownerUserId: OWNER });
  assert.equal((await send('PATCH', `/api/project-todo/${idea.id}`, 'agent', { status: 'done' })).status, 200);
});

test('an agent cannot record a merge by hand in a plan chain', async () => {
  const { root } = codePackage();
  const sha = 'a'.repeat(40);
  const r = await send('POST', `/api/tasks/${root}/mark-merged`, 'agent', { sha });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.code, 'plan_item_closed_by_daemon');
  const put = await send('PUT', `/api/tasks/${root}`, 'agent', { merged_commit_sha: sha });
  assert.equal(put.status, 409);
  // An agent behind the daemon token names itself and is refused the same way.
  const named = await send('POST', `/api/tasks/${root}/mark-merged`, 'operator', { sha }, { 'X-TIMON-Agent': 'shop.coder' });
  assert.equal(named.status, 409);
  assert.equal(dbApi.getTask(root)?.merged_commit_sha, null);
});

test('the package closes only once its merge is proven', () => {
  const { item, root } = codePackage();
  dbApi.updateTaskStatus(root, 'DONE', { doneComment: 'done' });
  // The code task DONE closes nothing: the review still has its say.
  applyTodoClosure(dbApi.getTask(root)!);
  assert.notEqual(planItemView(dbApi.getProjectTodo(item.id)!).stage, 'done');
  const review = randomUUID();
  dbApi.createTask(review, 'review', 'shop.reviewer', { type: 'review', deps: [root], parentTaskId: root });
  dbApi.setTaskVerificationMeta(review, 1, root);
  dbApi.updateTaskStatus(review, 'DONE', { doneComment: 'verdict: pass\nchecks: npm test -> pass' });
  const merge = randomUUID();
  dbApi.createTask(merge, 'merge', 'Jarvis', { type: 'merge', deps: [review], parentTaskId: review, baseBranch: 'main' });
  assert.equal(planItemView(dbApi.getProjectTodo(item.id)!).stage, 'integrate');
  dbApi.setTaskMergedSha(merge, 'b'.repeat(40));
  dbApi.updateTaskStatus(merge, 'DONE', { doneComment: 'merged' });
  applyTodoClosure(dbApi.getTask(merge)!);
  assert.equal(dbApi.getProjectTodo(item.id)?.status, 'done');
  assert.equal(planItemView(dbApi.getProjectTodo(item.id)!).stage, 'done');
});

test('a research package closes as done, a plain research idea as analyzed', () => {
  const { items } = dbApi.createPlanWithItems({
    project: 'shop', title: 'Research', ownerUserId: OWNER,
    items: [{ text: 'Compare storage', kind: 'research', acceptance: ['three options compared'] }],
  });
  const t = randomUUID();
  dbApi.createTask(t, 'Compare storage', 'shop.researcher', { type: 'research', ownerUserId: OWNER });
  dbApi.setTaskTodoId(t, items[0]!.id);
  dbApi.markProjectTodoPromoted(items[0]!.id, t);
  dbApi.updateTaskStatus(t, 'DONE', { doneComment: 'compared' });
  applyTodoClosure(dbApi.getTask(t)!);
  assert.equal(dbApi.getProjectTodo(items[0]!.id)?.status, 'done');

  const idea = dbApi.insertProjectTodo({ text: 'study it', ownerUserId: OWNER });
  const r = randomUUID();
  dbApi.createTask(r, 'study it', 'shop.researcher', { type: 'research', ownerUserId: OWNER });
  dbApi.setTaskTodoId(r, idea.id);
  dbApi.updateTaskStatus(r, 'DONE', { doneComment: 'studied' });
  applyTodoClosure(dbApi.getTask(r)!);
  assert.equal(dbApi.getProjectTodo(idea.id)?.progress, 'analyzed');
});
