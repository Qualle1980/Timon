import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENERAL_CONTEXT_WINDOW_SETTING, freshSessionKickoff, generalContextWindowEnv, generalContextWindowTokens,
  handoffPathOf, isAutoCompactBoundary, isClaudeBackend,
} from './general-context-window.js';
import { resolve } from './settings.js';

test('the setting exists with the default the maintainers run with, and the CLI bounds', () => {
  const def = resolve(GENERAL_CONTEXT_WINDOW_SETTING)?.def;
  assert.ok(def, 'setting registered');
  assert.equal(def.default, 400_000);
  assert.equal(def.min, 100_000);
  assert.equal(def.max, 1_000_000);
  assert.equal(generalContextWindowTokens(), 400_000);
});

test('the window is clamped to what the CLI accepts, whatever env or config wrote', () => {
  assert.equal(generalContextWindowTokens(() => 50_000), 100_000);
  assert.equal(generalContextWindowTokens(() => 5_000_000), 1_000_000);
  assert.equal(generalContextWindowTokens(() => 250_000.4), 250_000);
  assert.equal(generalContextWindowTokens(() => Number.NaN), 400_000);
  assert.equal(generalContextWindowTokens(() => { throw new Error('registry down'); }), 400_000);
});

test('only a General turn on the Claude CLI gets the auto-compact window', () => {
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude', general: true, window: 400_000 }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' });
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude@work', general: true, window: 200_000 }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' });
  // A worker's context ends with its mission; another CLI does not read the variable.
  assert.deepEqual(generalContextWindowEnv({ backend: 'claude', general: false, window: 400_000 }), {});
  assert.deepEqual(generalContextWindowEnv({ backend: 'codex', general: true, window: 400_000 }), {});
  assert.equal(isClaudeBackend('claude'), true);
  assert.equal(isClaudeBackend('grok'), false);
});

test('only an automatic compaction asks for a fresh session, not a person\'s /compact', () => {
  const boundary = (trigger: string) => ({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: 367_065 } });
  assert.equal(isAutoCompactBoundary('system', boundary('auto')), true);
  assert.equal(isAutoCompactBoundary('system', boundary('manual')), false);
  assert.equal(isAutoCompactBoundary('assistant', boundary('auto')), false);
  assert.equal(isAutoCompactBoundary('system', { subtype: 'init' }), false);
  assert.equal(isAutoCompactBoundary('system', { subtype: 'compact_boundary' }), false);
  assert.equal(isAutoCompactBoundary('system', null), false);
});

test('the handoff named in the answer is found, whatever the language around it, the last one winning', () => {
  assert.equal(handoffPathOf('Done.\nHANDOFF: W:\\wg\\handoff\\2026-12-05-1730.md'), 'W:\\wg\\handoff\\2026-12-05-1730.md');
  assert.equal(handoffPathOf('All noted.\nhandoff: `W:\\wg\\handoff\\a.md`\n'), 'W:\\wg\\handoff\\a.md');
  assert.equal(handoffPathOf('**HANDOFF:** ignored\nHANDOFF: /tmp/first.md\nHANDOFF: /tmp/second.md'), '/tmp/second.md');
  assert.equal(handoffPathOf('No handoff line here; HANDOFF: inside a sentence does not count.'), null);
  assert.equal(handoffPathOf(''), null);
  assert.equal(handoffPathOf(null), null);
});

test('the first message of the fresh session points to the handoff before anything else', () => {
  const named = freshSessionKickoff('W:\\wg\\handoff\\a.md');
  assert.match(named, /fresh session/);
  assert.match(named, /Read your handoff first: W:\\wg\\handoff\\a\.md/);
  assert.match(freshSessionKickoff(null), /newest handoff/);
});
