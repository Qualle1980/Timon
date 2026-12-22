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

const mail = (subject: string, over: Partial<Extract<BriefingStructuredItem, { type: 'mail_important' }>> = {}): BriefingStructuredItem =>
  ({ type: 'mail_important', account: 'gmail', from: 'a', subject, summary: '', level: 2, needsReply: true, ...over });
const mails = (...items: BriefingStructuredItem[]): BriefingSection => ({ key: 'mail', ok: true, count: items.length, items: [], structuredItems: items, ownerUserId: 'owner' });
const approvals: BriefingSection = { key: 'approvals', ok: true, count: 4, items: [], structuredItems: [] };

beforeEach(() => db.exec('DELETE FROM tasks; DELETE FROM project_todo; DELETE FROM workday_finish_log'));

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
