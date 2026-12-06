import assert from 'node:assert/strict';
import test from 'node:test';
import { boardColumnFor, columnStatus, groupByColumn } from './kanban-columns';

test('known statuses keep their own column', () => {
  const byCol = groupByColumn([
    { id: 'p', status: 'PENDING' },
    { id: 'i', status: 'IN_PROGRESS' },
    { id: 'd', status: 'DONE' },
    { id: 'b', status: 'BLOCKED' },
  ]);
  assert.deepEqual(byCol.PENDING.map((t) => t.id), ['p']);
  assert.deepEqual(byCol.IN_PROGRESS.map((t) => t.id), ['i']);
  assert.deepEqual(byCol.DONE.map((t) => t.id), ['d']);
  assert.deepEqual(byCol.BLOCKED.map((t) => t.id), ['b']);
  assert.deepEqual(byCol.REVIEW, []);
});

test('TIM-0101: an unknown status such as CANCELLED does not throw and joins DONE', () => {
  const tasks = [
    { id: 'r', status: 'CANCELLED' },
    { id: 'x', status: 'whatever' },
    { id: 'p', status: 'PENDING' },
  ];
  let byCol: ReturnType<typeof groupByColumn<(typeof tasks)[number]>> | undefined;
  assert.doesNotThrow(() => { byCol = groupByColumn(tasks); });
  assert.deepEqual(byCol?.DONE.map((t) => t.id), ['r', 'x']);
  assert.deepEqual(byCol?.PENDING.map((t) => t.id), ['p']);
  assert.equal(byCol?.BLOCKED.length, 0);
  assert.equal(columnStatus('CANCELLED'), 'DONE');
});

test('chain_stage review keeps finished code out of Done', () => {
  const byCol = groupByColumn([
    { id: 'root', status: 'DONE', chain_stage: 'review' as const },
  ]);
  assert.deepEqual(byCol.REVIEW.map((t) => t.id), ['root']);
  assert.deepEqual(byCol.DONE, []);
});

test('chain_stage rework returns the card to In progress', () => {
  assert.equal(boardColumnFor({ status: 'DONE', chain_stage: 'rework' }), 'IN_PROGRESS');
});

test('chain_stage integrate sits in Review', () => {
  assert.equal(boardColumnFor({ status: 'DONE', chain_stage: 'integrate' }), 'REVIEW');
});

test('chain_stage stuck joins Blocked', () => {
  assert.equal(boardColumnFor({ status: 'DONE', chain_stage: 'stuck' }), 'BLOCKED');
});

test('fallback without chain_stage matches the status-only board', () => {
  const tasks = [
    { id: 'p', status: 'PENDING' },
    { id: 'i', status: 'IN_PROGRESS' },
    { id: 'd', status: 'DONE' },
    { id: 'b', status: 'BLOCKED' },
  ];
  const byCol = groupByColumn(tasks);
  assert.deepEqual(byCol.PENDING.map((t) => t.id), ['p']);
  assert.deepEqual(byCol.IN_PROGRESS.map((t) => t.id), ['i']);
  assert.deepEqual(byCol.DONE.map((t) => t.id), ['d']);
  assert.deepEqual(byCol.BLOCKED.map((t) => t.id), ['b']);
  assert.equal(byCol.REVIEW.length, 0);
});
