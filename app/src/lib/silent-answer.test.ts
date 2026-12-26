import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isQuietNote, isSilentPayload, visibleStreamText } from './silent-answer.js';
import { answerFromEvents } from './general-view.js';

const answer = (text: string, extra: Record<string, unknown> = {}) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] }, ...extra });

test('only an answer the daemon marked is silent', () => {
  assert.equal(isSilentPayload(answer('NO_UPDATE', { timon_silent: true })), true);
  assert.equal(isSilentPayload(answer('NO_UPDATE')), false, 'another agent may say the word: it is shown');
  assert.equal(isSilentPayload(null), false);
});

test('only a note Timon marked quiet draws no bubble', () => {
  const note = (origin?: object) => ({ type: 'user', message: { content: 'Helper still running' }, ...(origin ? { origin } : {}) });
  assert.equal(isQuietNote(note({ kind: 'system', from: 'orchestrator', quiet: true })), true);
  assert.equal(isQuietNote(note({ kind: 'system', from: 'orchestrator' })), false);
  assert.equal(isQuietNote(note()), false, 'what the person typed is always shown');
});

test('the word being typed is not previewed; other text is', () => {
  for (const partial of ['N', 'NO_UP', 'NO_UPDATE', 'NO_UPDATE\n']) assert.equal(visibleStreamText(partial), '', partial);
  assert.equal(visibleStreamText('NO_UPDATE, but the build failed'), 'NO_UPDATE, but the build failed');
  assert.equal(visibleStreamText('No, not yet'), 'No, not yet');
  assert.equal(visibleStreamText(''), '');
});

test('the General\'s answer to a turn skips the quiet ending, also after a reload', () => {
  const silent = { id: 2, type: 'assistant', payload: answer('NO_UPDATE', { timon_silent: true }) };
  const done = { id: 3, type: 'result', payload: { result: 'NO_UPDATE' } };
  assert.equal(answerFromEvents([silent, done], 1, null), null);
  assert.equal(answerFromEvents([{ id: 1, type: 'assistant', payload: answer('The build is green.') }, silent, done], 0, null), 'The build is green.');
});
