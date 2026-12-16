import assert from 'node:assert/strict';
import test from 'node:test';
import { isGeneralBusyRefusal } from './general-busy';
import { apiErrorMessage } from './api-error';

test('only the daemon\'s general_busy_elsewhere code is the busy refusal', () => {
  assert.equal(isGeneralBusyRefusal({ error: 'x', code: 'general_busy_elsewhere', params: { title: 'T', named: 'yes' } }), true);
  assert.equal(isGeneralBusyRefusal({ code: 'turn_in_progress' }), false);
  assert.equal(isGeneralBusyRefusal(null), false);
  assert.equal(isGeneralBusyRefusal('general_busy_elsewhere'), false);
});

test('the refusal reads in words, with the title of the chat the General works in', () => {
  const message = apiErrorMessage({ error: 'x', code: 'general_busy_elsewhere', params: { title: 'Taschenrechner', named: 'yes' } });
  assert.match(message, /Taschenrechner/);
  assert.doesNotMatch(message, /\{title\}|general_busy_elsewhere/);
  const unnamed = apiErrorMessage({ error: 'x', code: 'general_busy_elsewhere', params: { title: '', named: 'no' } });
  assert.doesNotMatch(unnamed, /\(""\)|\{/);
});
