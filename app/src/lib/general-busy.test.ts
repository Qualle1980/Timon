import assert from 'node:assert/strict';
import test from 'node:test';
import { busyElsewhereChat, draftAfterBusyRefusal, draftAfterUnstoredSend, isGeneralBusyRefusal, sendKey, sendOutcomeUnknown, textWithReturned } from './general-busy';
import { apiErrorMessage } from './api-error';

test('the refusal names the chat to stop, any other answer names none', () => {
  const body = { error: 'x', code: 'general_busy_elsewhere', mission_id: 'm1', title: 'Film' };
  assert.deepEqual(busyElsewhereChat(body), { missionId: 'm1', title: 'Film' });
  assert.deepEqual(busyElsewhereChat({ ...body, title: null }), { missionId: 'm1', title: null });
  assert.equal(busyElsewhereChat({ ...body, mission_id: undefined }), null);
  assert.equal(busyElsewhereChat({ ...body, code: 'slot_busy' }), null);
  assert.equal(busyElsewhereChat(null), null);
});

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

test('after the refusal the words, images, files and pasted blocks all come back', () => {
  const image = { id: 'i1', mediaType: 'image/png', base64: 'QUJD', previewUrl: 'blob:gone', size: 3 };
  const file = { id: 'f1', kind: 'file', name: 'plan.pdf', mediaType: 'application/pdf', base64: 'REVG', size: 3 };
  const pasted = { id: 'p1', kind: 'pasted', name: 'Pasted text', mediaType: 'text/plain', text: 'a long paste', size: 12 };
  const draft = draftAfterBusyRefusal('build it', [image], [file, pasted]);
  assert.equal(draft.input, 'build it');
  assert.deepEqual(draft.files, [file, pasted], 'the file and the pasted block');
  assert.equal(draft.images.length, 1);
  assert.equal(draft.images[0]!.base64, 'QUJD');
  assert.equal(draft.images[0]!.previewUrl, 'data:image/png;base64,QUJD', 'a thumbnail that still exists');
});

test('a turn that was not stored brings the answer target back with the draft', () => {
  const reply = { eventId: 3, role: 'agent' as const, excerpt: 'earlier' };
  const draft = draftAfterUnstoredSend('build it', [], [{ id: 'p1' }], reply);
  assert.equal(draft.input, 'build it');
  assert.deepEqual(draft.files, [{ id: 'p1' }]);
  assert.equal(draft.reply, reply);
});

test('the same message twice is one send, another message is its own', () => {
  const image = { base64: 'QUJD' };
  assert.equal(sendKey('hello', [image], [{ id: 'f' }]), sendKey('hello', [image], [{ id: 'f' }]));
  assert.notEqual(sendKey('hello', [], []), sendKey('hello there', [], []));
  assert.notEqual(sendKey('hello', [], []), sendKey('hello', [image], []));
  assert.notEqual(sendKey('', [], [{ id: 'f' }]), sendKey('', [], [{ id: 'g' }]));
});

test('a returning text never overwrites what was typed meanwhile', () => {
  assert.equal(textWithReturned('first', ''), 'first');
  assert.equal(textWithReturned('first', '  '), 'first');
  assert.equal(textWithReturned('first', 'second'), 'first\n\nsecond');
  assert.equal(textWithReturned('', 'second'), 'second');
});

test('every unstored send restores the draft, and a refusal during a turn is always queued', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const chat = readFileSync(join(process.cwd(), 'src', 'app', 'chat', 'chat-client.tsx'), 'utf8');
  assert.match(chat, /if \(!keepDraft && sendsInFlight\.current\.has\(wireKey\)\) return;\s*sendsInFlight\.current\.add\(wireKey\);/);
  assert.match(chat, /finally \{\s*sendsInFlight\.current\.delete\(wireKey\);/);
  assert.match(chat, /if \(!stored && !keepDraft\)/);
  assert.match(chat, /setInput\(\(now\) => textWithReturned\(draft\.input, now\)\)/);
  assert.match(chat, /unknown whether the steer was stored/);
  // A second "go on" typed on purpose, or a message into a turn TIMON started by itself, is queued.
  const refusal = chat.slice(chat.indexOf('if (res.status === 409) {'), chat.indexOf('if (res.status === 429) {'));
  assert.equal(refusal.match(/throw new Error/g)?.length, 1, 'only the busy General gives the message back');
  assert.match(refusal, /queuedTurns\.current = \[\.\.\.queuedTurns\.current, \{ txt, imgs, files, reply: replyTo \}\]/);
});

test('a dropped connection is an unknown outcome, a daemon refusal is not', () => {
  assert.equal(sendOutcomeUnknown(new TypeError('Failed to fetch')), true);
  assert.equal(sendOutcomeUnknown(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
  assert.equal(sendOutcomeUnknown(new Error('Spawn failed: 503')), false);
  assert.equal(sendOutcomeUnknown(null), false);
});
