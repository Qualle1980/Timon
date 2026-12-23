/**
 * Evening summary for the morning briefing: works with and without the
 * optional adviser entry lists another worker may add.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectWorkdayBriefing, toDeletePairs } from './briefing-workday.js';
import { createWorkdayRun, saveWorkdayRun } from './workday-end-store.js';
import { defaultBriefingSources } from './daily-briefing.js';
import { logFinish } from './workday-finish-log.js';

test('toDeletePairs prefers askedEntries, else ask/left leftover notes', () => {
  const fromList = toDeletePairs({
    askedEntries: [{ path: 'D:\\a\\tmp\\x', name: 'x', bytes: 10, reasonDe: 'altes Testzeug' }],
    entries: [{ kind: 'leftover', decision: 'ask', label: 'ignored', reason: 'old' }],
  });
  assert.equal(fromList.length, 1);
  assert.equal(fromList[0]!.structured.type, 'workday_to_delete');
  assert.equal(fromList[0]!.structured.name, 'x');
  assert.match(fromList[0]!.text, /altes Testzeug/);

  const fromNotes = toDeletePairs({
    entries: [
      { kind: 'leftover', decision: 'ask', label: 'edit1.mjs', reason: 'maybe keep', labelDe: 'edit1.mjs', reasonDe: 'vielleicht behalten' },
      { kind: 'leftover', decision: 'trash', label: 'gone', reason: 'trash' },
      { kind: 'rule', decision: 'ask', label: 'rule', reason: 'delicate' },
    ],
  });
  assert.equal(fromNotes.length, 1);
  assert.equal(fromNotes[0]!.structured.type, 'workday_to_delete');
  assert.match(fromNotes[0]!.text, /vielleicht behalten/);
});

test('toDeletePairs reads the adviser\'s askedEntries notes: label as name, rule questions left out', () => {
  const pairs = toDeletePairs({
    askedEntries: [
      { kind: 'leftover', decision: 'ask', label: 'Rechnungen.pdf', reason: 'may be the owner\'s', reasonDe: 'Maybe your own document.' },
      { kind: 'rule', decision: 'ask', label: 'Ask before every deletion', reason: 'delicate', proposalId: 7 },
    ],
  });
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0]!.structured.type, 'workday_to_delete');
  assert.equal(pairs[0]!.structured.name, 'Rechnungen.pdf');
  assert.match(pairs[0]!.text, /Maybe your own document/);
});

test('collectWorkdayBriefing builds workday and to_delete from a finished run', () => {
  const run = createWorkdayRun({ probe: true, startedAt: new Date('2026-12-17T18:00:00').toISOString(), deadlineAt: new Date('2026-12-17T20:00:00').toISOString() });
  const step = (id: string, state: string, detail: string, result?: object) => {
    const s = run.steps.find((x) => x.id === id)!;
    s.state = state as typeof s.state;
    s.detail = detail;
    s.startedAt = run.startedAt;
    s.endedAt = '2026-12-17T18:30:00.000Z';
    if (result) s.result = result as typeof s.result;
  };
  step('missions', 'done', '2 stopped');
  step('unsaved', 'done', '1 project', {
    unsaved: {
      checked: 1, clean: 0, unreadable: 0, noRemote: 0,
      projects: [{ slug: 'demo', state: 'unsaved', uncommitted: 3, unpushed: 1, noRemote: false }],
    },
  });
  step('news', 'done', '1 proposal', {
    news: {
      repos: 1, releases: 1,
      proposals: [{ repo: 'ai-timon/timon', tag: 'v1', title: 'Faster boot', why: 'helps cold start', effort: 'small', related: 'Start is slow', url: 'https://github.com/ai-timon/timon/releases/tag/v1' }],
    },
  });
  step('adviser', 'done', 'leftovers decided', {
    adviser: {
      rules: { adopted: 0, dropped: 0, asked: 0, waiting: 0 },
      leftovers: { trashed: 1, left: 0, asked: 1, unchecked: 0 },
      ideas: { dropped: 0, kept: 0 },
      asked: 1,
      waitingRules: 0,
      entries: [
        { kind: 'leftover', decision: 'trash', label: 'old.tmp', reason: 'scratch leftover' },
        { kind: 'leftover', decision: 'ask', label: 'keep-me', reason: 'looks like an export', reasonDe: 'sieht aus wie ein Export' },
      ],
      trashedEntries: [{ path: 'D:\\w\\cache\\tmp\\old.tmp', name: 'old.tmp', bytes: 4 }],
      askedEntries: [{ path: 'D:\\w\\cache\\tmp\\keep-me', name: 'keep-me', bytes: 8, reasonDe: 'sieht aus wie ein Export' }],
    },
  });
  step('backup', 'done', 'archive written');
  step('backup-check', 'done', 'quick_check ok');
  run.state = 'ready';
  run.endedAt = '2026-12-17T18:40:00.000Z';
  saveWorkdayRun(run);

  const { workday, toDelete } = collectWorkdayBriefing(Date.parse('2026-12-17T00:00:00Z'));
  assert.ok(workday);
  assert.ok(workday.structuredItems.some((i) => i.type === 'workday_trashed' && i.name === 'old.tmp' && i.important));
  assert.ok(workday.structuredItems.some((i) => i.type === 'workday_unsaved' && i.slug === 'demo' && i.important));
  assert.ok(workday.structuredItems.some((i) => i.type === 'workday_news' && i.title === 'Faster boot'));
  assert.ok(workday.structuredItems.some((i) => i.type === 'workday_backup' && i.detail.includes('archive')));
  assert.ok(toDelete);
  assert.equal(toDelete.count, 1);
  assert.equal(toDelete.structuredItems[0]?.type, 'workday_to_delete');
  assert.equal(toDelete.structuredItems[0]?.important, true);
});

test('a leftover that vanished without a record comes first, with its path, and a drive without a Recycle Bin is named (Wrong: the morning says nothing, or only a count)', () => {
  const lost = process.platform === 'win32' ? 'E:\\work\\cache\\tmp\\build.log' : '/w/cache/tmp/build.log';
  const run = createWorkdayRun({ probe: true, startedAt: new Date('2026-12-18T18:00:00').toISOString(), deadlineAt: new Date('2026-12-18T20:00:00').toISOString() });
  const missions = run.steps.find((x) => x.id === 'missions')!;
  missions.state = 'done';
  missions.detail = '1 stopped';
  missions.endedAt = '2026-12-18T18:10:00.000Z';
  const step = run.steps.find((x) => x.id === 'adviser')!;
  step.state = 'failed';
  step.detail = 'adviser: 1 leftover(s) vanished without a Recycle Bin record, nothing more is moved on E:';
  step.startedAt = run.startedAt;
  step.endedAt = '2026-12-18T18:30:00.000Z';
  step.result = {
    adviser: {
      rules: { adopted: 0, dropped: 0, asked: 0, waiting: 0 },
      leftovers: { trashed: 0, left: 0, asked: 0, unchecked: 12, lost: 1, noBin: 12 },
      ideas: { dropped: 0, kept: 0 },
      asked: 0,
      waitingRules: 0,
      entries: [{ kind: 'leftover', decision: 'lost', label: 'build.log', reason: 'it vanished without a record in the Recycle Bin: it may have been deleted for good' }],
      lostEntries: [{ path: lost, name: 'build.log' }],
      noBinDrives: ['E:'],
    },
  };
  run.state = 'ready';
  run.endedAt = '2026-12-18T18:40:00.000Z';
  saveWorkdayRun(run);

  const { workday } = collectWorkdayBriefing(Date.parse('2026-12-18T00:00:00Z'));
  assert.ok(workday);
  assert.deepEqual(workday.structuredItems[0], { type: 'workday_lost', name: 'build.log', path: lost, important: true });
  assert.ok(workday.items[0]!.includes(lost), 'the plain line names the path too');
  assert.deepEqual(workday.structuredItems.find((i) => i.type === 'workday_no_bin'), { type: 'workday_no_bin', drives: 'E:', count: 12, important: true });
  assert.match(workday.items.join('\n'), /no working Recycle Bin on E:: 12 leftover\(s\) not moved/);
});

test('leftovers that were not checked, or went to the TIMON bin, are said in the morning (Wrong: nothing about them)', () => {
  const run = createWorkdayRun({ probe: true, startedAt: new Date('2026-12-19T12:00:00').toISOString(), deadlineAt: new Date('2026-12-19T14:00:00').toISOString() });
  const step = run.steps.find((x) => x.id === 'adviser')!;
  step.state = 'skipped';
  step.detail = 'adviser: 181 leftover(s) found';
  step.result = {
    adviser: {
      rules: { adopted: 0, dropped: 0, asked: 0, waiting: 0 },
      leftovers: { trashed: 0, left: 0, asked: 0, unchecked: 0, lost: 0, noBin: 0, found: 181, binned: 0, busy: 181, notChecked: 0 },
      ideas: { dropped: 0, kept: 0 },
      asked: 0,
      waitingRules: 0,
      entries: [],
    },
  };
  run.state = 'ready';
  run.endedAt = '2026-12-19T12:40:00.000Z';
  saveWorkdayRun(run);

  const { workday } = collectWorkdayBriefing(Date.parse('2026-12-19T00:00:00Z'));
  assert.deepEqual(workday!.structuredItems.find((i) => i.type === 'workday_leftovers'),
    { type: 'workday_leftovers', found: 181, trashed: 0, binned: 0, busy: 181, notChecked: 0, important: true });
  assert.match(workday!.items.join('\n'), /181 not checked because a mission was working/);
});

test('collectWorkdayBriefing returns null when there is no finished run in range', () => {
  const { workday, toDelete } = collectWorkdayBriefing(Date.now() + 86_400_000);
  assert.equal(workday, null);
  assert.equal(toDelete, null);
});

test('the path of a leftover the adviser asked about survives the stored run and reaches the to_delete item', () => {
  const path = process.platform === 'win32' ? 'D:\\w\\cache\\tmp\\keep-me.csv' : '/w/cache/tmp/keep-me.csv';
  const run = createWorkdayRun({ probe: true, startedAt: new Date('2026-12-19T18:00:00').toISOString(), deadlineAt: new Date('2026-12-19T20:00:00').toISOString() });
  const step = run.steps.find((x) => x.id === 'adviser')!;
  step.state = 'done';
  step.detail = 'leftovers decided';
  step.startedAt = run.startedAt;
  step.endedAt = '2026-12-19T18:30:00.000Z';
  step.result = {
    adviser: {
      rules: { adopted: 0, dropped: 0, asked: 0, waiting: 0 },
      leftovers: { trashed: 0, left: 0, asked: 1, unchecked: 0 },
      ideas: { dropped: 0, kept: 0 },
      asked: 1,
      waitingRules: 0,
      entries: [],
      askedEntries: [{ kind: 'leftover', decision: 'ask', label: 'keep-me.csv', reason: 'maybe theirs', labelDe: 'keep-me.csv', reasonDe: 'Koennte dir gehoeren.', path }],
    },
  };
  run.state = 'ready';
  run.endedAt = '2026-12-19T18:40:00.000Z';
  saveWorkdayRun(run);
  const { toDelete } = collectWorkdayBriefing(Date.parse('2026-12-19T00:00:00Z'));
  const item = toDelete?.structuredItems.find((i) => i.type === 'workday_to_delete');
  assert.ok(item && item.type === 'workday_to_delete');
  assert.equal(item.path, path);
});

test('a project the same run has just secured is no longer listed as unsaved', async () => {
  const at = new Date().toISOString();
  const run = createWorkdayRun({ probe: true, startedAt: at, deadlineAt: at });
  const projects = ['saved', 'left', 'half'].map((slug) => ({ slug, state: 'unsaved', uncommitted: 1, unpushed: 0, noRemote: false }));
  Object.assign(run.steps.find((s) => s.id === 'unsaved')!, {
    state: 'done', startedAt: at, endedAt: at, result: { unsaved: { checked: 3, clean: 0, unreadable: 0, noRemote: 0, projects } },
  });
  saveWorkdayRun({ ...run, state: 'ready', endedAt: at });
  const now = Date.parse(at) + 1000;
  logFinish({ at: now, kind: 'secured', subject: 'saved.bundle', label: 'saved', project: 'saved', reason: 'copy checked' });
  logFinish({ at: now, kind: 'not_secured', subject: 'half', label: 'half', project: 'half', reason: 'same disk' });
  const slugs = (items: { type: string; slug?: string }[] | undefined) => (items ?? []).flatMap((i) => (i.slug ? [i.slug] : []));
  assert.deepEqual(slugs(collectWorkdayBriefing(0).workday?.structuredItems as { type: string; slug?: string }[]), ['left', 'half']);
  const section = await defaultBriefingSources.unsaved!(0, now);
  assert.deepEqual(slugs(section?.structuredItems as { type: string; slug?: string }[]), ['left', 'half']);
});
