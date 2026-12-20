/** Every check of the health list in its healthy, its bad and its unmeasurable state. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JournalEntry } from '../start-journal.js';
import type { WorkdayRun, WorkdayStep } from '../workday-end-types.js';
import {
  activeDaysSince, checkBackup, checkDisk, checkDot, checkMemory, checkRestarts, checkSignIns, checkStall, checkWorkday, unexpectedStarts,
  type SignInFact,
} from './checks.js';
import { worstOf } from './types.js';
import { daemonRuns } from '../start-journal.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;
const MB = 1024 ** 2;
const NOW = new Date(2026, 0, 20, 15).getTime();
const BOOT = NOW - 10 * DAY;

/** `count` runs of `everyMs` that each end without a word, then the running one (pid 1). */
function crashes(count: number, everyMs: number, lastStart = NOW - 5 * MIN): JournalEntry[] {
  return Array.from({ length: count + 1 }, (_, i): JournalEntry => ({ e: 'start', t: lastStart - (count - i) * everyMs, pid: i === count ? 1 : 100 + i, boot: BOOT }));
}
const restarts = (journal: JournalEntry[], brake: Parameters<typeof checkRestarts>[0]['brake'] = null) => checkRestarts({ journal, brake, pid: 1, now: NOW });

test('restarts: steady, some, a loop, and no record', () => {
  assert.equal(restarts(crashes(0, 0)).status, 'green');
  assert.equal(restarts(crashes(2, 10 * MIN)).status, 'green', 'one or two are no news');
  assert.equal(restarts(crashes(3, 10 * MIN)).status, 'yellow');
  const loop = restarts(crashes(5, MIN));
  assert.equal(loop.status, 'red');
  assert.deepEqual(loop.message, { code: 'health_restarts_loop', params: { count: 5 } });
  assert.equal(restarts(crashes(5, MIN, NOW - 7 * HOUR)).status, 'yellow', 'hours later it is history');
  assert.equal(restarts(crashes(5, MIN, NOW - 25 * HOUR)).status, 'green');
  assert.equal(restarts([]).status, 'unknown');
  assert.equal(restarts([{ e: 'start', t: NOW, pid: 7, boot: 0 }]).status, 'unknown', 'this daemon left no start: the record is not kept');
});

test('restarts: a stop that was asked for, a computer that went off and a long pause are not counted', () => {
  const run = (end: JournalEntry[], next: Partial<{ t: number; boot: number }> = {}): number =>
    unexpectedStarts(daemonRuns([{ e: 'start', t: NOW - HOUR, pid: 5, boot: BOOT }, ...end, { e: 'start', t: NOW - 50 * MIN, pid: 1, boot: BOOT, ...next }])).length;
  assert.equal(run([]), 1);
  assert.equal(run([{ e: 'end', t: NOW - 51 * MIN, pid: 5, code: 1 }]), 1);
  assert.equal(run([{ e: 'end', t: NOW - 51 * MIN, pid: 5, code: 0 }]), 0);
  assert.equal(run([{ e: 'end', t: NOW - 51 * MIN, pid: 5, code: 75 }]), 0, 'a restore asks for the next start');
  assert.equal(run([], { boot: NOW - 52 * MIN }), 0, 'the computer restarted in between');
  assert.equal(run([], { t: NOW }), 0, 'an hour later a person opened it');
});

test('restarts: many starts of a Timon that already runs are named as that', () => {
  const refused = (count: number): JournalEntry[] => Array.from({ length: count }, (_, i) => ({ e: 'refused', t: NOW - 10 * MIN + i * 1000, pid: 50 + i }));
  assert.equal(restarts([...crashes(0, 0, NOW - 11 * MIN), ...refused(9)]).status, 'green');
  const many = restarts([...crashes(0, 0, NOW - 11 * MIN), ...refused(140)]);
  assert.equal(many.status, 'yellow');
  assert.equal(many.message.code, 'health_restarts_refused');
});

