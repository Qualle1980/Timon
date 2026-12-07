/**
 * The delivery steps of a plan package (live test 2026-12-06, G3/C5): read
 * from what Timon recorded, cumulative, three steps without a plan branch.
 *
 * `npm test -- src/plan-delivery.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planDelivery, type DeliveryStep } from './plan-delivery.js';

type Item = Parameters<typeof planDelivery>[0];
type Chain = Parameters<typeof planDelivery>[1];

const open: Item = { status: 'promoted', published_at: null, drop_reason: null };
const done = (steps: DeliveryStep[]): string[] => steps.filter((s) => s.done).map((s) => s.step);

test('a plan branch shows five steps, none done before the code run hands in', () => {
  const steps = planDelivery(open, [{ type: 'code', status: 'IN_PROGRESS' }], true);
  assert.deepEqual(steps.map((s) => s.step), ['delivered', 'reviewed', 'in_plan_branch', 'in_pr', 'on_target']);
  assert.deepEqual(done(steps), []);
});

test('each recorded fact moves the package one step', () => {
  const code = { type: 'code', status: 'DONE' } as const;
  assert.deepEqual(done(planDelivery(open, [code], true)), ['delivered']);
  const reviewed: Chain = [code, { type: 'review', status: 'DONE' }, { type: 'merge', status: 'PENDING' }];
  assert.deepEqual(done(planDelivery(open, reviewed, true)), ['delivered', 'reviewed']);
  const merged: Chain = [code, { type: 'review', status: 'DONE' }, { type: 'merge', status: 'DONE' }];
  assert.deepEqual(done(planDelivery(open, merged, true)), ['delivered', 'reviewed', 'in_plan_branch']);
  assert.deepEqual(done(planDelivery({ ...open, published_at: 1 }, merged, true)), ['delivered', 'reviewed', 'in_plan_branch', 'in_pr']);
  assert.equal(done(planDelivery({ ...open, published_at: 1, status: 'done' }, merged, true)).length, 5);
});

test('a later step carries the earlier ones, whatever a re-run of the chain shows now', () => {
  // A fix round re-opened the code: the package is still in the pull request.
  const rerun: Chain = [{ type: 'code', status: 'IN_PROGRESS' }];
  assert.deepEqual(done(planDelivery({ ...open, published_at: 1 }, rerun, true)), ['delivered', 'reviewed', 'in_plan_branch', 'in_pr']);
});

test('a plan merging locally has no plan branch nor pull request step', () => {
  const steps = planDelivery({ ...open, status: 'done' }, [], false);
  assert.deepEqual(steps.map((s) => s.step), ['delivered', 'reviewed', 'on_target']);
  assert.deepEqual(done(steps), ['delivered', 'reviewed', 'on_target']);
});

test('a dropped package shows no delivery', () => {
  assert.deepEqual(planDelivery({ ...open, drop_reason: 'not needed' }, [{ type: 'code', status: 'DONE' }], true), []);
});
