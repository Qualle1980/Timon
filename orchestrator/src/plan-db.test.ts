/**
 * Plans (phase 3): a plan and its packages are written together, read in plan
 * order, seen under the notebook's owner rule, and the closing report is asked
 * for once.
 *
 * `npm test -- src/plan-db.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { dbApi, planItemAcceptance } = await import('./db.js');

const items = [
  { text: 'first package', kind: 'code' as const, acceptance: ['the button saves the list'], base: 'main' },
  { text: 'second package', kind: 'research' as const, acceptance: ['three sources compared in the note', 'a recommendation'] },
];

test('a plan and its packages are created together, in plan order', () => {
  const { plan, items: rows } = dbApi.createPlanWithItems({ project: 'shop', title: 'Shopping list', goal: 'ship it', items, ownerUserId: 'u1' });
  assert.equal(plan.state, 'open');
  assert.equal(plan.project, 'shop');
  assert.deepEqual(rows.map((r) => [r.plan_id, r.plan_pos, r.kind, r.status]), [
    [plan.id, 1, 'code', 'open'],
    [plan.id, 2, 'research', 'open'],
  ]);
  assert.deepEqual(planItemAcceptance(rows[1]!), ['three sources compared in the note', 'a recommendation']);
  assert.equal(rows[0]!.base, 'main');
  assert.deepEqual(dbApi.listPlanItems(plan.id).map((r) => r.text), ['first package', 'second package']);
  const added = dbApi.appendPlanItem(plan.id, { text: 'third', kind: 'chore', acceptance: ['the readme names the new command'] });
  assert.equal(added?.plan_pos, 3);
});

test('another account sees neither the plan nor its packages', () => {
  const { plan } = dbApi.createPlanWithItems({ project: 'shop', title: 'Private', items, ownerUserId: 'owner' });
  const stranger = { id: 'stranger', isSuperadmin: false };
  assert.equal(dbApi.getPlan(plan.id, stranger), undefined);
  assert.equal(dbApi.listPlanItems(plan.id, stranger).length, 0);
  assert.ok(!dbApi.listPlans('shop', stranger).some((p) => p.id === plan.id));
  assert.ok(dbApi.getPlan(plan.id, { id: 'owner', isSuperadmin: false }));
});

test('the closing report is asked for once, and storing it closes the plan', () => {
  const { plan } = dbApi.createPlanWithItems({ project: 'shop', title: 'Report', items });
  assert.equal(dbApi.markPlanReportRequested(plan.id), true);
  assert.equal(dbApi.markPlanReportRequested(plan.id), false);
  const closed = dbApi.setPlanReport(plan.id, 'all done');
  assert.equal(closed?.state, 'closed');
  assert.equal(closed?.report, 'all done');
});

test('a dropped package keeps its reason and leaves the open work', () => {
  const { items: rows } = dbApi.createPlanWithItems({ project: 'shop', title: 'Drop', items });
  const dropped = dbApi.dropPlanItem(rows[1]!.id, 'covered by the first package');
  assert.equal(dropped?.drop_reason, 'covered by the first package');
  assert.equal(dropped?.status, 'done');
});

test('the plan duty has a start date', () => {
  assert.ok(dbApi.planGateSince() > 0);
});
