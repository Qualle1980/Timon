import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergedNotice, noticeLabelKey, parseProjectNotices } from './project-notices';

test('only well-formed projects with a dot are kept', () => {
  assert.equal(parseProjectNotices(null).size, 0);
  assert.equal(parseProjectNotices({ projects: 'x' }).size, 0);
  const parsed = parseProjectNotices({
    projects: [null, { project: '', new: true }, { project: 'a', new: true }, { project: 'b', new: false, waiting: false }, { project: 'c', waiting: true }],
  });
  assert.deepEqual([...parsed], [['a', { new: true, waiting: false }], ['c', { new: false, waiting: true }]]);
});

test('several projects share one dot, without those that have their own', () => {
  const all = parseProjectNotices({ projects: [{ project: 'a', new: true }, { project: 'b', waiting: true }] });
  assert.deepEqual(mergedNotice(all), { new: true, waiting: true });
  assert.deepEqual(mergedNotice(all, ['a']), { new: false, waiting: true });
  assert.equal(mergedNotice(all, ['a', 'b']), null);
  assert.equal(noticeLabelKey({ new: true, waiting: true }), 'missionRail.noticeNewWaiting');
});