test('restarts: the launcher brake is red until Timon has run for an hour, then yellow for a day', () => {
  const at = NOW - 30 * MIN;
  const up = (since: number): JournalEntry[] => [{ e: 'start', t: NOW - since, pid: 1, boot: BOOT }];
  assert.equal(restarts(up(10 * MIN), { at, restarts: 5 }).status, 'red');
  assert.equal(restarts(up(10 * MIN), { at, restarts: 5 }).message.params.count, 5);
  assert.equal(restarts(up(10 * MIN), { at, restarts: null }).message.code, 'health_restarts_brake_plain');
  assert.equal(restarts(up(5 * HOUR), { at, restarts: 5 }).status, 'red', 'the hour counts from the brake');
  assert.equal(restarts(up(61 * MIN), { at: NOW - 2 * HOUR, restarts: 5 }).status, 'yellow');
  assert.equal(restarts(up(61 * MIN), { at: NOW - 25 * HOUR, restarts: 5 }).status, 'green');
  assert.equal(restarts(up(MIN), { at: NOW - 2 * DAY, restarts: 5 }).status, 'red');
  assert.equal(restarts(up(MIN), { at: NOW - 4 * DAY, restarts: 5 }).status, 'green', 'no note stays for ever');
  assert.equal(restarts([], { at, restarts: 5 }).status, 'red', 'the note counts without a record');
});

test('stall: none, short, long, very long, yesterday, and not watched', () => {
  const look = (stalls: Array<[number, number]>, watchedSince: number | null = NOW - HOUR) =>
    checkStall({ journal: stalls.map(([t, ms]) => ({ e: 'stall', t, pid: 1, ms })), watchedSince, now: NOW });
  assert.equal(look([]).message.code, 'health_stall_ok');
  assert.deepEqual([look([[NOW - HOUR, 7_300]]).status, look([[NOW - HOUR, 7_300]]).message.params.seconds], ['green', 7]);
  assert.equal(look([[NOW - HOUR, 3_000], [NOW - 2 * HOUR, 15_400]]).status, 'yellow');
  const red = look([[NOW - 2 * HOUR, 54_900]]);
  assert.deepEqual([red.status, red.message.params], ['red', { seconds: 55, time: '13:00' }]);
  assert.equal(look([[NOW - DAY, 54_900]]).status, 'green');
  assert.equal(look([], null).status, 'unknown');
  assert.equal(look([], NOW - 10_000).status, 'unknown', 'watched for seconds only');
  assert.equal(look([[NOW - HOUR, 3_000]], null).status, 'unknown', 'not watched now: not fine');
  assert.equal(look([[NOW - HOUR, 54_900]], null).status, 'red', 'a freeze on record counts all the same');
});

test('disk: enough, little, almost none, a small disk, and no figure', () => {
  assert.equal(checkDisk({ free: 45 * GB, total: 475 * GB }).status, 'green');
  assert.equal(checkDisk({ free: 21 * GB, total: 475 * GB }).status, 'green');
  assert.equal(checkDisk({ free: 14 * GB, total: 475 * GB }).status, 'yellow');
  assert.equal(checkDisk({ free: 4 * GB, total: 475 * GB }).status, 'red');
  assert.equal(checkDisk({ free: 8 * GB, total: 64 * GB }).status, 'green');
  assert.equal(checkDisk({ free: 4 * GB, total: 64 * GB }).status, 'yellow');
  assert.equal(checkDisk(null).status, 'unknown');
  assert.equal(checkDisk({ free: 0, total: 0 }).status, 'unknown');
});

test('memory: one low look is not a verdict, three are', () => {
  assert.equal(checkMemory([4 * GB]).status, 'green');
  assert.equal(checkMemory([500 * MB]).status, 'unknown');
  assert.equal(checkMemory([4 * GB, 200 * MB, 200 * MB]).status, 'green', 'it was fine ten minutes ago');
  assert.equal(checkMemory([500 * MB, 200 * MB, 600 * MB]).status, 'yellow');
  assert.equal(checkMemory([100 * MB, 200 * MB, 250 * MB]).status, 'red');
  assert.equal(checkMemory([]).status, 'unknown');
  assert.equal(checkMemory([0]).status, 'unknown');
  assert.equal(checkMemory(null).status, 'off');
});

