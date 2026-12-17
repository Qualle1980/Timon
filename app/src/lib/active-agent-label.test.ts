import assert from 'node:assert/strict';
import test from 'node:test';
import { activeAgentLabelKey } from './active-agent-label.js';

test('helpers after the turn say helpers are working', () => {
  assert.equal(
    activeAgentLabelKey({ state: 'thinking', helpers: 1, liveness: 'turn_done' }),
    'chatSurface.activeState.helpersWorking',
  );
  assert.equal(
    activeAgentLabelKey({ state: 'thinking', helpers: 1, liveness: 'working' }),
    'chatSurface.activeState.thinking',
    'the parent turn still owns the label while it runs',
  );
  assert.equal(
    activeAgentLabelKey({ state: 'idle', helpers: 0, liveness: 'turn_done' }),
    'chatSurface.activeState.idle',
  );
});
