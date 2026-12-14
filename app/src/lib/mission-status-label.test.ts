import assert from 'node:assert/strict';
import test from 'node:test';
import { missionStatusLabel } from './mission-status-label';

test('a known mission status is read through the missions page labels', () => {
  assert.notEqual(missionStatusLabel('terminated'), '');
  assert.equal(missionStatusLabel('completed'), missionStatusLabel('done'));
  assert.equal(missionStatusLabel('error'), missionStatusLabel('failed'));
  assert.equal(missionStatusLabel('killed'), missionStatusLabel('failed'));
});

test('an unknown status is shown as it is', () => {
  assert.equal(missionStatusLabel('paused_by_plugin'), 'paused_by_plugin');
});
