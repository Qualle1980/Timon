/**
 * Which voice carries the conversation: Gemini Live by default, GPT-Live only
 * when its own setting selects it; nothing when the chosen one cannot run.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { pickVoiceProvider } from './voice-provider';

const ready = { enabled: true, hasKey: true, secretName: 'K', model: 'm' };
const off = { ...ready, enabled: false };

test('Gemini is the default voice', () => {
  assert.equal(pickVoiceProvider(ready, { ...ready, preferred: false }), 'gemini');
  assert.equal(pickVoiceProvider(ready, null), 'gemini');
});

test('GPT-Live runs only when selected, and then only if it can', () => {
  assert.equal(pickVoiceProvider(ready, { ...ready, preferred: true }), 'gpt-live');
  assert.equal(pickVoiceProvider(off, { ...ready, preferred: false }), null, 'not selected: never a silent fallback to OpenAI');
  assert.equal(pickVoiceProvider(ready, { ...off, preferred: true }), null);
  assert.equal(pickVoiceProvider({ ...ready, hasKey: false }, null), null);
  assert.equal(pickVoiceProvider(null, null), null);
});
