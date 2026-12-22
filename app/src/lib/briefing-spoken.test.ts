import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BriefingSection, BriefingStructuredItem } from './briefing';
import { briefingSpokenSummary } from './briefing-spoken';

type DeleteItem = Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>;

function section(key: string, structuredItems: BriefingStructuredItem[]): BriefingSection {
  return { key, ok: true, count: structuredItems.length, items: [], structuredItems } as BriefingSection;
}

const done = (id: string): BriefingStructuredItem => ({ type: 'workday_step', id, state: 'done', detail: 'ok' });

test('all steps done and nothing open', () => {
  const text = briefingSpokenSummary([section('workday', [done('missions'), done('backup')])], []);
  assert.equal(text, 'Good morning, boss. Last evening everything is done. Nothing else is open.');
});

test('a failed step is named', () => {
  const text = briefingSpokenSummary([section('workday', [
    done('missions'),
    { type: 'workday_step', id: 'backup', state: 'failed', detail: 'disk full at C:\\x' },
  ])], []);
  assert.match(text, /not everything ran: Backup\./);
  assert.ok(!text.includes('disk full'));
});

test('trashed, unsaved and to-delete counts', () => {
  const del: DeleteItem[] = [1, 2, 3].map((n) => ({ type: 'workday_to_delete', name: `x${n}`, path: `C:\\tmp\\x${n}` }));
  const text = briefingSpokenSummary([
    section('workday', [
      done('missions'),
      { type: 'workday_trashed', name: 'a.log' },
      { type: 'workday_trashed', name: 'b.log' },
    ]),
    section('unsaved', [{ type: 'unsaved_project', slug: 'timon', uncommitted: 2, noRemote: false }]),
  ], del);
  assert.match(text, /2 leftovers are in the Recycle Bin\./);
  assert.match(text, /Open: timon has 2 unsaved changes\./);
  assert.match(text, /3 items wait to be deleted/);
  assert.ok(!text.includes('Nothing else is open'));
});

test('no file names, paths or urls are spoken', () => {
  const text = briefingSpokenSummary([
    section('workday', [
      { type: 'workday_trashed', name: 'secret-file.log', path: 'C:\\Users\\me\\secret-file.log' },
      { type: 'workday_news', repo: 'acme/tool', tag: 'v1', title: 'Big title', why: 'why', effort: 'small', url: 'https://example.com/x' },
    ]),
    section('unsaved', [{ type: 'unsaved_project', slug: 'C:\\Users\\me\\proj', uncommitted: 1, noRemote: true }]),
  ], []);
  for (const bad of ['secret-file', 'C:', '\\', 'http', 'acme', 'Big title', 'Users']) {
    assert.ok(!text.includes(bad), `${bad} in: ${text}`);
  }
  assert.match(text, /There is 1 piece of news\./);
});

test('a busy day stays short', () => {
  const unsaved = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map((slug): BriefingStructuredItem => ({
    type: 'unsaved_project', slug, uncommitted: 12, unpushed: 3, noRemote: false,
  }));
  const del: DeleteItem[] = Array.from({ length: 9 }, (_, n) => ({ type: 'workday_to_delete', name: `n${n}` }));
  const text = briefingSpokenSummary([
    section('workday', [
      { type: 'workday_step', id: 'backup', state: 'failed', detail: 'x' },
      { type: 'workday_step', id: 'news', state: 'timeout', detail: 'x' },
      { type: 'workday_trashed', name: 'a' },
      { type: 'workday_dream', title: 'Idea one', kind: 'k', href: '/dreams' },
      { type: 'workday_dream', title: 'Idea two', kind: 'k', href: '/dreams' },
      { type: 'workday_backup', detail: 'd', state: 'failed' },
    ]),
    section('unsaved', unsaved),
    section('blocked', [{ type: 'blocked_task', title: 'T' }]),
    section('approvals', [{ type: 'approval', name: 'N' }, { type: 'approval', name: 'M' }]),
  ], del);
  assert.ok(text.length < 400, `${text.length}: ${text}`);
  assert.match(text, /2 new ideas from last night\./);
  assert.match(text, /Careful: the backup failed\./);
});

test('a leftover gone without a trace in the Recycle Bin is said first, as a count and without its path (Wrong: only "not everything ran")', () => {
  const text = briefingSpokenSummary([section('workday', [
    { type: 'workday_lost', name: 'build.log', path: 'E:\\work\\cache\\tmp\\build.log', important: true },
    { type: 'workday_lost', name: 'old.zip', path: 'E:\\work\\cache\\tmp\\old.zip', important: true },
    { type: 'workday_no_bin', drives: 'E:', count: 12, important: true },
    { type: 'workday_step', id: 'adviser', state: 'failed', detail: 'adviser: 2 leftover(s) vanished without a Recycle Bin record' },
  ])], []);
  assert.match(text, /^Good morning, boss\. Careful: 2 leftovers are gone without an entry in the Recycle Bin, maybe deleted for good\. The paths are on the card\./);
  assert.match(text, /12 leftovers were not moved, because a drive has no working Recycle Bin\./);
  for (const bad of ['build.log', 'old.zip', 'E:', '\\']) assert.ok(!text.includes(bad), `${bad} in: ${text}`);
  // Nothing of it without the items.
  const calm = briefingSpokenSummary([section('workday', [done('adviser')])], []);
  assert.ok(!/Careful|not moved/.test(calm), calm);
});
