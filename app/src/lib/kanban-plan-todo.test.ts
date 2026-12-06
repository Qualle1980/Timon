import assert from 'node:assert/strict';
import test from 'node:test';
import { groupTodosByPlan, todoColumnItems } from './kanban-plan-todo';
import type { Plan } from '@/plugins-client/kanban/plan-types';
import type { ProjectTodo } from '@/plugins-client/kanban/project-todo-types';

function todo(partial: Partial<ProjectTodo> & Pick<ProjectTodo, 'id' | 'text'>): ProjectTodo {
  return {
    project: 'demo',
    author: null,
    status: 'open',
    notes: null,
    created_at: 1,
    updated_at: 1,
    done_at: null,
    promoted_task_id: null,
    urgency: null,
    progress: null,
    ...partial,
  };
}

test('started plan packages leave the TO DO column', () => {
  const items = [
    todo({ id: 1, text: 'a', plan_id: 'p', stage: 'todo' }),
    todo({ id: 2, text: 'b', plan_id: 'p', stage: 'in_progress' }),
    todo({ id: 3, text: 'c' }),
  ];
  assert.deepEqual(todoColumnItems(items).map((i) => i.id), [1, 3]);
});

test('groupTodosByPlan orders by plan_pos and reports progress', () => {
  const plans: Plan[] = [{
    id: 'p1',
    project: 'demo',
    title: 'Ship clock',
    state: 'open',
    created_at: 1,
    updated_at: 1,
    items: [
      { id: 1, text: 'a', plan_id: 'p1', plan_pos: 1, status: 'done', stage: 'done' },
      { id: 2, text: 'b', plan_id: 'p1', plan_pos: 2, status: 'open', stage: 'todo' },
      { id: 3, text: 'c', plan_id: 'p1', plan_pos: 3, status: 'open', stage: 'todo' },
    ],
  }];
  const items = [
    todo({ id: 3, text: 'c', plan_id: 'p1', plan_pos: 3, stage: 'todo' }),
    todo({ id: 2, text: 'b', plan_id: 'p1', plan_pos: 2, stage: 'todo' }),
    todo({ id: 9, text: 'loose' }),
  ];
  const sections = groupTodosByPlan(items, plans);
  assert.equal(sections.plans.length, 1);
  assert.equal(sections.plans[0]!.title, 'Ship clock');
  assert.deepEqual(sections.plans[0]!.items.map((i) => i.id), [2, 3]);
  assert.deepEqual(
    { done: sections.plans[0]!.done, total: sections.plans[0]!.total },
    { done: 1, total: 3 },
  );
  assert.deepEqual(sections.loose.map((i) => i.id), [9]);
});

test('without plans the column keeps a flat loose list', () => {
  const items = [todo({ id: 1, text: 'a' }), todo({ id: 2, text: 'b' })];
  const sections = groupTodosByPlan(items, []);
  assert.equal(sections.plans.length, 0);
  assert.deepEqual(sections.loose.map((i) => i.id), [1, 2]);
});
