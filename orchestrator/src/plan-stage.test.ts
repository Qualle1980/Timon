/**
 * Every stage of a plan package, from hand-built chains (no database).
 *
 * `npm test -- src/plan-stage.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TaskRow } from './db.js';
import { MAX_REVIEW_ROUNDS, chainStage, planItemStage, planSummary, type StageLanding } from './plan-stage.js';

type T = Pick<TaskRow, 'id' | 'type' | 'status' | 'iteration' | 'created_at' | 'verification_root_id' | 'blocked_reason'
  | 'blocked_reason_code' | 'done_comment' | 'merged_commit_sha' | 'pipeline'>;

let clock = 0;
function task(over: Partial<T> & Pick<T, 'id' | 'type'>): T {
  clock += 1;
  return {
    status: 'PENDING', iteration: 1, created_at: clock, verification_root_id: null, blocked_reason: null,
    blocked_reason_code: null, done_comment: null, merged_commit_sha: null, pipeline: null, ...over,
  };
}

const open = { status: 'promoted', promoted_task_id: 'root', kind: 'code', drop_reason: null };
const PASS = 'verdict: pass\nchecks: npm test -> pass';
const FAIL = 'verdict: changes_requested\n{"suggested_fixes":"save the list"}';

test('a package never started is todo; a struck one is dropped with its reason', () => {
  assert.equal(planItemStage({ status: 'open', promoted_task_id: null, kind: 'code' }, null, []).stage, 'todo');
  const dropped = planItemStage({ status: 'done', promoted_task_id: null, kind: 'code', drop_reason: 'covered elsewhere' }, null, []);
  assert.equal(dropped.stage, 'dropped');
  assert.equal(dropped.reason, 'covered elsewhere');
});

test('the worker at work is in_progress, round 1 of the cap', () => {
  const root = task({ id: 'root', type: 'code', status: 'IN_PROGRESS' });
  const s = planItemStage(open, root, [root]);
  assert.deepEqual([s.stage, s.round, s.maxRounds], ['in_progress', 1, MAX_REVIEW_ROUNDS]);
});

test('code reported done with no review yet is review, never done', () => {
  const root = task({ id: 'root', type: 'code', status: 'DONE' });
  assert.equal(planItemStage(open, root, [root]).stage, 'review');
  const review = task({ id: 'r1', type: 'review', status: 'IN_PROGRESS', verification_root_id: 'root' });
  assert.equal(planItemStage(open, root, [root, review]).stage, 'review');
});

test('a failed review sends the package back to work: rework, round 2, waiting for the General', () => {
  const root = task({ id: 'root', type: 'code', status: 'DONE' });
  const review = task({ id: 'r1', type: 'review', status: 'DONE', verification_root_id: 'root', done_comment: FAIL });
  // Before the correction exists.
  assert.deepEqual([planItemStage(open, root, [root, review]).stage, planItemStage(open, root, [root, review]).round], ['rework', 2]);
  const fix = task({
    id: 'c2', type: 'code', status: 'BLOCKED', iteration: 2, verification_root_id: 'root',
    blocked_reason: 'waits', blocked_reason_code: '{"code":"review_findings_for_general","params":{}}',
  });
  const waiting = planItemStage(open, root, [root, review, fix]);
  assert.deepEqual([waiting.stage, waiting.round, waiting.waitingOn], ['rework', 2, 'general']);
  fix.status = 'IN_PROGRESS';
  const running = planItemStage(open, root, [root, review, fix]);
  assert.deepEqual([running.stage, running.waitingOn], ['rework', 'worker']);
  fix.status = 'DONE';
  assert.equal(planItemStage(open, root, [root, review, fix]).stage, 'review');
});

test('the second failed review is stuck', () => {
  const root = task({ id: 'root', type: 'code', status: 'DONE' });
  const r1 = task({ id: 'r1', type: 'review', status: 'DONE', verification_root_id: 'root', done_comment: FAIL });
  const c2 = task({ id: 'c2', type: 'code', status: 'DONE', iteration: 2, verification_root_id: 'root' });
  const r2 = task({
    id: 'r2', type: 'review', status: 'BLOCKED', iteration: 2, verification_root_id: 'root', done_comment: FAIL,
    blocked_reason: 'Verification loop: cap of 2 iterations reached',
  });
  const s = planItemStage(open, root, [root, r1, c2, r2]);
  assert.equal(s.stage, 'stuck');
  assert.match(s.reason ?? '', /cap of 2/);
});

test('a passed review waits for the merge (integrate); done only once the idea is closed', () => {
  const root = task({ id: 'root', type: 'code', status: 'DONE' });
  const review = task({ id: 'r1', type: 'review', status: 'DONE', verification_root_id: 'root', done_comment: PASS });
  assert.equal(planItemStage(open, root, [root, review]).stage, 'integrate');
  const merge = task({ id: 'm', type: 'merge', status: 'PENDING' });
  assert.equal(planItemStage(open, root, [root, review, merge]).stage, 'integrate');
  merge.status = 'DONE';
  merge.merged_commit_sha = 'a'.repeat(40);
  // Merged but the idea not closed yet (an integration branch, a closure a tick later).
  assert.equal(planItemStage(open, root, [root, review, merge]).stage, 'integrate');
  assert.equal(planItemStage({ ...open, status: 'done' }, root, [root, review, merge]).stage, 'done');
});

test('any other block is stuck with its reason', () => {
  const root = task({ id: 'root', type: 'code', status: 'BLOCKED', blocked_reason: 'stopped by the General' });
  const s = planItemStage(open, root, [root]);
  assert.equal(s.stage, 'stuck');
  assert.equal(s.reason, 'stopped by the General');
});

test('a failed landing is stuck, a held one still in progress', () => {
  const root = task({ id: 'root', type: 'code', status: 'IN_PROGRESS' });
  const failed = (): StageLanding => ({ state: 'landing_failed', reason: 'merge conflict', holds: false });
  assert.equal(planItemStage(open, root, [root], { landing: failed }).stage, 'stuck');
  const held = (): StageLanding => ({ state: 'result_submitted', reason: null, holds: true });
  assert.deepEqual(
    [planItemStage(open, root, [root], { landing: held }).stage, planItemStage(open, root, [root], { landing: held }).waitingOn],
    ['in_progress', 'landing'],
  );
});

test('a research package only knows todo, in_progress and done', () => {
  const item = { status: 'promoted', promoted_task_id: 'root', kind: 'research' };
  const root = task({ id: 'root', type: 'research', status: 'IN_PROGRESS' });
  const s = planItemStage(item, root, [root]);
  assert.deepEqual([s.stage, s.round], ['in_progress', null]);
  root.status = 'DONE';
  assert.equal(planItemStage({ ...item, status: 'done' }, root, [root]).stage, 'done');
});

test('an old chain without a plan gets the same stage from its tasks', () => {
  const root = task({ id: 'root', type: 'code', status: 'DONE' });
  assert.equal(chainStage(root, [root]).stage, 'review');
  const selfMerged = task({ id: 's', type: 'code', status: 'DONE', pipeline: 'code-self', merged_commit_sha: 'b'.repeat(40) });
  assert.equal(chainStage(selfMerged, [selfMerged]).stage, 'done');
});

test('the summary tells finished from settled', () => {
  assert.deepEqual(planSummary([{ stage: 'done' }, { stage: 'dropped' }]), { total: 2, done: 1, dropped: 1, stuck: 0, finished: true, settled: true });
  const s = planSummary([{ stage: 'done' }, { stage: 'stuck' }]);
  assert.deepEqual([s.finished, s.settled], [false, true]);
  assert.equal(planSummary([{ stage: 'done' }, { stage: 'review' }]).settled, false);
});
