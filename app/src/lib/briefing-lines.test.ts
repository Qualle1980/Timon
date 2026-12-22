/**
 * Briefing line helpers for the morning card and archive.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveSummaryText, structuredLine, sectionLines } from './briefing-lines.js';
import { trashPathsOf, toDeleteItems, type Briefing } from './briefing.js';

test('important dream and to_delete lines are marked', () => {
  const dream = structuredLine({
    type: 'workday_dream', title: 'Faster search', kind: 'improve', href: '/dreams', important: true,
  });
  assert.equal(dream.important, true);
  assert.equal(dream.href, '/dreams');

  const del = structuredLine({
    type: 'workday_to_delete', name: 'old.tmp', path: 'D:\\w\\old.tmp', reasonDe: 'altes Testzeug', important: true,
  });
  assert.equal(del.important, true);
  assert.match(del.text, /altes Testzeug|old\.tmp/);
});

test('trashPathsOf keeps only real paths from to_delete', () => {
  const briefing: Briefing = {
    day: '2026-12-18',
    createdAt: 1,
    since: 0,
    sections: [{
      key: 'to_delete',
      ok: true,
      count: 2,
      items: [],
      structuredItems: [
        { type: 'workday_to_delete', name: 'a', path: 'D:\\a', important: true },
        { type: 'workday_to_delete', name: 'b', important: true },
      ],
    }],
  };
  assert.deepEqual(trashPathsOf(toDeleteItems(briefing)), ['D:\\a']);
  assert.equal(sectionLines(briefing.sections[0]!).length, 2);
});

test('the archive summary shows section names, not the raw keys', () => {
  const text = archiveSummaryText('continue:2 · approvals:10 · blocked:3 · projects:3');
  assert.ok(!/continue:|approvals:|blocked:|projects:/.test(text), text);
  assert.equal(text.split(' · ').length, 4);
  assert.match(text, /2 · .*10 · .*3 · .*3$/);
  assert.equal(archiveSummaryText('something odd'), 'something odd');
  assert.ok(!/^empty$/.test(archiveSummaryText('empty')));
});

test('a lost leftover is listed with its whole path, and a drive without a Recycle Bin by its name (Wrong: only "adviser: failed")', () => {
  const lost = structuredLine({ type: 'workday_lost', name: 'build.log', path: 'E:\\work\\cache\\tmp\\build.log', important: true });
  assert.equal(lost.important, true);
  assert.ok(lost.text.includes('E:\\work\\cache\\tmp\\build.log'), lost.text);
  assert.match(lost.text, /not in the Recycle Bin, maybe deleted for good/);
  const noBin = structuredLine({ type: 'workday_no_bin', drives: 'E:', count: 12, important: true });
  assert.equal(noBin.important, true);
  assert.equal(noBin.text, 'On E: there is no working Recycle Bin: 12 leftovers were not moved.');
  assert.equal(structuredLine({ type: 'workday_no_bin', drives: '', count: 1 }).text, 'On one drive there is no working Recycle Bin: 1 leftover was not moved.');
  // Both are marked even when the stored item says nothing about it.
  assert.equal(structuredLine({ type: 'workday_lost', name: 'x', path: 'E:\\x' }).important, true);
});
