/**
 * U03a (upstream issue #193): a status change sent without a comment keeps the
 * task's `done_comment`.
 *
 * Before, `updateTaskStatus` always wrote `opts.doneComment ?? null`: the review
 * cap blocking a chain's root (blockedReason, no comment) emptied the author's
 * first-round handoff. A fresh attempt (PENDING, IN_PROGRESS) still starts
 * without the old report, so no stale verdict or merge sha is read from it.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbApi } from './db.js';

function doneTask(comment: string): string {
  const id = randomUUID();
  dbApi.createTask(id, 'kept comment', 'p.coder', { type: 'code' });
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: comment });
  return id;
}

test('blocking a DONE task without a comment keeps its report (wrong variant: `opts.doneComment ?? null` empties it)', () => {
  const id = doneTask('first-round handoff');
  dbApi.updateTaskStatus(id, 'BLOCKED', { blockedReason: 'review cap reached' });
  const row = dbApi.getTask(id)!;
  assert.equal(row.status, 'BLOCKED');
  assert.equal(row.done_comment, 'first-round handoff');
});

test('an explicit null still clears the report (wrong variant: absent and null treated alike as keep)', () => {
  const id = doneTask('to be cleared');
  dbApi.updateTaskStatus(id, 'BLOCKED', { blockedReason: 'x', doneComment: null });
  assert.equal(dbApi.getTask(id)!.done_comment, null);
});

test('a fresh attempt starts without the old report (wrong variant: keep it on requeue, a stale verdict is read)', () => {
  for (const status of ['PENDING', 'IN_PROGRESS'] as const) {
    const id = doneTask('old attempt');
    dbApi.updateTaskStatus(id, status);
    assert.equal(dbApi.getTask(id)!.done_comment, null, status);
  }
});

test('a new comment replaces the old one (wrong variant: the old report wins)', () => {
  const id = doneTask('old');
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'new' });
  assert.equal(dbApi.getTask(id)!.done_comment, 'new');
});
