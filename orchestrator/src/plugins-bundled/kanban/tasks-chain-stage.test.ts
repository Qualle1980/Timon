/**
 * The board and the General read the honest stage of a chain on its root card
 * (phase 3): code reported done with its review open is `review`, never done;
 * a failed review is `rework` round 2/2; follow-up cards carry no stage.
 *
 * `npm test -- src/plugins-bundled/kanban/tasks-chain-stage.test.ts`
 */
import '../../test-home.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import express from 'express';
import { dbApi } from '../../db.js';
import { registerRoutes } from './routes.js';
import { registerRoutes as registerTodoRoutes } from './project-todo-routes.js';

// The list resolves each card's backend: a provider must be mounted.
{
  const { mountOfficialProviders } = await import('../../../tests/helpers/official-providers.js');
  await mountOfficialProviders();
}

const app = express();
app.use((req, _res, next) => { req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true }; next(); });
app.use(express.json());
registerRoutes(app);
registerTodoRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type Row = { id: string; chain_stage?: string; round?: number | null; max_rounds?: number | null; plan?: { id: string; pos: number } | null; landing_state?: string | null };

async function listed(id: string): Promise<Row | undefined> {
  const res = await fetch(`${base}/api/tasks`);
  const text = await res.text();
  if (res.status !== 200) throw new Error(text.slice(0, 1500));
  const body = JSON.parse(text) as { tasks: Row[] };
  return body.tasks.find((t) => t.id === id);
}

test('a plan package\'s root card says review, then rework 2/2, and names its plan', async () => {
  const { plan, items } = dbApi.createPlanWithItems({
    project: 'shop', title: 'Board', items: [{ text: 'Save the list', kind: 'code', acceptance: ['the list survives a reload'], base: 'main' }],
  });
  const root = randomUUID();
  dbApi.createTask(root, 'Save the list', 'shop.coder', { type: 'code' });
  dbApi.setTaskTodoId(root, items[0]!.id);
  dbApi.markProjectTodoPromoted(items[0]!.id, root);
  dbApi.updateTaskStatus(root, 'DONE', { doneComment: 'done' });

  const row = await listed(root);
  assert.equal(row?.chain_stage, 'review');
  assert.deepEqual(row?.plan, { id: plan.id, pos: 1 });
  assert.equal(row?.round, 1);
  assert.equal(row?.max_rounds, 2);
  assert.equal(row?.landing_state, null);

  const review = randomUUID();
  dbApi.createTask(review, 'review iter:1', 'shop.reviewer', { type: 'review', deps: [root], parentTaskId: root });
  dbApi.setTaskVerificationMeta(review, 1, root);
  dbApi.updateTaskStatus(review, 'DONE', { doneComment: 'verdict: changes_requested\n{"suggested_fixes":"keep the list"}' });
  const fix = randomUUID();
  dbApi.createTask(fix, 'Save the list [iter:2]', 'shop.coder', { type: 'code', deps: [review], parentTaskId: review });
  dbApi.setTaskVerificationMeta(fix, 2, root);
  dbApi.updateTaskStatus(fix, 'BLOCKED', {
    blockedReason: 'waits for the General',
    blockedReasonCode: { code: 'review_findings_for_general', params: {} },
  });
  const again = await listed(root);
  assert.equal(again?.chain_stage, 'rework');
  assert.equal(again?.round, 2);
  // Follow-up cards stay plain cards.
  assert.equal((await listed(review))?.chain_stage, undefined);
  assert.equal((await listed(fix))?.chain_stage, undefined);

  // The single task view carries the same fields for kanban_get.
  const one = (await (await fetch(`${base}/api/tasks/${root}`)).json()) as { task: Row };
  assert.equal(one.task.chain_stage, 'rework');

  // The notebook row of the package carries its criteria as a list and its stage.
  const todo = (await (await fetch(`${base}/api/project-todo?status=all&ids=${items[0]!.id}`)).json()) as { items: Array<{ acceptance: unknown; stage: string }> };
  assert.deepEqual(todo.items[0]!.acceptance, ['the list survives a reload']);
  assert.equal(todo.items[0]!.stage, 'rework');
});

test('a fenced task that runs says running, not result_submitted, until it hands its result in (C5)', async () => {
  const { openLanding, submitResult } = await import('../../task-landings.js');
  const root = randomUUID();
  dbApi.createTask(root, 'fenced work', 'shop.coder', { type: 'code' });
  openLanding({ task_id: root, mission_id: 'm-run', slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) });
  assert.equal((await listed(root))?.landing_state, 'running');
  submitResult(root, 'b'.repeat(40), 'm-run');
  assert.equal((await listed(root))?.landing_state, 'result_submitted');
});

test('a chain outside any plan gets its stage from its tasks', async () => {
  const root = randomUUID();
  dbApi.createTask(root, 'loose work', 'shop.coder', { type: 'code' });
  assert.equal((await listed(root))?.chain_stage, 'in_progress');
  dbApi.updateTaskStatus(root, 'DONE', { doneComment: 'done' });
  const row = await listed(root);
  assert.equal(row?.chain_stage, 'review', 'code reported done is not done while nothing reviewed it');
  assert.equal(row?.plan, null);
});
