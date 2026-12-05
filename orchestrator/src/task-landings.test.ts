/**
 * Landing rows for fenced tasks (P16d-5 Teil A). Each test names the wrong
 * variant it catches.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-task-landings-'));

const {
  openLanding,
  landingOf,
  submitResult,
  moveLanding,
  landingsToResume,
  landingHolds,
  dropHeldResult,
} = await import('./task-landings.js');

test('submitResult without openLanding returns null (Wrong: unfenced task enters the submission path)', () => {
  assert.equal(submitResult('task-never-opened', 'abc123'), null);
  assert.equal(landingOf('task-never-opened'), null);
});

test('moveLanding with the wrong from returns false and leaves the row unchanged (Wrong: two runs land the same task)', () => {
  openLanding({
    task_id: 'task-cas',
    mission_id: 'm1',
    slot: 'w1',
    base_branch: 'main',
    base_sha: 'base111',
  });
  const submitted = submitResult('task-cas', 'result222');
  assert.ok(submitted);
  assert.equal(submitted.state, 'result_submitted');
  assert.equal(submitted.result_sha, 'result222');

  // Wrong from: already result_submitted, not imported.
  assert.equal(moveLanding('task-cas', 'imported', 'landed', { landed_sha: 'result222' }), false);
  const still = landingOf('task-cas');
  assert.ok(still);
  assert.equal(still.state, 'result_submitted');
  assert.equal(still.landed_sha, null);
  assert.equal(still.result_sha, 'result222');

  assert.equal(moveLanding('task-cas', 'result_submitted', 'imported'), true);
  assert.equal(landingOf('task-cas')?.state, 'imported');
  assert.ok(landingsToResume().some((row) => row.task_id === 'task-cas' && row.state === 'imported'));
});

test('a landed task cannot be submitted again (Wrong: a second result reopens a landed task and lands over it)', () => {
  openLanding({ task_id: 'task-landed', mission_id: 'm-landed', slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) });
  submitResult('task-landed', 'b'.repeat(40));
  assert.equal(moveLanding('task-landed', 'result_submitted', 'landed', { landed_sha: 'b'.repeat(40) }), true);
  const after = submitResult('task-landed', 'c'.repeat(40));
  assert.equal(after?.state, 'landed');
  assert.equal(after?.result_sha, 'b'.repeat(40));
});

test("a submission from another mission writes nothing (Wrong: the row reopened by a new mission takes an old mission's sha)", () => {
  openLanding({ task_id: 'task-owner', mission_id: 'm-old', slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) });
  // The task moved on: its next mission reopened the row in its own slot.
  openLanding({ task_id: 'task-owner', mission_id: 'm-new', slot: 'w2', base_branch: 'main', base_sha: 'a'.repeat(40) });
  assert.equal(submitResult('task-owner', 'b'.repeat(40), 'm-old')?.result_sha, null);
  assert.equal(submitResult('task-owner', 'c'.repeat(40), 'm-new')?.result_sha, 'c'.repeat(40));
  assert.equal(landingOf('task-owner')?.slot, 'w2');
});

test('a new mission does not reopen a row holding a submitted result that has not landed (Wrong: App-Test 8, the re-dispatch erased the result)', () => {
  assert.equal(openLanding({ task_id: 'task-held', mission_id: 'm-first', slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) }), true);
  submitResult('task-held', 'b'.repeat(40), 'm-first');
  assert.equal(moveLanding('task-held', 'result_submitted', 'landing_failed', { reason: 'the task branch is checked out' }), true);
  assert.equal(openLanding({ task_id: 'task-held', mission_id: 'm-second', slot: 'w2', base_branch: 'main', base_sha: 'c'.repeat(40) }), false);
  const row = landingOf('task-held');
  assert.equal(row?.result_sha, 'b'.repeat(40));
  assert.equal(row?.mission_id, 'm-first');
  assert.equal(row?.slot, 'w1');
  assert.equal(row?.state, 'landing_failed');
  assert.equal(landingHolds('task-held'), true);
});

test('a dropped result lets the next mission reopen the row (Wrong: a person cannot send the task back for a new run)', () => {
  openLanding({ task_id: 'task-dropped', mission_id: 'm-first', slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) });
  submitResult('task-dropped', 'b'.repeat(40), 'm-first');
  assert.equal(dropHeldResult('task-dropped', 'sent back to Pending by a person'), true);
  assert.equal(landingHolds('task-dropped'), false);
  assert.equal(dropHeldResult('task-dropped', 'again'), false);
  assert.equal(openLanding({ task_id: 'task-dropped', mission_id: 'm-second', slot: 'w2', base_branch: 'main', base_sha: 'a'.repeat(40) }), true);
  assert.equal(landingOf('task-dropped')?.mission_id, 'm-second');
  assert.equal(landingOf('task-dropped')?.result_sha, null);
});

test('a landed row is reopened by the next mission as before (Wrong: a landed task can never run again)', () => {
  openLanding({ task_id: 'task-relanded', mission_id: 'm-first', slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) });
  submitResult('task-relanded', 'b'.repeat(40));
  moveLanding('task-relanded', 'result_submitted', 'landed', { landed_sha: 'b'.repeat(40) });
  assert.equal(openLanding({ task_id: 'task-relanded', mission_id: 'm-second', slot: 'w1', base_branch: 'main', base_sha: 'b'.repeat(40) }), true);
  assert.equal(landingOf('task-relanded')?.state, 'result_submitted');
  assert.equal(landingOf('task-relanded')?.result_sha, null);
});
