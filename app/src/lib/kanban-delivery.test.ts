import assert from 'node:assert/strict';
import test from 'node:test';
import { currentDeliveryStepIndex, deliverySteps } from './kanban-delivery';
import type { Task } from '@/plugins-client/kanban/kanban-task';

function task(partial: Partial<Task> & Pick<Task, 'id' | 'title' | 'status'>): Task {
  return {
    agent_name: 'demo.coder',
    priority: 3,
    deps: '[]',
    created_at: 1,
    updated_at: 1,
    type: 'code',
    ...partial,
  };
}

test('absent delivery field shows nothing (older daemon / not a package)', () => {
  assert.deepEqual(deliverySteps(task({ id: 'a', title: 'a', status: 'DONE' })), []);
  assert.equal(currentDeliveryStepIndex(task({ id: 'a', title: 'a', status: 'DONE' })), -1);
});

test('empty delivery array shows nothing (dropped package)', () => {
  const t = task({ id: 'a', title: 'a', status: 'DONE', delivery: [] });
  assert.deepEqual(deliverySteps(t), []);
  assert.equal(currentDeliveryStepIndex(t), -1);
});

test('local plan: three steps delivered, reviewed, on_target', () => {
  const t = task({
    id: 'a',
    title: 'a',
    status: 'DONE',
    delivery: [
      { step: 'delivered', done: true },
      { step: 'reviewed', done: true },
      { step: 'on_target', done: false },
    ],
  });
  assert.deepEqual(deliverySteps(t), [
    { step: 'delivered', done: true },
    { step: 'reviewed', done: true },
    { step: 'on_target', done: false },
  ]);
  assert.equal(currentDeliveryStepIndex(t), 1);
});

test('full plan: five steps', () => {
  const t = task({
    id: 'a',
    title: 'a',
    status: 'IN_PROGRESS',
    delivery: [
      { step: 'delivered', done: true },
      { step: 'reviewed', done: true },
      { step: 'in_plan_branch', done: true },
      { step: 'in_pr', done: false },
      { step: 'on_target', done: false },
    ],
  });
  assert.equal(deliverySteps(t).length, 5);
  assert.equal(currentDeliveryStepIndex(t), 2);
});

test('current step index is the last done step', () => {
  const none = task({
    id: 'a', title: 'a', status: 'PENDING',
    delivery: [
      { step: 'delivered', done: false },
      { step: 'reviewed', done: false },
      { step: 'on_target', done: false },
    ],
  });
  assert.equal(currentDeliveryStepIndex(none), -1);

  const all = task({
    id: 'b', title: 'b', status: 'DONE',
    delivery: [
      { step: 'delivered', done: true },
      { step: 'reviewed', done: true },
      { step: 'on_target', done: true },
    ],
  });
  assert.equal(currentDeliveryStepIndex(all), 2);
});

test('unknown step names are ignored', () => {
  const t = task({
    id: 'a',
    title: 'a',
    status: 'DONE',
    delivery: [
      { step: 'delivered', done: true },
      // @ts-expect-error intentional unknown from an older/newer daemon
      { step: 'teleported', done: true },
      { step: 'on_target', done: false },
    ],
  });
  assert.deepEqual(deliverySteps(t), [
    { step: 'delivered', done: true },
    { step: 'on_target', done: false },
  ]);
  assert.equal(currentDeliveryStepIndex(t), 0);
});