/** On from `from` days ago until today, every day. */
const everyDay = (from: number): JournalEntry[] => [{ e: 'start', t: NOW - from * DAY, pid: 1, boot: BOOT }, ...Array.from({ length: from + 1 }, (_, i): JournalEntry => ({ e: 'alive', t: NOW - (from - i) * DAY, pid: 1 }))];

test('backup: fresh, old, very old, never, none wanted, and a folder that is not there', () => {
  const look = (newestDays: number | null, over: Partial<Parameters<typeof checkBackup>[0]> = {}) =>
    checkBackup({ by: 'night', reachable: true, newest: newestDays === null ? null : NOW - newestDays * DAY, journal: everyDay(30), now: NOW, ...over });
  assert.equal(look(0).status, 'green');
  assert.equal(look(3).status, 'green', 'two days without one in between');
  assert.equal(look(4).status, 'yellow');
  assert.deepEqual([look(8).status, look(8).message.params.days], ['red', 8]);
  assert.equal(look(null).status, 'red');
  assert.equal(look(null, { journal: everyDay(1) }).status, 'unknown', 'switched on yesterday');
  assert.equal(look(null, { by: null }).status, 'off');
  assert.equal(look(0, { reachable: false }).status, 'unknown');
  assert.notEqual(look(4, { by: 'workday' }).action!.message.code, look(4).action!.message.code);
});

test('backup: days on which Timon was off are not held against it', () => {
  const trip: JournalEntry[] = [
    { e: 'start', t: NOW - 12 * DAY, pid: 2, boot: 0 }, { e: 'end', t: NOW - 10 * DAY, pid: 2, code: 0 },
    { e: 'start', t: NOW - HOUR, pid: 1, boot: 0 },
  ];
  assert.equal(activeDaysSince(NOW - 10 * DAY, trip, NOW), 0);
  assert.equal(checkBackup({ by: 'workday', reachable: true, newest: NOW - 10 * DAY, journal: trip, now: NOW }).status, 'green');
  assert.equal(activeDaysSince(NOW - 10 * DAY, [{ e: 'start', t: NOW - HOUR, pid: 1, boot: 0 }], NOW), 9, 'before the record: unknown days count');
});

const step = (id: WorkdayStep['id'], over: Partial<WorkdayStep> = {}): WorkdayStep => ({ id, state: 'done', ...over } as WorkdayStep);
function workdayRun(steps: WorkdayStep[], over: Partial<WorkdayRun> = {}): WorkdayRun {
  const at = new Date(NOW - 18 * HOUR).toISOString();
  return { id: 'r', state: 'ready', probe: false, startedAt: at, endedAt: at, steps, ...over } as WorkdayRun;
}
const evening = (runs: WorkdayRun[], configured = true) => checkWorkday({ configured, runs, now: NOW });

test('workday: fine, a failed step, a failed backup, cut off, and nothing to look at', () => {
  assert.equal(evening([workdayRun([step('news'), step('backup')])]).status, 'green');
  const news = evening([workdayRun([step('news', { state: 'failed' }), step('cleanup', { state: 'timeout' }), step('backup')])]);
  assert.deepEqual([news.status, news.message.params.steps], ['yellow', 'news, cleanup']);
  assert.equal(evening([workdayRun([step('backup', { state: 'failed' })])]).status, 'red');
  assert.equal(evening([workdayRun([step('backup-check', { state: 'timeout' })])]).status, 'red');
  assert.equal(evening([workdayRun([step('backup')], { state: 'interrupted' })]).status, 'yellow');
  assert.equal(evening([], true).status, 'off');
  assert.equal(evening([workdayRun([step('news', { state: 'failed' })])], false).status, 'off');
  const old = new Date(NOW - 8 * DAY).toISOString();
  assert.equal(evening([workdayRun([step('backup', { state: 'failed' })], { startedAt: old, endedAt: old })]).status, 'off');
});

