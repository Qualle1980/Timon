import assert from 'node:assert/strict';
import test from 'node:test';
import { PLAN_NEXT_LIMIT, planNextLoad, type Plan } from './plan-types';

function plan(partial: Partial<Plan> & Pick<Plan, 'id' | 'title'>): Plan {
  return {
    project: 'demo',
    state: 'open',
    created_at: 1,
    updated_at: 1,
    items: [],
    ...partial,
  };
}

test('planNextLoad never returns more than three next packages', () => {
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: i + 1,
    text: `pkg ${i + 1}`,
    plan_id: 'p',
    plan_pos: i + 1,
    status: 'open' as const,
    stage: 'todo' as const,
  }));
  const load = planNextLoad([plan({ id: 'p', title: 'Ship', items })]);
  assert.equal(load.kind, 'ready');
  if (load.kind !== 'ready') return;
  assert.equal(load.next.length, PLAN_NEXT_LIMIT);
  assert.deepEqual(load.next.map((i) => i.id), [1, 2, 3]);
  assert.equal(load.more, 3);
});

test('planNextLoad keeps plan_pos order and skips started packages', () => {
  const load = planNextLoad([plan({
    id: 'p',
    title: 'Ship',
    items: [
      { id: 1, text: 'a', plan_id: 'p', plan_pos: 2, status: 'open', stage: 'todo' },
      { id: 2, text: 'b', plan_id: 'p', plan_pos: 1, status: 'open', stage: 'in_progress' },
      { id: 3, text: 'c', plan_id: 'p', plan_pos: 3, status: 'open', stage: 'todo' },
    ],
  })]);
  assert.equal(load.kind, 'ready');
  if (load.kind !== 'ready') return;
  assert.deepEqual(load.next.map((i) => i.id), [1, 3]);
  assert.equal(load.more, 0);
});

test('planNextLoad is empty without an open plan', () => {
  assert.equal(planNextLoad([]).kind, 'empty');
  assert.equal(planNextLoad([plan({ id: 'p', title: 'Old', state: 'closed' })]).kind, 'empty');
});

test('progress advances when packages leave the next list', () => {
  const before = planNextLoad([plan({
    id: 'p',
    title: 'Ship',
    items: [
      { id: 1, text: 'a', plan_id: 'p', plan_pos: 1, status: 'open', stage: 'todo' },
      { id: 2, text: 'b', plan_id: 'p', plan_pos: 2, status: 'open', stage: 'todo' },
      { id: 3, text: 'c', plan_id: 'p', plan_pos: 3, status: 'open', stage: 'todo' },
    ],
  })]);
  const after = planNextLoad([plan({
    id: 'p',
    title: 'Ship',
    items: [
      { id: 1, text: 'a', plan_id: 'p', plan_pos: 1, status: 'done', stage: 'done' },
      { id: 2, text: 'b', plan_id: 'p', plan_pos: 2, status: 'open', stage: 'todo' },
      { id: 3, text: 'c', plan_id: 'p', plan_pos: 3, status: 'open', stage: 'todo' },
      { id: 4, text: 'd', plan_id: 'p', plan_pos: 4, status: 'open', stage: 'todo' },
    ],
  })]);
  assert.equal(before.kind, 'ready');
  assert.equal(after.kind, 'ready');
  if (before.kind !== 'ready' || after.kind !== 'ready') return;
  assert.deepEqual(before.next.map((i) => i.id), [1, 2, 3]);
  assert.deepEqual(after.next.map((i) => i.id), [2, 3, 4]);
  assert.equal(after.done, 1);
});
