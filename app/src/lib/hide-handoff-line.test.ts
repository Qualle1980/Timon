import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hideTrailingHandoffBlocks,
  hideTrailingHandoffLine,
  isHandoffMarkerLine,
} from './hide-handoff-line';

test('isHandoffMarkerLine matches HANDOFF: path only', () => {
  assert.equal(isHandoffMarkerLine('HANDOFF: W:\\wg\\handoff\\notes.md'), true);
  assert.equal(isHandoffMarkerLine('HANDOFF: /tmp/h.md'), true);
  assert.equal(isHandoffMarkerLine('  HANDOFF: x  '), true);
  assert.equal(isHandoffMarkerLine('HANDOFF:'), false);
  assert.equal(isHandoffMarkerLine('HANDOFF: '), false);
  assert.equal(isHandoffMarkerLine('See HANDOFF: path mid line'), false);
  assert.equal(isHandoffMarkerLine('done'), false);
});

test('hideTrailingHandoffLine drops only the last non-empty HANDOFF line', () => {
  assert.equal(
    hideTrailingHandoffLine('Answer here.\n\nHANDOFF: W:\\wg\\handoff\\a.md\n'),
    'Answer here.',
  );
  assert.equal(
    hideTrailingHandoffLine('Keep going.\nHANDOFF: /tmp/h.md'),
    'Keep going.',
  );
  // A HANDOFF line that is not last stays.
  assert.equal(
    hideTrailingHandoffLine('HANDOFF: /early.md\nThen more text.'),
    'HANDOFF: /early.md\nThen more text.',
  );
  assert.equal(hideTrailingHandoffLine('No marker.'), 'No marker.');
  assert.equal(hideTrailingHandoffLine('HANDOFF: /only.md'), '');
});

test('hideTrailingHandoffBlocks strips the last block only', () => {
  assert.deepEqual(
    hideTrailingHandoffBlocks(['First block.', 'Second.\nHANDOFF: /tmp/h.md']),
    ['First block.', 'Second.'],
  );
  assert.deepEqual(
    hideTrailingHandoffBlocks(['HANDOFF: /tmp/h.md']),
    [],
  );
  const untouched = ['Hello', 'World'];
  assert.deepEqual(hideTrailingHandoffBlocks(untouched), untouched);
});