test('workday: a trial, a cancelled and a running run are passed over; a step the person did not allow is no fault', () => {
  const bad = [step('backup', { state: 'failed' })];
  assert.equal(evening([workdayRun(bad, { probe: true }), workdayRun(bad, { state: 'cancelled' }), workdayRun(bad, { state: 'running' }), workdayRun([step('backup')])]).status, 'green');
  assert.equal(evening([workdayRun([step('news', { state: 'skipped' })])]).status, 'green');
});

test('workday: a step that had work and did none of it counts from the third run in a row', () => {
  const empty = workdayRun([step('judge', { done: 0, total: 4 })]);
  const news = workdayRun([step('news', { result: { news: { repos: 1, releases: 2, proposals: [] } } } as Partial<WorkdayStep>)]);
  assert.equal(evening([empty, empty]).status, 'green');
  assert.deepEqual([evening([empty, empty, empty]).status, evening([empty, empty, empty]).message.params.steps], ['yellow', 'judge']);
  assert.equal(evening([empty, workdayRun([step('judge', { done: 1, total: 4 })]), empty]).status, 'green');
  assert.equal(evening([news, news, news]).message.code, 'health_workday_empty');
  const links = workdayRun([step('note-links', { done: 0, total: 55 })]);
  assert.equal(evening([links, links, links]).status, 'green');
});

test('sign-ins: the main agent is red, another yellow, once it lasts; an answer that is missing is no green', () => {
  const fact = (over: Partial<SignInFact> = {}): SignInFact => ({ name: 'A', main: true, signedIn: true, lasting: false, ...over });
  assert.equal(checkSignIns([fact(), fact({ name: 'B', main: false })]).status, 'green');
  const out = checkSignIns([fact({ signedIn: false, lasting: true })]);
  assert.deepEqual([out.status, out.message.params.name], ['red', 'A']);
  assert.equal(checkSignIns([fact(), fact({ name: 'B', main: false, signedIn: false, lasting: true })]).status, 'yellow');
  assert.equal(checkSignIns([fact({ signedIn: false })]).status, 'unknown', 'one look only');
  assert.equal(checkSignIns([fact(), fact({ signedIn: null })]).status, 'unknown');
  assert.equal(checkSignIns(null).status, 'unknown');
  assert.equal(checkSignIns([]).status, 'off');
});

test('Dot mail: read, not read for half an hour, for two hours, given up, incomplete, and not in use', () => {
  const look = (over: object = {}, looksWithout = 0) =>
    checkDot({ health: { enabled: true, ready: true, lastOkAt: NOW - 3 * MIN, stopped: 0, ...over }, looksWithout, now: NOW });
  assert.equal(look().status, 'green');
  assert.equal(look({}, 5).status, 'green');
  assert.deepEqual([look({ lastOkAt: NOW - 31 * MIN }, 6).status, look({ lastOkAt: NOW - 31 * MIN }, 6).message.params.minutes], ['yellow', 31]);
  assert.equal(look({}, 24).status, 'red');
  assert.equal(look({ stopped: 1, lastOkAt: null }).status, 'red');
  assert.equal(look({ ready: false }).status, 'yellow');
  assert.equal(look({ lastOkAt: null }).status, 'off', 'no order open: nothing is read, and nothing is wrong');
  assert.equal(look({ enabled: false }).status, 'off');
  assert.equal(checkDot({ health: null, looksWithout: 0, now: NOW }).status, 'off');
});

test('the whole is as bad as its worst check, and never green with one that could not be measured', () => {
  assert.equal(worstOf([{ status: 'green' }, { status: 'off' }]), 'green');
  assert.equal(worstOf([{ status: 'green' }, { status: 'unknown' }]), 'unknown');
  assert.equal(worstOf([{ status: 'unknown' }, { status: 'yellow' }]), 'yellow');
  assert.equal(worstOf([{ status: 'red' }, { status: 'yellow' }]), 'red');
});
