import assert from 'node:assert/strict';
import test from 'node:test';
import { layoutWhileUnknown } from './keep-workspace-layout.js';

test('the same workspace key keeps its last board while the row is unknown', () => {
  const board = [{ id: 'chat' }];
  const top = [{ id: 'top' }];
  assert.deepEqual(
    layoutWhileUnknown({ key: 'v2.home', lastBoard: { key: 'v2.home', layout: board }, lastTopbar: top }),
    board,
  );
});

test('another key keeps only the top bar, never another board as current', () => {
  const board = [{ id: 'chat' }];
  const top = [{ id: 'top' }];
  assert.deepEqual(
    layoutWhileUnknown({ key: 'v2.other', lastBoard: { key: 'v2.home', layout: board }, lastTopbar: top }),
    top,
  );
  assert.deepEqual(
    layoutWhileUnknown({ key: null, lastBoard: { key: 'v2.home', layout: board }, lastTopbar: top }),
    top,
  );
});
