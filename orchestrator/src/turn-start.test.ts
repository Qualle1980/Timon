/**
 * `currentTurnStart` (`turn-start.ts`): the clock a running time is counted from.
 *
 * `npm test -- src/turn-start.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentTurnStart } from './turn-start.js';

test('a running turn gives its own start, however old the chat is', () => {
  assert.equal(currentTurnStart({ turnActive: true, turnSince: 123 }), 123);
});

test('no running turn gives null: between turns the idle time is not a running time', () => {
  assert.equal(currentTurnStart({ turnActive: false, turnSince: 123 }), null);
});

test('no live process (restart, ended mission) gives null, never a guess', () => {
  assert.equal(currentTurnStart(null), null);
  assert.equal(currentTurnStart(undefined), null);
  assert.equal(currentTurnStart({ turnActive: true, turnSince: Number.NaN }), null);
});
