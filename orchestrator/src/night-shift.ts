/**
 * The night shift: the `night` step of the end-of-workday run. The General works on exactly one
 * thing for at most the step's time, then everything it runs is stopped. Whatever happens here, the
 * backup and the power-off follow, and only a checked result is ever called finished.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './agent.js';
import { briefingReader } from './briefing-reader.js';
import { dbApi } from './db.js';
import { pausedProjects } from './evening-todos.js';
import { execFileHost } from './host/index.js';
import { mainAgentName } from './main-agent.js';
import { nightConversation, type NightConversation } from './night-shift-conversation.js';
import { nightBrowses } from './night-shift-guard.js';
import { buildNightPrompt, nightReminder } from './night-shift-prompt.js';
import { readNightResult, RESULT_FILE, type VideoFacts } from './night-shift-result.js';
import {
  createNightRun, getNightRun, planNight, recentTitles, runningNights, updateNightRun,
  type NightMode, type NightPatch, type NightRun,
} from './night-shift-store.js';
import { TIMON_HOME } from './paths.js';
import { projectRepositories } from './project-repositories.js';
import { listProjects } from './projects.js';
import { settingStr } from './settings.js';

export const NIGHT_LIMIT_MS: Readonly<Record<NightMode, number>> = { on: 120 * 60_000, report: 10 * 60_000 };
/** Left after the conversation, inside the step's time, to compare the projects and read the result. */
const NIGHT_MARGIN_MS: Readonly<Record<NightMode, number>> = { on: 5 * 60_000, report: 2 * 60_000 };
/** Below this there is no sense in starting. */
const NIGHT_MIN_MS: Readonly<Record<NightMode, number>> = { on: 15 * 60_000, report: 3 * 60_000 };
const REMINDER_MS = 15 * 60_000;
const POLL_MS = 5_000;
/** At rest with a result: this long, so that a turn about to start is not cut. */
const SETTLE_MS = 60_000;
/** At rest without a result: it may wait for something running in its own shell. */
const IDLE_MS = 10 * 60_000;
const BOOK_MAX = 16_000;
const MAIN_REFS = ['refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main', 'refs/remotes/origin/master'];

export function nightShiftMode(value: string = settingStr('TIMON_NIGHT_SHIFT')): NightMode | null {
  const v = value.trim().toLowerCase();
  return v === 'on' || v === 'report' ? v : null;
}

/** What the night adds to the time limit of the whole run: nothing when off or in a trial run. */
export function nightShiftExtraMs(probe: boolean, value?: string): number {
  const mode = nightShiftMode(value);
  return probe || !mode ? 0 : NIGHT_LIMIT_MS[mode];
}

export type NightDeps = {
  conversation: NightConversation;
  mode: () => string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** The folder the night folders lie in. */
  root: () => string;
  /** The General's working folder. */
  workspace: () => string | null;
  channelBook: () => string;
  projects: () => ReadonlyArray<{ slug: string; cwd: string }>;
  mainLines: (cwd: string) => Promise<Record<string, string>>;
  paused: () => ReadonlySet<string>;
  probe?: (file: string) => Promise<VideoFacts>;
};

function workspace(): string | null {
  try {
    const main = mainAgentName();
    return (main ? loadConfig(main).cwd?.trim() : '') || null;
  } catch {
    return null;
  }
}

function channelBook(): string {
  const file = settingStr('TIMON_NIGHT_SHIFT_CHANNEL_BOOK').trim();
  if (!file) return '';
  try {
    return statSync(file).size > 1_000_000 ? '' : readFileSync(file, 'utf8').slice(0, BOOK_MAX);
  } catch {
    console.warn('[night] the channel rules (TIMON_NIGHT_SHIFT_CHANNEL_BOOK) could not be read');
    return '';
  }
}

/** Where every main line of a repository stands. */
export async function gitMainLines(cwd: string): Promise<Record<string, string>> {
  const { stdout } = await execFileHost('git', ['-C', cwd, '--no-optional-locks', 'for-each-ref', '--format=%(refname) %(objectname)', ...MAIN_REFS], { timeout: 20_000 });
  return Object.fromEntries(stdout.split('\n').flatMap((l) => {
    const [ref, hash] = l.trim().split(' ');
    return ref && hash ? [[ref, hash]] : [];
  }));
}

function defaultDeps(): NightDeps {
  return {
    conversation: nightConversation,
    mode: () => settingStr('TIMON_NIGHT_SHIFT'),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }),
    root: () => settingStr('TIMON_NIGHT_SHIFT_DIR').trim() || join(workspace() ?? TIMON_HOME, 'night-shift'),
    workspace,
    channelBook,
    projects: () => listProjects().flatMap((slug) => {
      const cwd = dbApi.getProjectRow(slug)?.cwd;
      return cwd ? [{ slug, cwd }] : [];
    }),
    mainLines: gitMainLines,
    paused: pausedProjects,
  };
}

