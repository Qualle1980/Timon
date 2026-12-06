import assert from 'node:assert/strict';
import test from 'node:test';
import { preferStopReason, stopReasonKey, stopReasonText } from './stop-reason';

test('known General and person stop phrases map to locale keys', () => {
  assert.equal(stopReasonKey('stopped by the General'), 'missionStop.byGeneral');
  assert.equal(stopReasonKey('stopped by the person'), 'missionStop.byPerson');
  assert.equal(stopReasonKey('  stopped by the General  '), 'missionStop.byGeneral');
  assert.equal(stopReasonKey('process killed'), null);
  assert.equal(stopReasonKey('mission stopped by hand — the work is not replayed'), null);
  assert.equal(stopReasonKey(null), null);
});

test('stopReasonText never says killed for a General stop', () => {
  const text = stopReasonText('stopped by the General');
  assert.ok(text);
  assert.ok(!/kill/i.test(text));
  assert.match(text, /General/i);
});

test('preferStopReason keeps a coded body when the English is not a stop phrase', () => {
  assert.equal(preferStopReason('something else', 'coded body'), 'coded body');
  const preferred = preferStopReason('stopped by the person', 'Mission interrupted: process killed');
  assert.ok(preferred);
  assert.ok(!/kill/i.test(preferred));
});
