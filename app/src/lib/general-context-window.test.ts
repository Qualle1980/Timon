import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENERAL_CONTEXT_WINDOW_SETTING, generalContextWindowOf, isGeneralChat, parseGeneralContextWindow,
} from './general-context-window';

test('only the install\'s orchestrator on the Claude CLI has the General\'s limit', () => {
  assert.equal(isGeneralChat({ role: 'orchestrator', project: null }, 'claude'), true);
  assert.equal(isGeneralChat({ role: 'orchestrator' }, 'claude@work'), true);
  assert.equal(isGeneralChat({ role: 'orchestrator', project: 'shop' }, 'claude'), false);
  assert.equal(isGeneralChat({ role: 'coder' }, 'claude'), false);
  assert.equal(isGeneralChat({ role: 'orchestrator' }, 'codex'), false);
  assert.equal(isGeneralChat({}, 'claude'), false);
});

test('a limit is typed as in the provider settings, within what the CLI accepts', () => {
  assert.equal(parseGeneralContextWindow('400k'), 400_000);
  assert.equal(parseGeneralContextWindow('1M'), 1_000_000);
  assert.equal(parseGeneralContextWindow('250 000'), 250_000);
  assert.equal(parseGeneralContextWindow('99k'), undefined);
  assert.equal(parseGeneralContextWindow('1.5M'), undefined);
  assert.equal(parseGeneralContextWindow(''), undefined);
  assert.equal(parseGeneralContextWindow('lots'), undefined);
});

test('the limit is read from the settings answer, and nothing else passes for it', () => {
  const body = (value: unknown) => ({ settings: [{ key: 'OTHER', value: 5 }, { key: GENERAL_CONTEXT_WINDOW_SETTING, value }] });
  assert.equal(generalContextWindowOf(body(400_000)), 400_000);
  assert.equal(generalContextWindowOf(body('400000')), null);
  assert.equal(generalContextWindowOf({ settings: [] }), null);
  assert.equal(generalContextWindowOf(null), null);
  assert.equal(generalContextWindowOf({ error: 'forbidden' }), null);
});