/** The night in work: at most one. */
let active: { id: string; missionId: string; conversation: NightConversation; now: () => number; aborted: boolean } | null = null;

function close(id: string, patch: NightPatch): void {
  if (getNightRun(id)?.state === 'running') updateNightRun(id, patch);
}

function stopQuietly(conversation: NightConversation, missionId: string): void {
  try {
    conversation.stop(missionId);
  } catch (err) {
    console.error(`[night] the conversation could not be stopped: ${(err as Error).message}`);
  }
}

/** Stops the night at once (cancel, time limit of the run) and closes its record as not finished. */
export function abortNightShift(reason: string): void {
  const night = active;
  if (!night || night.aborted) return;
  night.aborted = true;
  stopQuietly(night.conversation, night.missionId);
  close(night.id, { state: 'missing', reason, endedAt: night.now() });
}

/** A night the previous process left running is over and not finished. */
export function recoverNightShiftOnBoot(deps: Partial<Pick<NightDeps, 'conversation' | 'now'>> = {}): void {
  const conversation = deps.conversation ?? nightConversation;
  active = null;
  for (const run of runningNights()) {
    stopQuietly(conversation, run.missionId);
    close(run.id, { state: 'missing', started: true, reason: 'interrupted by a restart of the daemon', endedAt: (deps.now ?? Date.now)() });
  }
}

const LANGUAGES: Record<string, string> = { de: 'German', fr: 'French', zh: 'Chinese' };

/** The night folder, with no result of an earlier night in it: that one is kept under another name. */
function prepareFolder(folder: string, now: number): void {
  mkdirSync(folder, { recursive: true });
  const old = join(folder, RESULT_FILE);
  if (existsSync(old)) renameSync(old, join(folder, `ergebnis.previous-${now}.json`));
}

export type NightStepResult = { state: 'done' | 'skipped' | 'failed' | 'timeout'; detail: string; done: null; total: null };

export type NightHooks = {
  runId: string;
  /** The time the step must be over; the conversation ends `NIGHT_MARGIN_MS` before. */
  deadline: number;
  /** The run was cancelled or replaced. */
  stopped: () => boolean;
  probe: boolean;
};

const step = (state: NightStepResult['state'], detail: string): NightStepResult => ({ state, detail, done: null, total: null });

export async function runNightShift(hooks: NightHooks, deps: NightDeps = defaultDeps()): Promise<NightStepResult> {
  const mode = nightShiftMode(deps.mode());
  if (!mode) return step('skipped', 'night shift is off (TIMON_NIGHT_SHIFT)');
  if (hooks.probe) return step('skipped', 'trial run: no night shift');
  const now = deps.now();
  const end = Math.min(hooks.deadline - NIGHT_MARGIN_MS[mode], now + NIGHT_LIMIT_MS[mode]);
  if (end - now < NIGHT_MIN_MS[mode]) return step('skipped', 'not enough time left for a night shift');

  const plan = planNight();
  const continues = mode === 'on' ? plan.continues : null;
  const paused = deps.paused();
  const before = new Map<string, { cwd: string; lines: Record<string, string> }>();
  let unreadable = 0;
  // Paused ones too: they are the ones that must stay untouched.
  for (const { slug, cwd } of projectRepositories(deps.projects())) {
    try { before.set(slug, { cwd, lines: await deps.mainLines(cwd) }); } catch { unreadable += 1; }
  }
  if (hooks.stopped()) return step('skipped', 'cancelled');

  const missionId = randomUUID();
  let folder = '';
  if (mode === 'on') {
    folder = continues?.folder || join(deps.root(), `${new Date(now).toISOString().slice(0, 10)}-${plan.kind}-${missionId.slice(0, 6)}`);
    try {
      prepareFolder(folder, now);
    } catch (err) {
      return step('failed', `the night folder could not be made: ${(err as Error).message}`);
    }
  }
  const run = createNightRun({
    runId: hooks.runId, missionId, kind: plan.kind, mode, folder, continuedFrom: continues?.id ?? null, startedAt: now,
  });
  const night = { id: run.id, missionId, conversation: deps.conversation, now: deps.now, aborted: false };
  active = night;
  const over = (): boolean => night.aborted || hooks.stopped() || deps.now() >= end;

  let launched = false;
  let failure = '';
  let timedOut = false;
  try {
    const titles = recentTitles(now);
    const at = new Date(end);
    await deps.conversation.start({
      missionId,
      title: `Night shift: ${plan.kind.replace('_', ' ')}`,
      deadline: end,
      aborted: over,
      prompt: buildNightPrompt({
        mode, kind: plan.kind, folder,
        minutes: Math.floor((end - now) / 60_000),
        until: `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`,
        language: LANGUAGES[briefingReader()?.locale.slice(0, 2) ?? ''] ?? 'English',
        shown: titles.shown, rejected: titles.rejected, paused: [...paused],
        channelBook: deps.channelBook(),
        browser: nightBrowses(mode),
        continues: continues ? { nextStep: continues.nextStep || continues.reason } : null,
      }),
    });
    launched = true;
    if (!night.aborted) updateNightRun(run.id, { started: true });

    const remindAt = end - Math.min(REMINDER_MS, (end - now) / 3);
    let reminded = false;
    let restSince: number | null = null;
    while (!over()) {
      if (!reminded && deps.now() >= remindAt) {
        reminded = true;
        await deps.conversation.send(missionId, nightReminder(Math.max(1, Math.round((end - deps.now()) / 60_000)), mode))
          .catch((err: unknown) => console.warn(`[night] reminder not delivered: ${(err as Error).message}`));
      }
      if (deps.conversation.busy(missionId)) restSince = null;
      else {
        restSince ??= deps.now();
        const handedIn = mode === 'on' ? existsSync(join(folder, RESULT_FILE)) : deps.conversation.answer(missionId) !== '';
        if (deps.now() - restSince >= (handedIn ? SETTLE_MS : IDLE_MS)) break;
      }
      await deps.sleep(Math.max(1, Math.min(POLL_MS, end - deps.now())));
    }
    timedOut = deps.now() >= end;
  } catch (err) {
    failure = (err as Error).message;
  } finally {
    stopQuietly(deps.conversation, missionId);
  }
  if (hooks.stopped()) abortNightShift('cancelled by the person');
  if (night.aborted) return step('failed', getNightRun(run.id)?.reason ?? 'stopped');

  try {
    return await evaluate(run, { deps, mode, launched, failure, timedOut, before, unreadable });
  } finally {
    if (active === night) active = null;
  }
}

