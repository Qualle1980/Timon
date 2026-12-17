/**
 * Which memory rule proposals stay a card in "Needs you" once the evening adviser is set up.
 * `npm test -- src/lib/adviser-view.test.ts`
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitByAdviser, type AdviserRead } from './adviser-view';

const proposals = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];

test('what the adviser still looks at is counted, never a card; what it handed over and what is not its own stay cards', () => {
  const read: AdviserRead = { configured: true, proposals: { 1: 'waiting', 2: 'ask', 3: 'waiting' } };
  const { shown, waiting } = splitByAdviser(proposals, read);
  assert.deepEqual(shown.map((p) => p.id), [2, 4], 'the handed-over one, and the one of an agent');
  assert.equal(waiting, 2);
});

test('with no adviser, an unreadable answer or one that is not set up, every proposal is a card as before', () => {
  const all = proposals.map((p) => p.id);
  assert.deepEqual(splitByAdviser(proposals, null).shown.map((p) => p.id), all);
  assert.deepEqual(splitByAdviser(proposals, { configured: false, proposals: { 1: 'waiting' } }).shown.map((p) => p.id), all);
  assert.equal(splitByAdviser(proposals, null).waiting, 0);
});
