/**
 * An opening conversation says "loading", never "no messages": the empty text is for a history
 * that was read and holds nothing.
 *
 * `npm test -- src/app/chat/history-notice.test.ts`
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { bindStatusAfterRun, bindStatusWhenKept, emptyNoticeFor } from './history-notice';

const base = { projectChatUnopened: false, freshStart: false };

test('while the history is read, the thread says loading, whatever else is armed', () => {
  assert.equal(emptyNoticeFor({ ...base, bind: 'loading' }), 'loading');
  assert.equal(emptyNoticeFor({ ...base, bind: 'loading', freshStart: true }), 'loading');
});

test('the empty text only appears once the history was read and is empty', () => {
  assert.equal(emptyNoticeFor({ ...base, bind: 'ready' }), 'missionEmpty');
  assert.equal(emptyNoticeFor({ ...base, bind: 'idle' }), 'missionEmpty');
});

test('a history that could not be read says so, neither loading forever nor empty', () => {
  assert.equal(emptyNoticeFor({ ...base, bind: 'failed' }), 'loadFailed');
});

test('a new conversation and an unopened project chat are not loading', () => {
  assert.equal(emptyNoticeFor({ ...base, bind: 'idle', freshStart: true }), 'newConversation');
  assert.equal(emptyNoticeFor({ ...base, bind: 'idle', projectChatUnopened: true }), 'projectUnopened');
});

test('the chat view uses it: loading is set when a bind starts, ends with ready or failed', () => {
  const chat = readFileSync(join(process.cwd(), 'src', 'app', 'chat', 'chat-client.tsx'), 'utf8');
  assert.match(chat, /emptyNoticeFor\(\{ bind: bindStatus,/);
  assert.match(chat, /i18n\('chatSurface\.historyLoading'\)/);
  assert.match(chat, /clearView\(\);\s*setBindStatus\('loading'\);/);
  assert.match(chat, /freshStart\.current = false;\s*setBindStatus\('ready'\);/);
  assert.match(chat, /setBindStatus\('failed'\)/);
  assert.match(chat, /useState<BindStatus>\(initialFresh \? 'idle' : 'loading'\)/);
  // A new conversation never shows as loading.
  assert.match(chat, /freshStart\.current = true;\s*setBindStatus\('idle'\);/);
});

test('a run that found nothing to bind never leaves the thread on loading', () => {
  assert.equal(bindStatusAfterRun('loading', false), 'idle');
  assert.equal(bindStatusAfterRun('loading', true), 'idle');
});

test('a run that bound keeps its own outcome; a failed read followed by a fresh start is just new', () => {
  assert.equal(bindStatusAfterRun('ready', false), 'ready');
  assert.equal(bindStatusAfterRun('failed', false), 'failed');
  assert.equal(bindStatusAfterRun('failed', true), 'idle');
  assert.equal(bindStatusAfterRun('idle', true), 'idle');
});

test('a run cancelled by one that keeps the conversation ends the loading it left', () => {
  assert.equal(bindStatusWhenKept('loading', true), 'ready');
  assert.equal(bindStatusWhenKept('loading', false), 'idle');
  assert.equal(bindStatusWhenKept('failed', true), 'failed');
  assert.equal(bindStatusWhenKept('ready', false), 'ready');
});

test('the bind effect ends every way out: finish, keep, already shown', () => {
  const chat = readFileSync(join(process.cwd(), 'src', 'app', 'chat', 'chat-client.tsx'), 'utf8');
  assert.match(chat, /setBindStatus\(\(s\) => bindStatusAfterRun\(s, freshStart\.current\)\)/);
  assert.match(chat, /setBindStatus\(\(s\) => bindStatusWhenKept\(s, activeMissionId\.current !== null\)\)/);
  assert.match(chat, /activeMissionId\.current === missionParam\) \{\s*setBindStatus\('ready'\)/);
  // An old bind never writes the status of the newer one: failing is guarded by its generation.
  assert.match(chat, /if \(bindGeneration\.current === mine\) setBindStatus\('failed'\)/);
});
