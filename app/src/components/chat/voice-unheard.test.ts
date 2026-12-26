/**
 * A spoken answer that was not heard is never silent: a line and a button, and
 * the chat shows them for a refused playback as for a session that dropped.
 *
 * `npm test -- src/components/chat/voice-unheard.test.ts`
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { VoiceUnheard } from './voice-unheard';

// The components of this tree rely on the automatic JSX runtime; the test runner compiles classic.
Object.defineProperty(globalThis, 'React', { value: React, configurable: true, writable: true });

const source = (...parts: string[]): string => readFileSync(join(process.cwd(), 'src', ...parts), 'utf8');

test('says that the answer was not read aloud and offers to play it', () => {
  const html = renderToStaticMarkup(createElement(VoiceUnheard, { text: 'Fertig.', onClose: () => {} }));
  assert.match(html, /role="status"/);
  assert.match(html, /The answer was not read aloud\./);
  assert.match(html, /Play the answer/);
});

test('the chat shows it, and keeps an answer a dropped session still owed', () => {
  const chat = source('app', 'chat', 'chat-client.tsx');
  assert.match(chat, /<VoiceUnheard text=\{gptLive\.unheard\}/);
  assert.match(chat, /if \(gptLiveState !== 'live'\) setGptLiveUnheard\(text\);/);
  // A stop on purpose owes nothing: otherwise the next turn of another thread would offer it.
  assert.match(chat, /gptLiveStopRef\.current = \(\) => \{\s*liveDelegations\.current = \[\];/);
});

test('the hook takes the report of the voice session', () => {
  assert.match(source('lib', 'gpt-live', 'use-gpt-live.ts'), /case 'session\.speech\.unheard':\s*if \(typeof event\.text === 'string'\) setUnheard/);
  assert.match(source('lib', 'gpt-live', 'gemini-transport.ts'), /audible: \(\) => this\.out\?\.state === 'running'/);
});
