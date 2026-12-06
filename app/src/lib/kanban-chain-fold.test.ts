import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chainSteps,
  foldedTaskIds,
  showsIntegrateHint,
  showsReworkBadge,
} from './kanban-chain-fold';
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

test('without chain_stage nothing folds (old daemon fallback)', () => {
  const tasks = [
    task({ id: 'code', title: 'Work', status: 'DONE', series_id: 's1' }),
    task({ id: 'rev', title: 'Review', status: 'IN_PROGRESS', type: 'review', series_id: 's1' }),
  ];
  assert.equal(foldedTaskIds(tasks).size, 0);
});

test('review and merge of a staged series fold into the root', () => {
  const tasks = [
    task({
      id: 'root', title: 'Work', status: 'DONE', series_id: 's1', chain_stage: 'review',
      dependents: [{ id: 'rev', kind: 'chain' }, { id: 'merge', kind: 'chain' }],
    }),
    task({ id: 'rev', title: 'Review', status: 'IN_PROGRESS', type: 'review', series_id: 's1' }),
    task({ id: 'merge', title: 'Merge', status: 'PENDING', type: 'merge', series_id: 's1' }),
    task({ id: 'other', title: 'Alone', status: 'PENDING' }),
  ];
  const folded = foldedTaskIds(tasks);
  assert.ok(folded.has('rev'));
  assert.ok(folded.has('merge'));
  assert.ok(!folded.has('root'));
  assert.ok(!folded.has('other'));
});

test('iter:2 code cards fold into the root', () => {
  const tasks = [
    task({ id: 'root', title: 'Work', status: 'DONE', series_id: 's1', chain_stage: 'rework', round: 2, max_rounds: 2 }),
    task({ id: 'fix', title: '[iter:2] Work', status: 'BLOCKED', series_id: 's1', iteration: 2 }),
  ];
  assert.ok(foldedTaskIds(tasks).has('fix'));
});

test('chainSteps for review: code done, review running', () => {
  const root = task({ id: 'root', title: 'Work', status: 'DONE', chain_stage: 'review' });
  assert.deepEqual(chainSteps(root), [
    { kind: 'code', state: 'done' },
    { kind: 'review', state: 'running' },
    { kind: 'integrate', state: 'pending' },
  ]);
});

test('chainSteps for rework marks the failed review and round', () => {
  const root = task({
    id: 'root', title: 'Work', status: 'DONE', chain_stage: 'rework', round: 2, max_rounds: 2,
    series_id: 's1',
  });
  const fix = task({ id: 'fix', title: '[iter:2]', status: 'BLOCKED', series_id: 's1', iteration: 2 });
  const steps = chainSteps(root, new Map([['root', root], ['fix', fix]]));
  assert.deepEqual(steps, [
    { kind: 'code', state: 'done' },
    { kind: 'review', state: 'failed' },
    { kind: 'rework', state: 'waiting', detail: '2/2' },
    { kind: 'integrate', state: 'pending' },
  ]);
  assert.equal(showsReworkBadge(root), true);
});

test('integrate hint only for integrate stage', () => {
  assert.equal(showsIntegrateHint(task({ id: 'a', title: 'a', status: 'DONE', chain_stage: 'integrate' })), true);
  assert.equal(showsIntegrateHint(task({ id: 'b', title: 'b', status: 'DONE', chain_stage: 'review' })), false);
});
