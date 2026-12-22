/**
 * The three parts the morning briefing opens with. Temporary TIMON_HOME.
 *
 * `npm test -- src/briefing-top.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { BriefingSection, BriefingStructuredItem } from './daily-briefing.js';

const { db, dbApi } = await import('./db.js');
const { topSections } = await import('./briefing-top.js');
const { logFinish } = await import('./workday-finish-log.js');
const { createWorkdayRun, saveWorkdayRun } = await import('./workday-end-store.js');

const mail = (subject: string, over: Partial<Extract<BriefingStructuredItem, { type: 'mail_important' }>> = {}): BriefingStructuredItem =>
  ({ type: 'mail_important', account: 'gmail', from: 'a', subject, summary: '', level: 2, needsReply: true, ...over });
const mails = (...items: BriefingStructuredItem[]): BriefingSection => ({ key: 'mail', ok: true, count: items.length, items: [], structuredItems: items, ownerUserId: 'owner' });
const approvals: BriefingSection = { key: 'approvals', ok: true, count: 4, items: [], structuredItems: [] };

beforeEach(() => db.exec('DELETE FROM tasks; DELETE FROM project_todo; DELETE FROM workday_finish_log; DELETE FROM workday_end_runs'));

test('at most three decisions, deadlines first and never dropped, the rest counted', () => {
  dbApi.insertProjectTodo({ project: 'p', text: 'Try the calendar' });
  db.prepare(`UPDATE project_todo SET progress = 'to_test'`).run();
  const [only] = topSections([approvals, mails(mail('reply'), mail('due1', { badge: 'today' }), mail('due2', { due: '2030-01-01' }), mail('due3', { badge: 'overdue' }), mail('due4', { badge: 'security' }))], 0);
  assert.equal(only!.key, 'only_you');
  assert.deepEqual(only!.items.slice(0, 4).map((t) => t.split(': ')[1]), ['due1', 'due2', 'due3', 'due4']);
  assert.equal(only!.count, 7);
  assert.equal(only!.items.length, 5);
  assert.equal(only!.items[4], '3 more below');
  assert.equal(only!.ownerUserId, 'owner');

  const [few] = topSections([approvals, mails(mail('reply'))], 0);
  assert.equal(few!.items.length, 3);
});

test('what was closed or secured is listed as done, what waits as waiting; nothing at all gives no parts', () => {
  assert.deepEqual(topSections([], 0), []);
  logFinish({ at: 10, kind: 'task', subject: 't', label: 'Old lock', project: 'gone', reason: 'removed' });
  logFinish({ at: 10, kind: 'not_secured', subject: 'x', label: 'x', project: 'x', reason: 'same drive' });
  dbApi.insertProjectTodo({ project: 'film', text: 'The film (paused since today)' });
  const parts = topSections([], 0);
  assert.deepEqual(parts.map((s) => [s.key, s.count]), [['only_you', 0], ['night_done', 1], ['night_waiting', 2]]);
  assert.deepEqual(topSections([], 100).map((s) => s.key), ['only_you', 'night_waiting']);
});

/** A finished end-of-day run with these steps. */
function ranEvening(steps: Record<string, { state: string; detail?: string; result?: object }>): void {
  const at = new Date().toISOString();
  const run = createWorkdayRun({ probe: true, startedAt: at, deadlineAt: at });
  for (const [id, over] of Object.entries(steps)) Object.assign(run.steps.find((s) => s.id === id)!, { startedAt: at, endedAt: at, ...over });
  saveWorkdayRun({ ...run, state: 'ready', endedAt: at });
}

test('what went wrong is at the top and never cut, however many deadlines wait', () => {
  ranEvening({ backup: { state: 'failed', detail: 'disk full' }, dream: { state: 'timeout' }, finish: { state: 'done' } });
  const sections: BriefingSection[] = [
    approvals,
    mails(mail('due1', { badge: 'today' }), mail('due2', { badge: 'today' }), mail('due3', { badge: 'today' })),
    { key: 'health', ok: true, count: 1, items: [], structuredItems: [{ type: 'health_check', id: 'backup' as never, status: 'red', text: 'The backup failed', message: {} as never }] },
    { key: 'vault', ok: false, count: 0, items: [], error: 'no vault configured' },
    { key: 'workday', ok: true, count: 2, items: [], structuredItems: [
      { type: 'workday_lost', name: 'a', path: 'D:\\a' },
      { type: 'workday_no_bin', drives: 'E:', count: 2 },
    ] },
  ];
  const [only] = topSections(sections, 0);
  const lines = only!.structuredItems!.map((i) => (i.type === 'only_you' ? `${i.advice}:${i.of?.type ?? i.section ?? ''}` : i.type));
  assert.deepEqual(lines, [
    'error:workday_lost', 'error:workday_no_bin', 'error:workday_step', 'error:workday_step', 'error:vault', 'health:health_check',
    'deadline:mail_important', 'deadline:mail_important', 'deadline:mail_important', 'only_you_more',
  ]);
});

