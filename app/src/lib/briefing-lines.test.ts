/**
 * Briefing line helpers for the morning card and archive.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readLocaleDictionary } from '../../scripts/build-locales.mjs';
import { translate } from './i18n-core';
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

test('what the briefing says about a lost leftover and a drive without a Recycle Bin reads in English and German, with its numbers (Wrong: a text that shows its braces)', () => {
  const root = join(process.cwd(), 'src', 'locales');
  const cases: ReadonlyArray<readonly [string, Record<string, string | number>, readonly string[]]> = [
    ['cockpit.briefing.line.workdayLost', { path: 'E:\\work\\x.log' }, ['E:\\work\\x.log']],
    ['cockpit.briefing.line.workdayNoBin', { drives: 'E:', count: 12 }, ['E:', '12']],
    ['cockpit.briefing.line.workdayNoBin', { drives: 'E:', count: 1 }, ['E:', '1']],
    ['cockpit.briefing.line.workdayNoBinDrive', {}, []],
    ['cockpit.briefing.spoken.lost', { count: 1 }, ['1']],
    ['cockpit.briefing.spoken.lost', { count: 2 }, ['2']],
    ['cockpit.briefing.spoken.noBin', { count: 12 }, ['12']],
    ['cockpit.briefing.morning.trashLost', { count: 1 }, ['1']],
    ['cockpit.briefing.morning.trashLost', { count: 3 }, ['3']],
    ['cockpit.briefing.morning.trashRow.lost', { detail: 'unused' }, []],
    ['cockpit.briefing.morning.trashRow.noBin', { detail: 'unused' }, []],
  ];
  for (const tag of ['en', 'de']) {
    const layer = [{ tag, dictionary: readLocaleDictionary(join(root, tag)) }];
    for (const [key, vars, shown] of cases) {
      const text = translate(layer, key, vars) ?? '';
      assert.ok(text.length > 0 && !/[{}]/.test(text), `${tag}: ${key} renders: ${text}`);
      for (const piece of shown) assert.ok(text.includes(piece), `${tag}: ${key} shows ${piece}: ${text}`);
    }
  }
});
