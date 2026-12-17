/**
 * Pure display logic for the Feierabend panel.
 *
 * `npm test -- src/lib/workday-end.test.ts`
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  countdownSeconds,
  formatDuration,
  isActiveRun,
  orderReportSteps,
  panelRun,
  reportDay,
  stepReasonKey,
  runDurationMs,
  shouldShowMorningReport,
  stepCountLabel,
  type WorkdayRun,
  type WorkdayStep,
} from './workday-end';

function step(partial: Partial<WorkdayStep> & Pick<WorkdayStep, 'id' | 'state'>): WorkdayStep {
  return {
    startedAt: null,
    endedAt: null,
    detail: '',
    done: null,
    total: null,
    ...partial,
  };
}

function run(partial: Partial<WorkdayRun>): WorkdayRun {
  return {
    id: 'r1',
    state: 'ready',
    probe: false,
    startedAt: '2026-12-14T18:00:00.000Z',
    endedAt: '2026-12-14T18:20:00.000Z',
    deadlineAt: '2026-12-14T20:00:00.000Z',
    steps: [],
    reportDismissed: false,
    ...partial,
  };
}

test('reportDay follows the calendar: today, yesterday after midnight, earlier, and twice on one day', () => {
  const at = (...parts: [number, number, number, number, number]): number => new Date(...parts).getTime();
  const started = (ms: number): WorkdayRun => run({ startedAt: new Date(ms).toISOString() });
  assert.equal(reportDay(started(at(2026, 11, 15, 17, 21)), at(2026, 11, 15, 17, 30)), 'today');
  assert.equal(reportDay(started(at(2026, 11, 15, 12, 0)), at(2026, 11, 15, 23, 59)), 'today');
  assert.equal(reportDay(started(at(2026, 11, 15, 23, 50)), at(2026, 11, 16, 0, 5)), 'yesterday');
  assert.equal(reportDay(started(at(2026, 11, 31, 18, 0)), at(2027, 0, 1, 8, 0)), 'yesterday');
  assert.equal(reportDay(started(at(2026, 11, 11, 18, 0)), at(2026, 11, 14, 8, 0)), 'earlier');
});

test('orderReportSteps puts a failed backup first, then other failures, then done', () => {
  const ordered = orderReportSteps([
    step({ id: 'missions', state: 'done' }),
    step({ id: 'judge', state: 'failed' }),
    step({ id: 'cleanup', state: 'skipped' }),
    step({ id: 'cli-update', state: 'timeout' }),
    step({ id: 'note-links', state: 'done' }),
    step({ id: 'backup', state: 'failed' }),
  ]);
  assert.deepEqual(ordered.map((s) => s.id), [
    'backup', 'judge', 'cli-update', 'missions', 'cleanup', 'note-links',
  ]);
});

test('shouldShowMorningReport hides dismissed, running, and incomplete rows', () => {
  const now = Date.parse('2026-12-15T08:00:00.000Z');
  assert.equal(shouldShowMorningReport(null, now), false);
  assert.equal(shouldShowMorningReport(run({ state: 'running' }), now), false);
  assert.equal(shouldShowMorningReport(run({ reportDismissed: true }), now), false);
  assert.equal(shouldShowMorningReport(run({ state: 'ready' }), now), true);
  assert.equal(shouldShowMorningReport(run({ state: 'interrupted' }), now), true);
  assert.equal(shouldShowMorningReport(run({ state: 'cancelled' }), now), false, 'stopped on purpose: no report');
});

test('runDurationMs and formatDuration', () => {
  const ms = runDurationMs(run({}));
  assert.equal(ms, 20 * 60_000);
  assert.deepEqual(formatDuration(ms!), { minutes: 20, seconds: 0 });
  assert.deepEqual(formatDuration(65_000), { minutes: 1, seconds: 5 });
});

test('countdownSeconds floors at zero', () => {
  const now = Date.parse('2026-12-14T18:00:10.000Z');
  assert.equal(countdownSeconds('2026-12-14T18:00:25.000Z', now), 15);
  assert.equal(countdownSeconds('2026-12-14T17:59:00.000Z', now), 0);
  assert.equal(countdownSeconds(null, now), null);
});

test('stepCountLabel and isActiveRun', () => {
  assert.deepEqual(stepCountLabel(step({ id: 'missions', state: 'running', done: 5, total: 12 })), {
    done: 5, total: 12,
  });
  assert.equal(stepCountLabel(step({ id: 'judge', state: 'done' })), null);
  assert.equal(isActiveRun(run({ state: 'running' })), true);
  assert.equal(isActiveRun(run({ state: 'ready' })), true);
  assert.equal(isActiveRun(run({ state: 'cancelled' })), false);
});

const baseStatus = {
  configured: true, guardTask: 'g', cliUpdateTask: null, hold: false, current: null, last: null, guard: null, contract: null,
};

test('panelRun shows the active run, or an earlier one only while a cancel still does something', () => {
  const old = run({ state: 'interrupted' });
  assert.equal(panelRun(null), null);
  assert.equal(panelRun({ ...baseStatus, last: old }), null, 'a stale interrupted run is a report, not a panel');
  assert.equal(panelRun({ ...baseStatus, last: old, cancellable: true }), old, 'its guard still counts down');
  const live = run({ id: 'r2', state: 'running' });
  assert.equal(panelRun({ ...baseStatus, current: live, last: live, cancellable: true }), live);
});

test('stepReasonKey knows the daemon reasons and nothing else', () => {
  const key = (detail: string) => stepReasonKey(step({ id: 'judge', state: 'skipped', detail }));
  assert.equal(key('evaluator is off (TIMON_EVALUATION_ENABLED)'), 'judgeOff');
  assert.equal(key('evaluation_judge is not in TIMON_BACKGROUND_MODEL_CALLS'), 'judgeOff');
  assert.equal(key('TIMON_WORKDAY_CLI_UPDATE_TASK is empty'), 'updateTaskNotSet');
  assert.equal(key('interrupted by daemon restart'), 'interrupted');
  assert.equal(key('nothing to judge: no finished job or run waits for an opinion'), 'nothingToJudge');
  assert.equal(key('daily limit of model opinions reached (10 of 10): not asked'), 'judgeLimit');
  assert.equal(key('Exited with code 1: boom'), null);
});
