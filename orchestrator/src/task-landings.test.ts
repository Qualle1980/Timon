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
