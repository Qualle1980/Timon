/** P16a: which missions must never fall back to an unfenced launch. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAutonomousMission, isUnattendedLaunch } from './mission-autonomy.js';

test('workflow and system missions are unattended launches (wrong: workflow ran unfenced after a wrap failure)', () => {
  for (const ch of ['workflow', 'system', 'dispatcher', 'agent']) {
    assert.equal(isUnattendedLaunch({ source_channel: ch, task_id: null }), true, ch);
  }
  assert.equal(isUnattendedLaunch({ source_channel: null, task_id: 't1' }), true);
});

test('chat stays attended; idle-reap rule unchanged for workflow (wrong: reap scope widened)', () => {
  assert.equal(isUnattendedLaunch({ source_channel: 'web', task_id: null }), false);
  assert.equal(isUnattendedLaunch({ source_channel: null, task_id: null }), false);
  assert.equal(isAutonomousMission({ source_channel: 'workflow', task_id: null }), false);
});
