/**
 * Client shapes and pure display logic for the end-of-workday (Feierabend) UI.
 */

export type WorkdayStepId =
  | 'missions' | 'judge' | 'cleanup' | 'cli-update' | 'note-links' | 'unsaved' | 'finish' | 'news' | 'memory' | 'dream' | 'adviser' | 'night' | 'backup' | 'backup-check';
export type WorkdayStepState = 'waiting' | 'running' | 'done' | 'failed' | 'skipped' | 'timeout';
export type WorkdayRunState = 'running' | 'ready' | 'cancelled' | 'interrupted';

export type WorkdayStep = {
  id: WorkdayStepId;
  state: WorkdayStepState;
  startedAt: string | null;
  endedAt: string | null;
  detail: string;
  done: number | null;
  total: number | null;
  /** The `unsaved` and `adviser` steps carry a result the report shows. */
  result?: { unsaved?: UnsavedResult; adviser?: AdviserResult } | null;
};

/** What the evening adviser decided (the daemon's `AdviserStepSummary`). A run stored before it existed has none. */
export type AdviserEntry = { kind: 'rule' | 'leftover' | 'idea' | 'note' | 'todo'; decision: string; label: string; reason: string };
export type AdviserResult = {
  rules: { adopted: number; dropped: number; asked: number; waiting: number };
  /**
   * `lost`: leftovers that vanished without a record in the Recycle Bin. `noBin`: leftovers not
   * moved because the Recycle Bin of their drive cannot be relied on. Absent in an older run.
   */
  leftovers: {
    trashed: number; left: number; asked: number; unchecked: number; lost?: number; noBin?: number; parked?: number;
    found?: number; binned?: number; busy?: number; notChecked?: number;
  };
  ideas: { dropped: number; kept: number };
  todos?: { closed: number; kept: number; wouldClose?: number };
  /** Absent in a run stored before the adviser looked at vault duplicates. */
  notes?: { applied: number; dropped: number; asked: number };
  asked: number;
  waitingRules: number;
  entries: AdviserEntry[];
  /** The leftovers that vanished without a record in the Recycle Bin, with their real paths. */
  lostEntries?: { path: string; name: string }[];
  /** The drives whose Recycle Bin cannot be relied on, as the person names them. */
  noBinDrives?: string[];
};

export type UnsavedProject = {
  slug: string;
  state: 'unsaved' | 'unreadable';
  uncommitted: number;
  unpushed: number | null;
  noRemote: boolean;
};

export type UnsavedResult = { checked: number; projects: UnsavedProject[] };

export type WorkdayRun = {
  id: string;
  state: WorkdayRunState;
  probe: boolean;
  startedAt: string;
  endedAt: string | null;
  deadlineAt: string;
  steps: WorkdayStep[];
  reportDismissed: boolean;
};

export type WorkdayGuardState = {
  runId: string;
  state: 'watching' | 'countdown' | 'cancelled' | 'off';
  shutdownAt: string | null;
  reason: string;
  at: string;
};

export type WorkdayEndStatus = {
  configured: boolean;
  guardTask: string | null;
  cliUpdateTask: string | null;
  hold: boolean;
  current: WorkdayRun | null;
  last: WorkdayRun | null;
  guard: WorkdayGuardState | null;
  contract: { runId: string; state: string; probe: boolean; step: string | null; updatedAt: string; deadlineAt: string } | null;
  /** True while a cancel still does something: the active run, or a guard still counting for an earlier one. */
  cancellable?: boolean;
};

const FAIL_STATES = new Set<WorkdayStepState>(['failed', 'timeout']);
const DONE_STATES = new Set<WorkdayStepState>(['done', 'skipped']);

/** Failed steps first (backup failed at the very top), then the done ones. */
export function orderReportSteps(steps: readonly WorkdayStep[]): WorkdayStep[] {
  const failed = steps.filter((s) => FAIL_STATES.has(s.state));
  const isBackup = (s: WorkdayStep): boolean => s.id === 'backup' || s.id === 'backup-check';
  const backupFail = failed.filter(isBackup);
  const otherFail = failed.filter((s) => !isBackup(s));
  const done = steps.filter((s) => DONE_STATES.has(s.state));
  return [...backupFail, ...otherFail, ...done];
}

/** Whether the morning card should show for this finished run. */
export function shouldShowMorningReport(run: WorkdayRun | null | undefined, nowMs: number = Date.now()): boolean {
  if (!run || run.reportDismissed) return false;
  if (run.state === 'running') return false;
  // A cancelled run was stopped on purpose: it needs no report.
  if (run.state !== 'ready' && run.state !== 'interrupted') return false;
  // Show after the run ended (morning or later the same night once ready is past).
  const ended = run.endedAt ? Date.parse(run.endedAt) : NaN;
  if (!Number.isFinite(ended)) return false;
  // Hide while the guard is still in countdown for this run.
  return ended <= nowMs;
}

