import assert from 'node:assert/strict';
import test from 'node:test';
import { nextTodoItems, planNextLoad, planProgress, type Plan, type PlanItem } from './plan-types';

function planOf(partial: Partial<Plan> & Pick<Plan, 'id' | 'state'>): Plan {
  return { project: 'demo', title: `Plan ${partial.id}`, created_at: 1, updated_at: 1, ...partial };
}

test('planNextLoad: no open plan shows the last closed plan with its closing report (6.7)', () => {
  const load = planNextLoad([
    planOf({ id: 'old', state: 'closed', report: 'Old report, #1 done.', closed_at: 100 }),
    planOf({ id: 'new', state: 'closed', report: '  #2 delivered, #3 struck.  ', closed_at: 200 }),
    planOf({ id: 'mute', state: 'closed', report: null, closed_at: 300 }),
  ]);
  assert.equal(load.kind, 'closed');
  if (load.kind !== 'closed') return;
  assert.equal(load.plan.id, 'new', 'the newest closed plan that has a report');
  assert.equal(load.report, '#2 delivered, #3 struck.');
  assert.deepEqual(planNextLoad([planOf({ id: 'x', state: 'closed', report: '' })]), { kind: 'empty' });
});

test('planNextLoad: an open plan whose report was asked says the General is writing it', () => {
  const items = [item({ id: 1, text: 'a', plan_id: 'p', plan_pos: 1, stage: 'done', status: 'done' })];
  const asked = planNextLoad([planOf({ id: 'p', state: 'open', items, report_requested_at: 5 })]);
  assert.equal(asked.kind === 'ready' && asked.reporting, true);
  const running = planNextLoad([planOf({ id: 'p', state: 'open', items })]);
  assert.equal(running.kind === 'ready' && running.reporting, false);
});

function item(partial: Partial<PlanItem> & Pick<PlanItem, 'id' | 'text' | 'plan_id' | 'plan_pos'>): PlanItem {
  return {
    status: 'open',
    stage: 'todo',
    ...partial,
  };
}

test('nextTodoItems keeps plan order and caps at three', () => {
  const items = [
    item({ id: 1, text: 'a', plan_id: 'p', plan_pos: 3, stage: 'todo' }),
    item({ id: 2, text: 'b', plan_id: 'p', plan_pos: 1, stage: 'todo' }),
    item({ id: 3, text: 'c', plan_id: 'p', plan_pos: 2, stage: 'in_progress' }),
    item({ id: 4, text: 'd', plan_id: 'p', plan_pos: 4, stage: 'todo' }),
    item({ id: 5, text: 'e', plan_id: 'p', plan_pos: 5, stage: 'todo' }),
  ];
  assert.deepEqual(nextTodoItems(items).map((i) => i.id), [2, 1, 4]);
});

test('nextTodoItems skips done rows even when stage is missing', () => {
  const items = [
    item({ id: 1, text: 'a', plan_id: 'p', plan_pos: 1, status: 'done', stage: undefined }),
    item({ id: 2, text: 'b', plan_id: 'p', plan_pos: 2, stage: 'todo' }),
  ];
  assert.deepEqual(nextTodoItems(items).map((i) => i.id), [2]);
});

test('planProgress counts done and dropped', () => {
  const items = [
    item({ id: 1, text: 'a', plan_id: 'p', plan_pos: 1, stage: 'done' }),
    item({ id: 2, text: 'b', plan_id: 'p', plan_pos: 2, stage: 'dropped' }),
    item({ id: 3, text: 'c', plan_id: 'p', plan_pos: 3, stage: 'todo' }),
  ];
  assert.deepEqual(planProgress(items), { done: 2, total: 3 });
});
