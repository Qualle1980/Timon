import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyTrashResults, lostPaths, trashablePath, type TrashProblemKind } from './briefing-trash.js';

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

test('a path that is gone without a record in the Recycle Bin is a loss, never "it stayed" (Wrong: the row says "not moved, no answer")', () => {
  const out = applyTrashResults(['E:\\a', 'E:\\b', 'E:\\c', 'E:\\d'], {
    results: [
      { path: 'E:\\a', outcome: 'lost', detail: 'the path is gone but the Recycle Bin holds no record of it' },
      { path: 'E:\\b', outcome: 'failed', detail: 'this drive has no working Recycle Bin for this account', noBin: true },
      { path: 'E:\\c', outcome: 'lost', detail: 'gone', noBin: true },
      { path: 'E:\\d', outcome: 'failed', detail: 'still there', noBin: 'yes' },
    ],
  });
  assert.deepEqual(out.moved, []);
  assert.equal(out.problems['E:\\a']?.kind, 'lost');
  assert.equal(out.problems['E:\\b']?.kind, 'noBin');
  assert.equal(out.problems['E:\\c']?.kind, 'lost', 'a loss stays a loss whatever the drive says');
  assert.equal(out.problems['E:\\d']?.kind, 'failed', 'only a real flag counts');
  assert.deepEqual(lostPaths(out), ['E:\\a', 'E:\\c']);
});

test('every reason a row can show has its sentence in English and German, and a loss never reads as "not moved"', () => {
  const kinds: readonly TrashProblemKind[] = ['refused', 'failed', 'changed', 'lost', 'noBin', 'unknown'];
  for (const tag of ['en', 'de']) {
    const cockpit = JSON.parse(readFileSync(join(process.cwd(), 'src', 'locales', tag, 'cockpit.json'), 'utf8')) as {
      cockpit: { briefing: { morning: { trashRow: Record<string, string>; trashLost: string } } };
    };
    const morning = cockpit.cockpit.briefing.morning;
    for (const kind of kinds) assert.equal(typeof morning.trashRow[kind], 'string', `${tag}: trashRow.${kind}`);
    assert.doesNotMatch(morning.trashRow.lost!, /^(Not moved|Nicht verschoben)/, `${tag}: ${morning.trashRow.lost}`);
    assert.match(morning.trashLost, /\{count, plural/, `${tag}: trashLost counts`);
  }
});