/** The day a run was started, as seen from now on this computer's calendar. */
export function reportDay(run: WorkdayRun, nowMs: number = Date.now()): 'today' | 'yesterday' | 'earlier' {
  const started = new Date(run.startedAt);
  const now = new Date(nowMs);
  // Calendar days, not 24-hour steps: 23:50 is yesterday ten minutes later, and a clock change moves no day.
  if (started.toDateString() === now.toDateString()) return 'today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return started.toDateString() === yesterday.toDateString() ? 'yesterday' : 'earlier';
}

export function runDurationMs(run: WorkdayRun): number | null {
  const start = Date.parse(run.startedAt);
  const end = run.endedAt ? Date.parse(run.endedAt) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

export function formatDuration(ms: number): { minutes: number; seconds: number } {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  return { minutes: Math.floor(totalSec / 60), seconds: totalSec % 60 };
}

/** Countdown seconds from the guard's shutdownAt, floored at 0. */
export function countdownSeconds(shutdownAt: string | null | undefined, nowMs: number = Date.now()): number | null {
  if (!shutdownAt) return null;
  const at = Date.parse(shutdownAt);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

/** "5 von 12" style progress when both counts exist. */
export function stepCountLabel(step: WorkdayStep): { done: number; total: number } | null {
  if (step.done == null || step.total == null) return null;
  return { done: step.done, total: step.total };
}

export function isActiveRun(run: WorkdayRun | null | undefined): boolean {
  return !!run && (run.state === 'running' || run.state === 'ready');
}

/** The run the panel shows: the one this daemon drives, else an earlier one whose guard still counts down. */
export function panelRun(status: WorkdayEndStatus | null | undefined): WorkdayRun | null {
  if (!status) return null;
  if (isActiveRun(status.current)) return status.current;
  return status.cancellable && status.last ? status.last : null;
}

/** Locale keys (under `maintenance.workdayEnd.reasons`) for the daemon's English step details we know. */
const REASONS: ReadonlyArray<[RegExp, string]> = [
  [/TIMON_EVALUATION_ENABLED|evaluation_judge is not in/, 'judgeOff'],
  [/^nothing to judge/, 'nothingToJudge'],
  [/^daily limit of model opinions reached/, 'judgeLimit'],
  [/TIMON_WORKDAY_CLI_UPDATE_TASK is empty/, 'updateTaskNotSet'],
  [/interrupted by daemon restart/, 'interrupted'],
  [/^cancelled$/, 'cancelled'],
  [/time is kept for the backup/, 'keptForBackup'],
  [/2-hour limit|run reached its time limit/, 'runLimit'],
];

/** A known reason: its locale key under `maintenance.workdayEnd.reasons` and the numbers in its sentence. */
export type StepReason = { key: string; vars: Record<string, number> };

/**
 * The sentences of the steps that tell several things (`evening-thinking.ts`, `unsaved-work.ts`, `upstream-news.ts`, `backup-check.ts`). Their detail joins several
 * with "; ", so each one is mapped on its own. The names after the pattern give the numbers it captures.
 */
const THINKING_REASONS: ReadonlyArray<readonly [RegExp, string, readonly string[]]> = [
  [/^already running, started by its own timer$/, 'thinkingBusy', []],
  [/^switched off \(TIMON_MEMORY_SYNTH_ENABLED\)$/, 'memoryOff', []],
  [/^switched off \(TIMON_DREAM_ENABLED/, 'dreamOff', []],
  [/^facts: not allowed/, 'factsNotAllowed', []],
  [/^facts: (\d+) new fact\(s\) from (\d+) chat\(s\)$/, 'factsCaptured', ['facts', 'chats']],
  [/^facts: nothing new in (\d+) chat\(s\)$/, 'factsNothing', ['chats']],
  [/^facts: too few new messages in (\d+) chat\(s\)$/, 'factsTooFew', ['chats']],
  [/^facts: the call failed for (\d+) chat\(s\)$/, 'factsFailed', ['chats']],
  [/^no new facts$/, 'memoryNoFacts', []],
  [/^too few new facts$/, 'memoryTooFew', []],
  [/^not allowed \(memory_synth/, 'memoryNotAllowed', []],
  [/^not allowed for the rest \(memory_synth/, 'memoryNotAllowedRest', []],
  [/^all (\d+) call\(s\) failed$/, 'memoryAllFailed', ['calls']],
  [/^(\d+) proposal\(s\) for (\d+) project\(s\)$/, 'memoryProposals', ['proposals', 'projects']],
  [/^nothing to propose after (\d+) call\(s\)$/, 'memoryNothing', ['calls']],
  [/^(\d+) of (\d+) call\(s\) failed$/, 'memorySomeFailed', ['failed', 'calls']],
  [/^time limit reached before the first call$/, 'timeLimitFirst', []],
  [/^time limit reached$/, 'thinkingTimeLimit', []],
  [/^nothing to think about$/, 'dreamNothing', []],
  [/^(\d+) old item\(s\) of removed or test projects closed$/, 'finishClosed', ['items']],
  [/^nothing old to close$/, 'finishNothing', []],
  [/^(\d+) project\(s\) secured$/, 'finishSecured', ['projects']],
  [/^(\d+) project\(s\) copied only to the same drive$/, 'finishSameDrive', ['projects']],
  [/^(\d+) project\(s\) could not be secured$/, 'finishNotSecured', ['projects']],
  [/^(\d+) project\(s\) not looked at$/, 'finishNotLooked', ['projects']],
  [/^(\d+) file\(s\) left out of the copies$/, 'finishLeftOut', ['files']],
  [/^no project is a git repository$/, 'unsavedNoRepo', []],
  [/^nothing unsaved in (\d+) project\(s\)$/, 'unsavedNothing', ['projects']],
  [/^(\d+) of (\d+) project\(s\) with unsaved work$/, 'unsavedSome', ['withWork', 'projects']],
  [/^(\d+) project\(s\) without a remote$/, 'unsavedNoRemote', ['projects']],
  [/^(\d+) project\(s\) could not be read$/, 'unsavedUnreadable', ['projects']],
  [/^switched off \(TIMON_EVENING_ADVISER_ENABLED\)$/, 'adviserOff', []],
  [/^switched off \(TIMON_EVALUATION_DAILY_MODEL_CALLS is 0\)$/, 'adviserNoCalls', []],
  [/^not allowed \(evaluation_judge is not in/, 'adviserNotAllowed', []],
  [/^adviser: not allowed \(evaluation_judge was withdrawn\)$/, 'adviserWithdrawn', []],
  [/^nothing waits for the adviser$/, 'adviserNothing', []],
  [/^adviser: (\d+) leftover\(s\) put aside without an answer$/, 'adviserParked', ['parked']],
  [/^adviser: (\d+) open item\(s\) closed as built$/, 'adviserBuilt', ['items']],
  [/^adviser: (\d+) open item\(s\) would be closed as built \(report only\)$/, 'adviserWouldClose', ['items']],
  [/^adviser: all (\d+) call\(s\) failed$/, 'adviserAllFailed', ['calls']],
  [/^adviser: (\d+) of (\d+) call\(s\) failed$/, 'adviserSomeFailed', ['failed', 'calls']],
  [/^night shift is off/, 'nightOff', []],
  [/^trial run: no night shift$/, 'nightTrial', []],
  [/^not enough time left for a night shift$/, 'nightNoTime', []],
  [/^report written$/, 'nightReport', []],
  [/^nothing was done$/, 'nightNothingDone', []],
  [/^no report: /, 'nightNoReport', []],
  [/^finished: /, 'nightDone', []],
  [/^proposal prepared: /, 'nightPrepared', []],
  [/^not finished/, 'nightNotDone', []],
  [/^main line of .+ changed during the night$/, 'nightMainChanged', []],
  [/^no repositories are watched/, 'newsNoWatch', []],
  [/^GitHub could not be read(?: \(.*\))?$/, 'newsGithub', []],
  [/^no new release since the last look$/, 'newsNone', []],
  [/^(\d+) new release\(s\) not reviewed: not allowed/, 'newsNotAllowed', ['releases']],
  [/^the call failed$/, 'newsCallFailed', []],
  [/^the answer could not be read$/, 'newsAnswer', []],
  [/^(\d+) proposal\(s\) from (\d+) new release\(s\)$/, 'newsProposals', ['proposals', 'releases']],
  [/^nothing that helps Timon in (\d+) new release\(s\)$/, 'newsNothing', ['releases']],
  [/^notes of (\d+) release\(s\) were cut$/, 'newsCut', ['releases']],
  [/^(\d+) repeat\(s\) left out$/, 'newsRepeats', ['repeats']],
  [/^(\d+) repo\(s\) could not be read(?: \(.*\))?$/, 'newsPartial', ['repos']],
  [/^archive read to its end$/, 'checkRead', []],
  [/^database copy passes the quick check$/, 'checkQuick', []],
  [/^row counts match in (\d+) table\(s\)$/, 'checkCounts', ['tables']],
  [/^not a full restore test$/, 'checkNotRestore', []],
  [/^archive could not be read to its end/, 'checkUnreadable', []],
  [/^archive holds no database copy/, 'checkNoDb', []],
  [/^database copy failed the quick check/, 'checkQuickFailed', []],
  [/^row counts differ from the snapshot/, 'checkCountsDiffer', []],
  [/^the check could not run/, 'checkCouldNot', []],
  [/^not enough free space for the check/, 'checkNoSpace', []],
  [/^no new archive to check/, 'checkNoArchive', []],
  [/^archive missing or empty/, 'checkMissing', []],
  [/^improve: not allowed/, 'dreamImproveNotAllowed', []],
  [/^improve: no recent work$/, 'dreamNoRecentWork', []],
  [/^improve: all (\d+) call\(s\) failed$/, 'dreamImproveFailed', ['calls']],
  [/^improve: (\d+) proposal\(s\) for (\d+) project\(s\)$/, 'dreamImproveProposals', ['proposals', 'projects']],
  [/^improve: nothing new after (\d+) call\(s\)$/, 'dreamImproveNothing', ['calls']],
  [/^improve: (\d+) of (\d+) call\(s\) failed$/, 'dreamImproveSomeFailed', ['failed', 'calls']],
  [/^improve: projects chosen by work of the last 7 days$/, 'dreamByRecentWork', []],
  [/^opportunity: not allowed/, 'dreamOpportunityNotAllowed', []],
  [/^opportunity: skipped, no objectives and no ideas to go on$/, 'dreamOpportunitySkipped', []],
  [/^opportunity: switched off/, 'dreamOpportunityOff', []],
  [/^opportunity: the call failed$/, 'dreamOpportunityFailed', []],
  [/^opportunity: (\d+) proposal\(s\)$/, 'dreamOpportunityProposals', ['proposals']],
  [/^opportunity: nothing new$/, 'dreamOpportunityNothing', []],
];

function thinkingReason(sentence: string): StepReason | null {
  for (const [pattern, key, names] of THINKING_REASONS) {
    const match = pattern.exec(sentence);
    if (match) return { key, vars: Object.fromEntries(names.map((name, i) => [name, Number(match[i + 1])])) };
  }
  return null;
}

function generalReasonKey(text: string): string | null {
  for (const [pattern, key] of REASONS) if (pattern.test(text)) return key;
  return null;
}

/**
 * Every known reason a step's detail holds, in order. The thinking steps tell several things in one detail
 * (joined with "; "), each mapped on its own; a sentence not known is left out, the daemon's wording is only a hint.
 */
const MULTI_SENTENCE_STEPS: ReadonlySet<WorkdayStepId> = new Set(['memory', 'dream', 'adviser', 'night', 'unsaved', 'finish', 'news', 'backup-check']);

export function stepReasons(step: WorkdayStep): StepReason[] {
  if (!MULTI_SENTENCE_STEPS.has(step.id)) {
    const key = generalReasonKey(step.detail);
    return key ? [{ key, vars: {} }] : [];
  }
  const out: StepReason[] = [];
  for (const sentence of step.detail.split('; ')) {
    const known = thinkingReason(sentence);
    if (known) { out.push(known); continue; }
    const key = generalReasonKey(sentence);
    if (key) out.push({ key, vars: {} });
  }
  return out;
}

/** Short reason key for a step's detail, or null when the detail is not one we know. */
export function stepReasonKey(step: WorkdayStep): string | null {
  return stepReasons(step)[0]?.key ?? null;
}

/**
 * The count line above the folded project list of the `unsaved` step. A project that could
 * not be read is counted on its own: it is never part of "saved", and the folded list must
 * not hide it. Null when the step lists no project.
 */
export function unsavedSummary(step: WorkdayStep): { total: number; unreadable: number } | null {
  const projects = step.result?.unsaved?.projects ?? [];
  if (projects.length === 0) return null;
  return { total: projects.length, unreadable: projects.filter((p) => p.state === 'unreadable').length };
}

/** One figure of the adviser's summary line: its locale key under `maintenance.workdayEnd.adviser.summary` and the count. */
export type AdviserSummaryPart = { key: 'found' | 'binned' | 'busy' | 'notChecked' | 'adopted' | 'dropped' | 'trashed' | 'parked' | 'left' | 'ideasDropped' | 'built' | 'wouldClose' | 'notesApplied' | 'notesDropped' | 'asked'; count: number };

/**
 * The figures of the adviser's one-line summary ("12 rules adopted, 9 dropped, 99 leftovers in the
 * bin, 1 question for you"), the ones that are not zero, in that order. Empty for a run stored before the
 * adviser existed, and when it decided nothing.
 */
export function adviserSummaryParts(step: WorkdayStep): AdviserSummaryPart[] {
  const r = step.result?.adviser;
  if (!r) return [];
  const parts: AdviserSummaryPart[] = [
    { key: 'adopted', count: r.rules.adopted },
    { key: 'dropped', count: r.rules.dropped },
    { key: 'found', count: r.leftovers.found ?? 0 },
    { key: 'trashed', count: r.leftovers.trashed },
    { key: 'binned', count: r.leftovers.binned ?? 0 },
    { key: 'busy', count: r.leftovers.busy ?? 0 },
    { key: 'notChecked', count: r.leftovers.notChecked ?? 0 },
    { key: 'parked', count: r.leftovers.parked ?? 0 },
    { key: 'left', count: r.leftovers.left },
    { key: 'ideasDropped', count: r.ideas.dropped },
    { key: 'built', count: r.todos?.closed ?? 0 },
    { key: 'wouldClose', count: r.todos?.wouldClose ?? 0 },
    { key: 'notesApplied', count: r.notes?.applied ?? 0 },
    { key: 'notesDropped', count: r.notes?.dropped ?? 0 },
    { key: 'asked', count: r.asked },
  ];
  return parts.filter((p) => p.count > 0);
}

/** The decisions behind the summary, to unfold: none for a run that has none stored. */
export function adviserEntries(step: WorkdayStep): AdviserEntry[] {
  return step.result?.adviser?.entries ?? [];
}

/**
 * What went wrong with the Recycle Bin in the adviser's step, or null when nothing did. It is
 * never folded away with the decisions: `lost` counts leftovers that are gone without a record
 * in the bin (their paths in `lostPaths`), `noBin` the ones that stayed because the bin of
 * their drive cannot be relied on (`drives` names those drives, empty when none was stored).
 */
export type AdviserBinTrouble = { lost: number; lostPaths: string[]; noBin: number; drives: string };

export function adviserBinTrouble(step: WorkdayStep): AdviserBinTrouble | null {
  const r = step.result?.adviser;
  if (!r) return null;
  const lostPaths = (r.lostEntries ?? []).map((e) => e.path).filter((p) => typeof p === 'string' && p.length > 0);
  // The count and the list are stored apart: the larger one is what the person must hear of.
  const lost = Math.max(r.leftovers.lost ?? 0, lostPaths.length);
  const noBin = r.leftovers.noBin ?? 0;
  if (lost === 0 && noBin === 0) return null;
  return { lost, lostPaths, noBin, drives: (r.noBinDrives ?? []).filter((d) => d.length > 0).join(', ') };
}

/** Translation keys of the step names and states (the end-of-day box and the morning briefing). */
export const STEP_LABEL: Record<WorkdayStepId, string> = {
  missions: 'maintenance.workdayEnd.steps.missions',
  judge: 'maintenance.workdayEnd.steps.judge',
  cleanup: 'maintenance.workdayEnd.steps.cleanup',
  'cli-update': 'maintenance.workdayEnd.steps.cliUpdate',
  'note-links': 'maintenance.workdayEnd.steps.noteLinks',
  unsaved: 'maintenance.workdayEnd.steps.unsaved',
  news: 'maintenance.workdayEnd.steps.news',
  memory: 'maintenance.workdayEnd.steps.memory',
  dream: 'maintenance.workdayEnd.steps.dream',
  adviser: 'maintenance.workdayEnd.steps.adviser',
  night: 'maintenance.workdayEnd.steps.night',
  finish: 'maintenance.workdayEnd.steps.finish',
  backup: 'maintenance.workdayEnd.steps.backup',
  'backup-check': 'maintenance.workdayEnd.steps.backupCheck',
};

export const STATE_LABEL: Record<WorkdayStep['state'], string> = {
  waiting: 'maintenance.workdayEnd.stepState.waiting',
  running: 'maintenance.workdayEnd.stepState.running',
  done: 'maintenance.workdayEnd.stepState.done',
  failed: 'maintenance.workdayEnd.stepState.failed',
  skipped: 'maintenance.workdayEnd.stepState.skipped',
  timeout: 'maintenance.workdayEnd.stepState.timeout',
};
