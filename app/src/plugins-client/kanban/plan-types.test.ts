import assert from 'node:assert/strict';
import test from 'node:test';
import { nextTodoItems, planProgress, type PlanItem } from './plan-types';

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
