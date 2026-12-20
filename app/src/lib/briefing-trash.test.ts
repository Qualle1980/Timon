import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyTrashResults, trashablePath } from './briefing-trash.js';

test('only an item with a real stored path can be moved; a name is never turned into a path', () => {
  assert.equal(trashablePath({ type: 'workday_to_delete', name: 'a.csv', path: 'D:\\w\\a.csv' }), 'D:\\w\\a.csv');
  assert.equal(trashablePath({ type: 'workday_to_delete', name: 'a.csv', path: '/w/a.csv' }), '/w/a.csv');
  assert.equal(trashablePath({ type: 'workday_to_delete', name: 'D:\\w\\a.csv' }), null);
  assert.equal(trashablePath({ type: 'workday_to_delete', name: 'a.csv', path: 'a.csv' }), null);
  assert.equal(trashablePath({ type: 'workday_to_delete', name: 'a.csv', path: '' }), null);
});

test('every requested path is moved, or carries the reason it stayed', () => {
  const out = applyTrashResults(['D:\\a', 'D:\\b', 'D:\\c', 'D:\\d', 'D:\\e'], {
    results: [
      { path: 'D:\\a', outcome: 'trashed' },
      { path: 'D:\\b', outcome: 'refused', detail: 'it is a project' },
      { path: 'D:\\c', outcome: 'changed', detail: 'size differs' },
      { path: 'D:\\d', outcome: 'failed', detail: 'still there' },
    ],
  });
  assert.deepEqual(out.moved, ['D:\\a']);
  assert.deepEqual(out.problems, {
    'D:\\b': { kind: 'refused', detail: 'it is a project' },
    'D:\\c': { kind: 'changed', detail: 'size differs' },
    'D:\\d': { kind: 'failed', detail: 'still there' },
    'D:\\e': { kind: 'unknown', detail: '' },
  });
});

test('all moved: nothing is left over', () => {
  const out = applyTrashResults(['/a', '/b'], { results: [{ path: '/a', outcome: 'trashed' }, { path: '/b', outcome: 'trashed' }] });
  assert.deepEqual(out.moved, ['/a', '/b']);
  assert.deepEqual(out.problems, {});
});

test('a malformed answer never counts as success', () => {
  for (const body of [null, 'ok', {}, { results: 'x' }, { results: [null, 3, { path: 1 }] }]) {
    const out = applyTrashResults(['/a'], body);
    assert.deepEqual(out.moved, []);
    assert.equal(out.problems['/a']?.kind, 'unknown');
  }
});
