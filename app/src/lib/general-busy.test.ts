import assert from 'node:assert/strict';
import test from 'node:test';
import { draftAfterBusyRefusal, isGeneralBusyRefusal } from './general-busy';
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

test('the composer restores on both refusals: a send into an old chat and a new chat for a project', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const chat = readFileSync(join(process.cwd(), 'src', 'app', 'chat', 'chat-client.tsx'), 'utf8');
  // The spawn (new project chat) and the send path both raise the flag the catch restores from.
  assert.match(chat, /if \(isGeneralBusyRefusal\(body\)\) \{ generalBusy = true;/);
  assert.match(chat, /if \(isGeneralBusyRefusal\(refusal\)\) \{\s*generalBusy = true;/);
  assert.match(chat, /draftAfterBusyRefusal\(txt, imgs, files\)[\s\S]*?setPendingImages\(draft\.images\);\s*setPendingFiles\(draft\.files\)/);
});