test('a question of the adviser that is no rule is counted at the top', () => {
  ranEvening({ adviser: { state: 'done', result: { adviser: { askedEntries: [{ kind: 'note', decision: 'ask', label: 'n', reason: 'r' }] } } } });
  const [only] = topSections([], 0);
  assert.deepEqual(only!.structuredItems, [{ type: 'only_you', advice: 'notes', count: 1 }]);
});

test('the open items of the one owner are shown to that account alone, and two accounts are never mixed', () => {
  const testing = dbApi.insertProjectTodo({ project: 'p', text: 'Try the calendar', ownerUserId: 'owner', progress: 'to_test' });
  dbApi.insertProjectTodo({ project: 'film', text: 'The film (paused since today)', ownerUserId: 'owner' });
  dbApi.insertProjectTodo({ project: 'q', text: 'Their own test', ownerUserId: 'someone-else', progress: 'to_test' });
  dbApi.insertProjectTodo({ project: 'q', text: 'Their film (paused)', ownerUserId: 'someone-else' });
  const parts = topSections([mails(mail('reply'))], 0);
  const titles = JSON.stringify(parts);
  assert.ok(testing && titles.includes('Try the calendar') && titles.includes('The film'), titles);
  assert.ok(!titles.includes('Their'), titles);
  assert.deepEqual(parts.map((s) => [s.key, s.ownerUserId]), [['only_you', 'owner'], ['night_waiting', 'owner']]);
  // Without a section that says whose this is, the same holds.
  const alone = topSections([], 0);
  assert.equal(alone.length, 2);
  assert.ok(!(JSON.stringify(alone).includes('Their') && JSON.stringify(alone).includes('Try the calendar')));
});

test('from five closings of one kind they are one line', () => {
  for (let i = 0; i < 5; i += 1) logFinish({ at: 10, kind: 'incident', subject: `i${i}`, label: `Incident ${i}`, project: 'gone', reason: 'removed' });
  for (let i = 0; i < 4; i += 1) logFinish({ at: 10, kind: 'plan', subject: `p${i}`, label: `Plan ${i}`, project: 'gone', reason: 'removed' });
  const done = topSections([], 0).find((s) => s.key === 'night_done')!;
  assert.equal(done.count, 9, 'the figure counts what was closed, not the lines');
  assert.equal(done.structuredItems!.length, 5);
  assert.deepEqual(done.structuredItems![0], { type: 'night_done', what: 'incident', label: '', count: 5 });
});

test('"waiting" is cut after ten lines and still counts all', () => {
  for (let i = 0; i < 12; i += 1) logFinish({ at: 10, kind: 'not_secured', subject: `w${i}`, label: `w${i}`, project: `w${i}`, reason: 'no git' });
  const wait = topSections([], 0).find((s) => s.key === 'night_waiting')!;
  assert.deepEqual([wait.count >= 12, wait.structuredItems!.length], [true, 10]);
});

test('a lasting reason for no copy is said once; a failed copy and a changed reason are said again', () => {
  const night = (at: number, label: string, why: string): void => logFinish({ at, kind: 'not_secured', subject: label, label, project: label, reason: why, before: { why } });
  const names = (since: number): string[] => (topSections([], since).find((s) => s.key === 'night_waiting')?.structuredItems ?? [])
    .flatMap((i) => (i.type === 'night_waiting' && i.what === 'not_secured' ? [i.label] : []));
  for (const label of ['plain', 'film']) night(10, label, 'no_git');
  night(10, 'broken', 'failed');
  assert.deepEqual(names(5), ['plain', 'film', 'broken']);
  night(20, 'plain', 'no_git');
  night(20, 'film', 'paused');
  night(20, 'broken', 'failed');
  assert.deepEqual(names(15), ['film', 'broken']);
});
