/**
 * Pure display logic for the Feierabend panel.
 *
 * `npm test -- src/lib/workday-end.test.ts`
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { lookup, readLocaleDictionary } from '../../scripts/build-locales.mjs';
import { translate } from './i18n-core';
import {
  adviserBinTrouble,
  adviserEntries,
  adviserSummaryParts,
  countdownSeconds,
  formatDuration,
  isActiveRun,
  orderReportSteps,
  panelRun,
  reportDay,
  stepReasonKey,
  stepReasons,
  runDurationMs,
  shouldShowMorningReport,
  STEP_LABEL,
  stepCountLabel,
  unsavedSummary,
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

// What the daemon's two thinking steps say (orchestrator/src/evening-thinking.ts, tested there).
const THINKING_SENTENCES: ReadonlyArray<readonly [WorkdayStep['id'], string]> = [
  ['memory', 'already running, started by its own timer'],
  ['memory', 'switched off (TIMON_MEMORY_SYNTH_ENABLED)'],
  ['memory', 'no new facts'],
  ['memory', 'too few new facts'],
  ['memory', 'not allowed (memory_synth is not in TIMON_BACKGROUND_MODEL_CALLS)'],
  ['memory', 'all 2 call(s) failed'],
  ['memory', '3 proposal(s) for 2 project(s)'],
  ['memory', 'nothing to propose after 2 call(s)'],
  ['memory', '3 proposal(s) for 2 project(s); 1 of 2 call(s) failed; not allowed for the rest (memory_synth was withdrawn); time limit reached'],
  ['memory', 'time limit reached before the first call'],
  ['dream', 'switched off (TIMON_DREAM_ENABLED or the Dreams switch)'],
  ['dream', 'improve: not allowed (dream_improve is not in TIMON_BACKGROUND_MODEL_CALLS); opportunity: not allowed (dream_opportunity is not in TIMON_BACKGROUND_MODEL_CALLS)'],
  ['dream', 'improve: no recent work; opportunity: skipped, no objectives and no ideas to go on'],
  ['dream', 'improve: all 2 call(s) failed; opportunity: the call failed'],
  ['dream', 'improve: 3 proposal(s) for 2 project(s); improve: 1 of 2 call(s) failed; improve: projects chosen by work of the last 7 days; opportunity: 1 proposal(s)'],
  ['dream', 'improve: nothing new after 2 call(s); opportunity: nothing new'],
  ['dream', 'opportunity: switched off (TIMON_DREAM_OPP_MAX is 0); time limit reached'],
  ['dream', 'nothing to think about'],
  ['dream', 'left out: the time is kept for the backup'],
  ['memory', 'interrupted by daemon restart'],
  // unsaved-work.ts
  ['unsaved', 'no project is a git repository'],
  ['unsaved', 'nothing unsaved in 4 project(s)'],
  ['unsaved', '2 of 5 project(s) with unsaved work; 1 project(s) without a remote; 1 project(s) could not be read; time limit reached'],
  ['unsaved', '3 project(s) could not be read'],
  // evening-adviser.ts
  ['adviser', 'switched off (TIMON_EVENING_ADVISER_ENABLED)'],
  ['adviser', 'switched off (TIMON_EVALUATION_DAILY_MODEL_CALLS is 0)'],
  ['adviser', 'not allowed (evaluation_judge is not in TIMON_BACKGROUND_MODEL_CALLS)'],
  ['adviser', 'nothing waits for the adviser'],
  ['adviser', 'adviser: all 2 call(s) failed'],
  ['adviser', 'adviser: 1 of 3 call(s) failed; adviser: not allowed (evaluation_judge was withdrawn); time limit reached'],
  ['adviser', 'left out: the time is kept for the backup'],
  // upstream-news.ts
  ['news', 'no repositories are watched (TIMON_BRIEFING_WATCH is empty)'],
  ['news', 'GitHub could not be read'],
  ['news', 'GitHub could not be read (o/a: network_error, o/b: http_404)'],
  ['news', 'nothing that helps Timon in 2 new release(s); 1 repo(s) could not be read (openai/codex: limit_exceeded)'],
  ['news', 'no new release since the last look; 1 repo(s) could not be read'],
  ['news', '3 new release(s) not reviewed: not allowed (upstream_review is not in TIMON_BACKGROUND_MODEL_CALLS)'],
  ['news', '2 proposal(s) from 4 new release(s)'],
  ['news', 'nothing that helps Timon in 4 new release(s)'],
  ['news', 'nothing that helps Timon in 2 new release(s); notes of 1 release(s) were cut; 3 repeat(s) left out'],
  ['news', 'the call failed'],
  ['news', 'the answer could not be read'],
  // backup-check.ts and the step around it
  ['backup-check', 'archive read to its end; database copy passes the quick check; row counts match in 5 table(s); not a full restore test'],
  ['backup-check', 'archive could not be read to its end (unexpected end of file); not a full restore test'],
  ['backup-check', 'archive holds no database copy (tar: not found); not a full restore test'],
  ['backup-check', 'database copy failed the quick check (row 3 missing); not a full restore test'],
  ['backup-check', 'row counts differ from the snapshot (missions: 3 in the archive, 5 now); not a full restore test'],
  ['backup-check', 'the check could not run (boom)'],
  ['backup-check', 'not enough free space for the check (1 MiB free, about 90 MiB needed); not a full restore test'],
  ['backup-check', 'no new archive to check: the backup did not finish'],
  ['backup-check', 'archive missing or empty'],
  ['backup-check', 'time limit reached'],
];

test('a failed backup check is listed with the backup, before other failures', () => {
  const ordered = orderReportSteps([
    step({ id: 'missions', state: 'failed' }),
    step({ id: 'backup', state: 'done' }),
    step({ id: 'backup-check', state: 'failed' }),
  ]);
  assert.deepEqual(ordered.map((s) => s.id), ['backup-check', 'missions', 'backup']);
});

test('stepReasons maps every sentence of the memory and dream steps, with its numbers', () => {
  const reasons = (id: WorkdayStep['id'], detail: string) => stepReasons(step({ id, state: 'done', detail }));
  assert.deepEqual(reasons('memory', '3 proposal(s) for 2 project(s); 1 of 2 call(s) failed; time limit reached'), [
    { key: 'memoryProposals', vars: { proposals: 3, projects: 2 } },
    { key: 'memorySomeFailed', vars: { failed: 1, calls: 2 } },
    { key: 'thinkingTimeLimit', vars: {} },
  ]);
  assert.deepEqual(reasons('memory', 'facts: 4 new fact(s) from 2 chat(s); facts: too few new messages in 1 chat(s); facts: nothing new in 3 chat(s); facts: the call failed for 1 chat(s); facts: not allowed (fact_capture is not in TIMON_BACKGROUND_MODEL_CALLS)'), [
    { key: 'factsCaptured', vars: { facts: 4, chats: 2 } },
    { key: 'factsTooFew', vars: { chats: 1 } },
    { key: 'factsNothing', vars: { chats: 3 } },
    { key: 'factsFailed', vars: { chats: 1 } },
    { key: 'factsNotAllowed', vars: {} },
  ]);
  assert.deepEqual(reasons('dream', 'improve: no recent work; opportunity: skipped, no objectives and no ideas to go on').map((r) => r.key),
    ['dreamNoRecentWork', 'dreamOpportunitySkipped']);
  assert.equal(stepReasonKey(step({ id: 'memory', state: 'skipped', detail: 'no new facts' })), 'memoryNoFacts');
  assert.deepEqual(reasons('dream', 'a sentence nobody knows'), []);
  for (const [id, detail] of THINKING_SENTENCES) {
    const known = reasons(id, detail);
    assert.equal(known.length, detail.split('; ').length, `every sentence of "${detail}" is known`);
  }
});

test('every thinking reason and step label reads in de, en and fr with the same numbers', () => {
  const root = join(process.cwd(), 'src', 'locales');
  const labels = ['memory', 'dream', 'adviser', 'unsaved', 'news', 'backupCheck'] as const;
  for (const tag of ['en', 'de', 'fr']) {
    const dictionary = readLocaleDictionary(join(root, tag));
    const layer = { tag, dictionary };
    for (const id of labels) assert.ok(lookup(dictionary, `maintenance.workdayEnd.steps.${id}`), `${tag}: step ${id}`);
    for (const [id, detail] of THINKING_SENTENCES) {
      for (const reason of stepReasons(step({ id, state: 'done', detail }))) {
        const key = `maintenance.workdayEnd.reasons.${reason.key}`;
        assert.equal(typeof lookup(dictionary, key), 'string', `${tag}: ${key}`);
        const text = translate([layer], key, reason.vars) ?? '';
        assert.ok(text.length > 0 && !/[{}]/.test(text), `${tag}: ${key} renders: ${text}`);
        for (const value of Object.values(reason.vars)) assert.match(text, new RegExp(`\\b${value}\\b`), `${tag}: ${key} shows ${value}`);
      }
    }
  }
});

test('the unsaved step folds to a count; an unreadable project stays in it and is never saved', () => {
  const unsaved = (projects: NonNullable<NonNullable<WorkdayStep['result']>['unsaved']>['projects']): WorkdayStep =>
    step({ id: 'unsaved', state: 'done', result: { unsaved: { checked: projects.length, projects } } });
  assert.equal(unsavedSummary(step({ id: 'unsaved', state: 'done' })), null);
  assert.equal(unsavedSummary(unsaved([])), null);
  assert.deepEqual(unsavedSummary(unsaved([
    { slug: 'a', state: 'unsaved', uncommitted: 2, unpushed: 0, noRemote: false },
    { slug: 'b', state: 'unreadable', uncommitted: 0, unpushed: null, noRemote: false },
    { slug: 'c', state: 'unreadable', uncommitted: 0, unpushed: null, noRemote: true },
  ])), { total: 3, unreadable: 2 });
});

test('the Feierabend box stays inside the window; only the step list scrolls', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'cockpit', 'workday-end-panel.tsx'), 'utf8');
  // The running panel keeps a height bound to the window and a column layout.
  assert.match(source, /BOX_CLASS = '[^']*max-h-\[calc\(100dvh-[\d.]+rem\)\][^']*flex-col/);
  assert.equal((source.match(/\$\{BOX_CLASS\}/g) ?? []).length, 1);
  // The title row never shrinks away; the list is the one scrolling part.
  assert.match(source, /HEAD_CLASS = '[^']*shrink-0/);
  assert.match(source, /LIST_CLASS = 'min-h-0[^']*overflow-y-auto/);
  assert.equal((source.match(/className=\{HEAD_CLASS\}/g) ?? []).length, 1);
  assert.equal((source.match(/className=\{LIST_CLASS\}/g) ?? []).length, 1);
  // The morning report card lives in morning-briefing-card.tsx now.
  assert.doesNotMatch(source, /MorningReport|workday-end-report/);
  // The folded details are a real button with its state, and the open state lives in the row.
  assert.match(source, /aria-expanded=\{open\}/);
  assert.match(source, /const \[open, setOpen\] = useState\(false\)/);
});

test('the morning briefing card is a bounded overlay with speak and seen actions', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'cockpit', 'morning-briefing-card.tsx'), 'utf8');
  assert.match(source, /max-h-\[calc\(100dvh-2rem\)\]/);
  assert.match(source, /data-testid="morning-briefing-card"/);
  assert.match(source, /briefing-speak|speakBriefing/);
  assert.match(source, /\/api\/ui\/briefing\/archive\/.*\/seen/);
  assert.match(source, /own-scratch-leftovers\/trash/);
});

test('the folded-details texts read in en, de and fr with the numbers', () => {
  const root = join(process.cwd(), 'src', 'locales');
  for (const tag of ['en', 'de', 'fr']) {
    const dictionary = readLocaleDictionary(join(root, tag));
    const layer = { tag, dictionary };
    for (const key of ['unsavedShow', 'unsavedShowUnreadable', 'unsavedHide']) {
      const path = `maintenance.workdayEnd.${key}`;
      assert.equal(typeof lookup(dictionary, path), 'string', `${tag}: ${path}`);
      const text = translate([layer], path, { count: 7, unreadable: 3 }) ?? '';
      assert.ok(text.length > 0 && !/[{}]/.test(text), `${tag}: ${path} renders: ${text}`);
    }
    assert.match(translate([layer], 'maintenance.workdayEnd.unsavedShowUnreadable', { count: 7, unreadable: 3 }) ?? '', /\b3\b/);
  }
});

test('the adviser step folds to one line of figures, shows only what is not zero, and an older run has none', () => {
  const adviser = (over: Partial<NonNullable<NonNullable<WorkdayStep['result']>['adviser']>> = {}): WorkdayStep => step({
    id: 'adviser', state: 'done',
    result: {
      adviser: {
        rules: { adopted: 12, dropped: 9, asked: 1, waiting: 0 },
        leftovers: { trashed: 99, left: 0, asked: 0, unchecked: 0 },
        ideas: { dropped: 0, kept: 0 },
        asked: 1, waitingRules: 0,
        entries: [{ kind: 'rule', decision: 'adopt', label: 'Run the formatter.', reason: 'general' }],
        ...over,
      },
    },
  });
  assert.deepEqual(adviserSummaryParts(adviser()), [
    { key: 'adopted', count: 12 }, { key: 'dropped', count: 9 }, { key: 'trashed', count: 99 }, { key: 'asked', count: 1 },
  ]);
  assert.deepEqual(adviserSummaryParts(adviser({ notes: { applied: 2, dropped: 1, asked: 0 } })).filter((p) => p.key.startsWith('notes')), [
    { key: 'notesApplied', count: 2 }, { key: 'notesDropped', count: 1 },
  ]);
  assert.equal(adviserEntries(adviser()).length, 1);
  assert.deepEqual(adviserSummaryParts(step({ id: 'adviser', state: 'done' })), [], 'a run stored before it existed');
  assert.deepEqual(adviserEntries(step({ id: 'adviser', state: 'done' })), []);
  // Every figure reads in the three languages with its number.
  const root = join(process.cwd(), 'src', 'locales');
  for (const tag of ['en', 'de', 'fr']) {
    const dictionary = readLocaleDictionary(join(root, tag));
    for (const part of adviserSummaryParts(adviser({ ideas: { dropped: 2, kept: 0 }, notes: { applied: 3, dropped: 2, asked: 0 }, leftovers: { trashed: 99, left: 3, asked: 0, unchecked: 0 } }))) {
      const key = `maintenance.workdayEnd.adviser.summary.${part.key}`;
      const text = translate([{ tag, dictionary }], key, { count: part.count }) ?? '';
      assert.match(text, new RegExp(`\\b${part.count}\\b`), `${tag}: ${key}: ${text}`);
    }
    for (const key of ['summary.nothing', 'show', 'hide', 'waiting', 'kind.rule', 'kind.leftover', 'kind.idea', 'kind.note', 'decision.apply', 'decision.adopt', 'decision.drop', 'decision.ask', 'decision.trash', 'decision.leave', 'decision.keep']) {
      assert.equal(typeof lookup(dictionary, `maintenance.workdayEnd.adviser.${key}`), 'string', `${tag}: ${key}`);
    }
  }
});

test('the step list of the panel names the adviser', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'cockpit', 'workday-end-panel.tsx'), 'utf8');
  assert.equal(STEP_LABEL.adviser, 'maintenance.workdayEnd.steps.adviser');
  assert.match(source, /STEP_LABEL\[step\.id\]/);
  assert.match(source, /workday-adviser-toggle/);
  assert.match(source, /aria-expanded=\{open\}/);
});

test('trouble with the Recycle Bin is never folded away: lost leftovers with their paths, a drive without a bin by its name (Wrong: "0 leftovers moved" and nothing else)', () => {
  type Adviser = NonNullable<NonNullable<WorkdayStep['result']>['adviser']>;
  const adviser = (over: Partial<Adviser> = {}): WorkdayStep => step({
    id: 'adviser', state: 'failed',
    result: {
      adviser: {
        rules: { adopted: 0, dropped: 0, asked: 0, waiting: 0 },
        leftovers: { trashed: 3, left: 0, asked: 0, unchecked: 5 },
        ideas: { dropped: 0, kept: 0 },
        asked: 0, waitingRules: 0, entries: [],
        ...over,
      },
    },
  });
  assert.equal(adviserBinTrouble(step({ id: 'adviser', state: 'done' })), null, 'a run stored before the adviser existed');
  assert.equal(adviserBinTrouble(adviser()), null, 'a run stored before losses were counted');
  assert.equal(adviserBinTrouble(adviser({ leftovers: { trashed: 3, left: 0, asked: 0, unchecked: 0, lost: 0, noBin: 0 }, lostEntries: [], noBinDrives: [] })), null);
  assert.deepEqual(
    adviserBinTrouble(adviser({
      leftovers: { trashed: 3, left: 0, asked: 0, unchecked: 5, lost: 1, noBin: 0 },
      lostEntries: [{ path: 'E:\\work\\tmp\\a.log', name: 'a.log' }], noBinDrives: ['E:'],
    })),
    { lost: 1, lostPaths: ['E:\\work\\tmp\\a.log'], noBin: 0, drives: 'E:' },
  );
  assert.deepEqual(
    adviserBinTrouble(adviser({ leftovers: { trashed: 0, left: 0, asked: 0, unchecked: 0, lost: 0, noBin: 60 }, noBinDrives: ['E:', 'F:'] })),
    { lost: 0, lostPaths: [], noBin: 60, drives: 'E:, F:' },
  );
  // A list stored without its count still counts: nothing lost is ever shown as nothing.
  assert.equal(adviserBinTrouble(adviser({ lostEntries: [{ path: 'E:\\x', name: 'x' }] }))?.lost, 1);

  const root = join(process.cwd(), 'src', 'locales');
  for (const tag of ['en', 'de', 'fr']) {
    const dictionary = readLocaleDictionary(join(root, tag));
    const layer = [{ tag, dictionary }];
    for (const count of [1, 2]) {
      const lost = translate(layer, 'maintenance.workdayEnd.adviser.lost', { count }) ?? '';
      assert.ok(lost.length > 0 && !/[{}]/.test(lost), `${tag}: lost renders: ${lost}`);
      assert.match(lost, new RegExp(`\\b${count}\\b`), `${tag}: ${lost}`);
    }
    const noBin = translate(layer, 'maintenance.workdayEnd.adviser.noBin', { drives: 'E:', count: 60 }) ?? '';
    assert.ok(!/[{}]/.test(noBin) && /\b60\b/.test(noBin) && noBin.includes('E:'), `${tag}: ${noBin}`);
    for (const key of ['lostStop', 'someDrive', 'decision.lost']) {
      assert.equal(typeof lookup(dictionary, `maintenance.workdayEnd.adviser.${key}`), 'string', `${tag}: ${key}`);
    }
  }

  // The panel shows it as an alert above the folded decisions, each path on its own line.
  const source = readFileSync(join(process.cwd(), 'src', 'components', 'cockpit', 'workday-end-panel.tsx'), 'utf8');
  assert.match(source, /role="alert" data-testid="workday-adviser-lost"/);
  assert.match(source, /data-testid="workday-adviser-lost-path"/);
  assert.match(source, /data-testid="workday-adviser-no-bin"/);
  assert.ok(source.indexOf('workday-adviser-lost') < source.indexOf('workday-adviser-toggle'), 'not behind the fold');
});

test('the two newer sentences of the finish and adviser steps are known, and named in every language that has the panel', () => {
  const reasons = (id: WorkdayStep['id'], detail: string) => stepReasons(step({ id, state: 'done', detail }));
  assert.deepEqual(reasons('finish', 'nothing old to close; 2 project(s) not looked at').map((r) => r.key), ['finishNothing', 'finishNotLooked']);
  assert.deepEqual(reasons('adviser', 'adviser: 3 open item(s) would be closed as built (report only)').map((r) => r.key), ['adviserWouldClose']);
  for (const tag of ['en', 'de', 'fr']) {
    const layer = [{ tag, dictionary: readLocaleDictionary(join(process.cwd(), 'src', 'locales', tag)) }];
    for (const key of ['reasons.finishNotLooked', 'reasons.adviserWouldClose', 'adviser.decision.would_close', 'adviser.summary.wouldClose']) {
      const text = translate(layer, `maintenance.workdayEnd.${key}`, { projects: 2, items: 2, count: 2 }) ?? '';
      assert.ok(text.length > 0 && !/[{}]/.test(text), `${tag}: ${key}: ${text}`);
    }
  }
});
