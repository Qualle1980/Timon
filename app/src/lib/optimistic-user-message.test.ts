import assert from 'node:assert/strict';
import test from 'node:test';
import {
  absorbOptimisticUserMessage,
  dropOptimisticUserMessage,
  optimisticUserMatches,
} from './optimistic-user-message';

test('optimisticUserMatches compares trimmed text of the pending turn', () => {
  assert.equal(optimisticUserMatches({ id: 'o1', text: 'Hello' }, 'Hello'), true);
  assert.equal(optimisticUserMatches({ id: 'o1', text: 'Hello' }, ' Hello '), true);
  assert.equal(optimisticUserMatches({ id: 'o1', text: 'Hello' }, 'context\n\nHello'), true);
  assert.equal(optimisticUserMatches({ id: 'o1', text: 'Hello' }, 'Hi'), false);
  assert.equal(optimisticUserMatches(null, 'Hello'), false);
  assert.equal(optimisticUserMatches({ id: 'o1', text: '  ' }, '  '), false);
});

test('absorbOptimisticUserMessage replaces the pending bubble without a duplicate (L7-6)', () => {
  const pending = { id: 'opt-1', text: 'First message' };
  const messages = [
    { id: 'a1', role: 'agent' as const },
    { id: 'opt-1', role: 'user' as const },
  ];
  const replacement = { id: 'ev-9', role: 'user' as const };
  const result = absorbOptimisticUserMessage(messages, pending, 'First message', replacement);
  assert.equal(result.absorbed, true);
  assert.deepEqual(result.messages, [
    { id: 'a1', role: 'agent' },
    { id: 'ev-9', role: 'user' },
  ]);
});

test('absorbOptimisticUserMessage appends when the pending turn does not match', () => {
  const pending = { id: 'opt-1', text: 'First message' };
  const messages = [{ id: 'opt-1', role: 'user' as const }];
  const replacement = { id: 'ev-9', role: 'user' as const };
  const result = absorbOptimisticUserMessage(messages, pending, 'Other', replacement);
  assert.equal(result.absorbed, false);
  assert.deepEqual(result.messages, [
    { id: 'opt-1', role: 'user' },
    { id: 'ev-9', role: 'user' },
  ]);
});

test('dropOptimisticUserMessage removes a failed optimistic send', () => {
  const pending = { id: 'opt-1', text: 'Hi' };
  assert.deepEqual(
    dropOptimisticUserMessage([{ id: 'opt-1' }, { id: 'n1' }], pending),
    [{ id: 'n1' }],
  );
  assert.deepEqual(dropOptimisticUserMessage([{ id: 'n1' }], null), [{ id: 'n1' }]);
});
