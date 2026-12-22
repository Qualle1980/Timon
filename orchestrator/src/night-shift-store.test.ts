/**
 * Night shift records: the order of the nights, the one continuation of an unfinished video,
 * what was said yes or no to, and when an unanswered result is gone.
 *
 * `npm test -- src/night-shift-store.test.ts`
 */
import './test-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const store = await import('./night-shift-store.js');

const DAY = 86_400_000;
let at = 1_700_000_000_000;

beforeEach(() => {
  store.resetNightShiftForTest();
});

type End = { state: 'done' | 'partial' | 'missing'; advanced: boolean; started?: boolean; title?: string };

/** Plans a night as the shift does, and closes it the way `end` says. */
function night(end: End, mode: 'on' | 'report' = 'on') {
  at += DAY;
  const plan = store.planNight();
  const run = store.createNightRun({
    runId: `run-${at}`, missionId: `mission-${at}`, kind: plan.kind, mode,
    folder: plan.continues?.folder ?? `folder-${at}`, continuedFrom: plan.continues?.id ?? null, startedAt: at,
  });
  store.updateNightRun(run.id, {
    state: mode === 'report' ? 'report' : end.state, advanced: end.advanced, started: end.started ?? true,
    title: end.title ?? `title ${at}`, endedAt: at + 1000,
  });
  return { plan, run: store.getNightRun(run.id)! };
}

const GOOD: End = { state: 'done', advanced: true };

test('the order is proposal, video idea, proposal, video question, then again', () => {
  const kinds = [night(GOOD), night(GOOD), night(GOOD), night(GOOD), night(GOOD)].map((n) => n.plan.kind);
  assert.deepEqual(kinds, ['proposal', 'video_idea', 'proposal', 'video_question', 'proposal']);
});

test('the order only moves on after a night with a valid result', () => {
  night({ state: 'missing', advanced: false });
  assert.equal(store.planNight().kind, 'proposal');
  night(GOOD);
  assert.equal(store.planNight().kind, 'video_idea');
});

test('report nights never move the order', () => {
  night(GOOD, 'report');
  night(GOOD, 'report');
  assert.equal(store.planNight().kind, 'proposal');
});

test('an unfinished video is continued in the next video night, with its kind and folder, once', () => {
  night(GOOD);
  const half = night({ state: 'partial', advanced: true });
  assert.equal(half.plan.kind, 'video_idea');
  assert.equal(store.planNight().continues, null, 'a proposal night continues nothing');
  night(GOOD);
  const second = store.planNight();
  assert.equal(second.kind, 'video_idea', 'kind of the half video, not of the slot');
  assert.equal(second.continues?.folder, half.run.folder);
  night({ state: 'partial', advanced: true });
  night(GOOD);
  const after = store.planNight();
  assert.equal(after.continues, null, 'only once');
});

test('a video night that ran out without a result is continued the very next night', () => {
  night(GOOD);
  const half = night({ state: 'missing', advanced: false });
  const next = store.planNight();
  assert.equal(next.kind, 'video_idea');
  assert.equal(next.continues?.id, half.run.id);
});

test('a video night whose conversation never started is not an unfinished video', () => {
  night(GOOD);
  night({ state: 'missing', advanced: false, started: false });
  assert.equal(store.planNight().continues, null);
});

test('yes and no are stored once; a decided or running night is not offered again', () => {
  const a = night({ ...GOOD, title: 'first' });
  assert.equal(store.morningNight(at + 2000)?.id, a.run.id);
  assert.equal(store.decideNight(a.run.id, 'no', at + 2000), true);
  assert.equal(store.decideNight(a.run.id, 'yes', at + 3000), false);
  assert.equal(store.getNightRun(a.run.id)!.decision, 'no');
  assert.equal(store.morningNight(at + 4000), null);
  assert.deepEqual(store.recentTitles(at + 4000), { shown: [], rejected: ['first'] });
});

test('an unanswered result is gone after three days, and is still named as shown for sixty', () => {
  const a = night({ ...GOOD, title: 'old one' });
  assert.equal(store.morningNight(at + 3 * DAY - 1)?.id, a.run.id);
  assert.equal(store.morningNight(at + 3 * DAY + 2000), null);
  assert.equal(store.decideNight(a.run.id, 'yes', at + 3 * DAY + 2000), false);
  assert.deepEqual(store.recentTitles(at + 30 * DAY).shown, ['old one']);
  assert.deepEqual(store.recentTitles(at + 61 * DAY).shown, []);
});

test('the open decision stays in the line when a later night brought nothing', () => {
  const a = night(GOOD);
  night({ state: 'missing', advanced: false, started: false, title: '' });
  assert.equal(store.morningNight(at + 2000)?.id, a.run.id);
});

test('a mission is known as the night mission, others are not', () => {
  const a = night(GOOD);
  assert.equal(store.nightModeOfMission(a.run.missionId), 'on');
  assert.equal(store.nightModeOfMission('someone-else'), null);
});

test('a later warning is not hidden behind an older open decision', () => {
  const a = night(GOOD);
  const later = night({ state: 'missing', advanced: false, title: '' });
  store.updateNightRun(later.run.id, { changed: ['app'] });
  const shown = store.morningNight(at + 2000)!;
  assert.equal(shown.id, a.run.id);
  assert.deepEqual(shown.changed, ['app']);
});