async function evaluate(run: NightRun, ctx: {
  deps: NightDeps; mode: NightMode; launched: boolean; failure: string; timedOut: boolean;
  before: ReadonlyMap<string, { cwd: string; lines: Record<string, string> }>; unreadable: number;
}): Promise<NightStepResult> {
  const { deps, mode } = ctx;
  const changed: string[] = [];
  let unreadable = ctx.unreadable;
  for (const [slug, { cwd, lines }] of ctx.before) {
    try {
      const now = await deps.mainLines(cwd);
      if ([...new Set([...Object.keys(lines), ...Object.keys(now)])].some((ref) => lines[ref] !== now[ref])) changed.push(slug);
    } catch {
      unreadable += 1;
    }
  }
  const quota = ctx.launched && deps.conversation.trouble(run.missionId) === 'quota';
  const because = ctx.failure || (quota ? 'the usage limit of the account is used up' : '');
  let patch: NightPatch;
  let state: NightStepResult['state'];
  let detail: string;
  if (mode === 'report') {
    const text = ctx.launched ? deps.conversation.answer(run.missionId).slice(0, 2000) : '';
    patch = text ? { state: 'report', summary: text } : { state: 'missing', reason: because || 'no answer' };
    state = text ? 'done' : ctx.timedOut ? 'timeout' : 'failed';
    detail = text ? 'report written; nothing was done' : `no report: ${because || 'no answer'}`;
  } else {
    const result = ctx.launched
      ? await readNightResult({ folder: run.folder, workspace: deps.workspace(), kind: run.kind, ...(deps.probe ? { probe: deps.probe } : {}) })
      : { ok: false as const, reason: because };
    if (result.ok) {
      patch = {
        state: result.state, advanced: true, title: result.title, summary: result.summary, files: result.files,
        sources: result.sources, nextStep: result.next, reason: result.note,
      };
      // A proposal is asked to be partly prepared: that is the night's work done, not a failure.
      const prepared = result.state === 'partial' && run.kind === 'proposal';
      state = result.state === 'done' || prepared ? 'done' : ctx.timedOut ? 'timeout' : 'failed';
      detail = result.state === 'done' ? `finished: ${result.title}`
        : prepared ? `proposal prepared: ${result.title}` : `not finished (partly ready): ${result.title}`;
    } else {
      const reason = because ? `${because}; ${result.reason}` : result.reason;
      let emptyHanded = !ctx.launched;
      try { emptyHanded ||= quota && readdirSync(run.folder).length === 0; } catch { /* gone: keep */ }
      patch = { state: 'missing', reason, started: !emptyHanded };
      state = ctx.timedOut ? 'timeout' : 'failed';
      detail = `not finished: ${reason}`;
    }
  }
  if (changed.length > 0) {
    state = 'failed';
    detail = `main line of ${changed.join(', ')} changed during the night; ${detail}`;
  }
  if (unreadable > 0) detail = `${detail}; ${unreadable} project reading(s) failed, their main line was not compared`;
  close(run.id, { ...patch, changed, endedAt: deps.now() });
  return step(state, detail);
}
