/**
 * Archive of daily briefings: one row per day, soft-remove, mark seen.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getBriefingArchiveByDay,
  getBriefingArchiveById,
  listBriefingArchive,
  markBriefingSeen,
  removeBriefingFromList,
  unseenBriefingForDay,
  upsertBriefingArchive,
} from './briefings-store.js';

function briefing(day: string, createdAt: number, count = 1) {
  return {
    day,
    createdAt,
    since: createdAt - 86_400_000,
    sections: [
      { key: 'missions', ok: true, count, items: [`${count} terminated`] },
    ],
  };
}

test('upsert keeps one row per day and a refresh replaces its data', () => {
  const first = upsertBriefingArchive(briefing('2026-12-18', 1_000));
  assert.equal(first.day, '2026-12-18');
  assert.equal(first.seenAt, null);
  const again = upsertBriefingArchive(briefing('2026-12-18', 2_000, 3));
  assert.equal(again.id, first.id);
  assert.equal(again.createdAt, 2_000);
  assert.equal(again.data.sections[0]?.count, 3);
  assert.equal(getBriefingArchiveByDay('2026-12-18')?.createdAt, 2_000);
});

test('mark seen and remove from list never delete the row', () => {
  const row = upsertBriefingArchive(briefing('2026-12-19', 3_000));
  assert.ok(unseenBriefingForDay('2026-12-19'));
  const seen = markBriefingSeen(row.id, 4_000);
  assert.equal(seen?.seenAt, 4_000);
  assert.equal(unseenBriefingForDay('2026-12-19'), null);
  const again = markBriefingSeen(row.id, 5_000);
  assert.equal(again?.seenAt, 4_000, 'a second mark leaves the first timestamp');

  const removed = removeBriefingFromList(row.id, 6_000);
  assert.equal(removed?.removedFromListAt, 6_000);
  assert.equal(listBriefingArchive({ includeRemoved: false }).some((i) => i.id === row.id), false);
  assert.equal(listBriefingArchive({ includeRemoved: true }).some((i) => i.id === row.id), true);
  assert.ok(getBriefingArchiveById(row.id));
});

test('list is newest day first', () => {
  upsertBriefingArchive(briefing('2026-11-10', 10));
  upsertBriefingArchive(briefing('2026-11-12', 12));
  upsertBriefingArchive(briefing('2026-11-11', 11));
  const days = listBriefingArchive({ includeRemoved: true, limit: 50 })
    .filter((i) => i.day.startsWith('2026-11-'))
    .map((i) => i.day);
  assert.deepEqual(days, ['2026-11-12', '2026-11-11', '2026-11-10']);
});
