/**
 * Briefing line helpers for the morning card and archive.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readLocaleDictionary } from '../../scripts/build-locales.mjs';
import { translate } from './i18n-core';
import { archiveSummaryText, hasUnread, structuredLine, sectionLines } from './briefing-lines.js';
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

test('"Secured" stands without an addition only when nothing was left out', () => {
  const done = (more: { leftOut?: number; ignored?: number }) => structuredLine({ type: 'night_done', what: 'secured', label: 'shop', ...more }).text;
  assert.equal(done({}), 'Secured: shop');
  assert.equal(done({ leftOut: 2, ignored: 1 }), 'Code secured: shop. Not in the copy: 1 ignored folder or file, 2 files left out');
});

test('a summed line, the new place, the reason for no copy and what would be closed are told', () => {
  assert.equal(structuredLine({ type: 'night_done', what: 'task', label: '', count: 6 }).text, '6 locks closed');
  assert.equal(structuredLine({ type: 'night_done', what: 'parked', label: 'old.csv', to: 'D:\\w\\Aufgehoben\\old.csv' }).text, 'Put aside: old.csv, now in D:\\w\\Aufgehoben\\old.csv');
  assert.equal(structuredLine({ type: 'night_waiting', what: 'not_secured', label: 'shop', why: 'same_drive' }).text,
    'Not secured: shop. The copy lies on the same physical disk as the project');
  assert.equal(structuredLine({ type: 'night_waiting', what: 'would_close', label: 'Export', because: 'commit abc "export"' }).text,
    'Would close: Export, because: commit abc "export"');
  for (const why of ['no_git', 'unreadable', 'paused', 'failed', 'too_large', 'no_space'] as const) {
    const text = structuredLine({ type: 'night_waiting', what: 'not_secured', label: 'shop', why }).text;
    assert.ok(text.startsWith('Not secured: shop. ') && !text.includes('cockpit.'), text);
  }
});

test('what went wrong and the adviser\'s own questions read as sentences', () => {
  const section = structuredLine({ type: 'only_you', advice: 'error', section: 'mail' }).text;
  assert.ok(/mail/i.test(section) && !section.includes('cockpit.'), section);
  const notes = structuredLine({ type: 'only_you', advice: 'notes', count: 2 }).text;
  assert.ok(notes.includes('2') && !notes.includes('cockpit.'), notes);
});

test('what will be put aside says from which day', () => {
  const text = structuredLine({ type: 'workday_to_delete', name: 'old.tmp', parksOn: '2026-12-25' }).text;
  assert.match(text, /put aside from 2026-12-25/);
});

test('the rest is unfolded when one of its sections could not be read', () => {
  assert.equal(hasUnread([{ ok: true }, { ok: false }]), true);
  assert.equal(hasUnread([{ ok: true }]), false);
});

test('the new lines read in every language that has them', () => {
  const root = join(process.cwd(), 'src', 'locales');
  const keys = [
    'advice.error', 'advice.notes', 'line.onlyYou.error', 'line.onlyYou.notes', 'line.parksOn',
    'line.done.securedPartly', 'line.done.parkedTo', 'line.doneMany.task', 'line.doneMany.plan', 'line.doneMany.incident', 'line.doneMany.todo',
    'line.waiting.would_close', 'line.omitted',
    ...['no_git', 'unreadable', 'paused', 'same_drive', 'failed', 'too_large', 'no_space'].map((w) => `line.why.${w}`),
  ];
  for (const tag of ['en', 'de', 'fr', 'zh-CN']) {
    const layer = [{ tag, dictionary: readLocaleDictionary(join(root, tag)) }];
    for (const key of [...keys, 'section.onlyYou', 'section.nightDone', 'section.nightWaiting', 'line.done.secured', 'morning.more']) {
      const text = translate(layer, `cockpit.briefing.${key}`, { count: 2, label: 'L', because: 'B', day: 'D', ignored: 1, leftOut: 2, to: 'T', omitted: 'O', title: 'X' }) ?? '';
      assert.ok(text.length > 0 && !/[{}]/.test(text), `${tag}: ${key} renders: ${text}`);
    }
  }
});
