import assert from 'node:assert/strict';
import test from 'node:test';
import { activeAgentStripState } from './active-agent-state.js';

test('helpers keep the strip working after the turn ends', () => {
  assert.equal(activeAgentStripState({ hasPending: false, turnActive: false, helpers: 0 }), 'idle');
  assert.equal(activeAgentStripState({ hasPending: false, turnActive: true, helpers: 0 }), 'thinking');
  assert.equal(activeAgentStripState({ hasPending: false, turnActive: false, helpers: 2 }), 'thinking');
  assert.equal(activeAgentStripState({ hasPending: true, turnActive: false, helpers: 2 }), 'needs_action');
});

test('ended helpers (count 0) do not leave the strip working', () => {
  assert.equal(activeAgentStripState({ hasPending: false, turnActive: false, helpers: 0 }), 'idle');
});
