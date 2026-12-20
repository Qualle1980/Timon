/**
 * Gate for model calls nobody asked for in that moment (nightly dreaming,
 * memory jobs, librarian spawn, mission titles, closure re-ask, lesson drafts,
 * the evaluator's opinion).
 *
 * `TIMON_BACKGROUND_MODEL_CALLS` is a comma-separated allow list of reason
 * ids. Default empty = none. An unreadable value allows nothing. Each
 * feature's own switch (TIMON_DREAM_ENABLED, …) still applies on top.
 *
 * A person request (button, CLI, HTTP) or a direct step of a running task is
 * not background and does not call this gate.
 */
import { dbApi } from './db.js';
import type { CatchUpProbes } from './nightly-passes.js';
import { settingStr } from './settings.js';

/** Stable reason ids accepted by TIMON_BACKGROUND_MODEL_CALLS. */
export const BACKGROUND_MODEL_REASONS = [
  'dream_improve',
  'dream_opportunity',
  'librarian',
  'fact_capture',
  'project_score',
  'memory_synth',
  'mission_title',
  'closure_question',
  'lesson_draft',
  'evaluation_judge',
  /** The evening review of the watched repositories' release notes (`upstream-news.ts`). */
  'upstream_review',
  /** The points of new job adverts against the person's own facts (`plugins-bundled/jobs/match.ts`). */
  'job_match',
  /** The importance of new mail, in one call for the whole batch (`plugins-bundled/mail/triage.ts`). */
  'mail_triage',
] as const;

export type BackgroundModelReason = (typeof BACKGROUND_MODEL_REASONS)[number];

const REASON_SET: ReadonlySet<string> = new Set(BACKGROUND_MODEL_REASONS);

export type BackgroundCallCounts = {
  day: string;
  reason: string;
  allowed: number;
  refused: number;
  made: number;
  unknown: number;
};

export type OneShotProviderMove = {
  id: number;
  ts: number;
  day: string;
  from_backend: string;
  to_backend: string;
  agent: string | null;
};

/** Who asked for a pass that can also run on a timer. */
export type ModelCallRequester = 'person' | 'background';

/** Injectable clock for nightly timer jobs (tests drive a fake one). */
export type NightlyJobClock = {
  now?: () => Date;
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (id: ReturnType<typeof setInterval>) => void;
  tickMs?: number;
  /** What the catch-up reads from the machine (missions, the person's last message); tests replace it. */
  catchUp?: CatchUpProbes;
};

/** UTC calendar day key for the counters. */
export function backgroundCallDay(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Parse the setting into allowed reason ids.
 * - Exactly `''` or whitespace/commas alone → none.
 * - Non-string / null / undefined → none (fail closed).
 * - Known reason tokens only; unknown tokens are ignored without lifting others.
 */
export function parseBackgroundModelCalls(raw: unknown): ReadonlySet<BackgroundModelReason> {
  if (typeof raw !== 'string') return new Set();
  const out = new Set<BackgroundModelReason>();
  for (const part of raw.split(',')) {
    const id = part.trim().toLowerCase();
    if (REASON_SET.has(id)) out.add(id as BackgroundModelReason);
  }
  return out;
}

/** Live allow list from the resolved setting. */
export function allowedBackgroundReasons(): ReadonlySet<BackgroundModelReason> {
  return parseBackgroundModelCalls(settingStr('TIMON_BACKGROUND_MODEL_CALLS'));
}

/**
 * Whether a background model call with this reason may run now.
 * Records allowed/refused for the day. A refusal is logged at most once per
 * reason and day.
 */
export function backgroundCallAllowed(reason: BackgroundModelReason, now: number = Date.now()): boolean {
  if (!REASON_SET.has(reason)) {
    dbApi.bumpBackgroundModelCall(backgroundCallDay(now), reason, 'refused');
    return false;
  }
  const allowed = allowedBackgroundReasons().has(reason);
  const day = backgroundCallDay(now);
  if (allowed) {
    dbApi.bumpBackgroundModelCall(day, reason, 'allowed');
    return true;
  }
  const firstRefusal = dbApi.bumpBackgroundModelCall(day, reason, 'refused');
  if (firstRefusal) {
    console.warn(
      `[background-model-calls] refused ${reason} for ${day} `
      + `(TIMON_BACKGROUND_MODEL_CALLS does not include it)`,
    );
  }
  return false;
}

/** For a call already decided: the setting may be withdrawn meanwhile. Counts nothing. */
export function backgroundCallStillAllowed(reason: BackgroundModelReason): boolean {
  return allowedBackgroundReasons().has(reason);
}

/** A background call that actually reached a provider. */
export function backgroundCallMade(reason: BackgroundModelReason, now: number = Date.now()): void {
  dbApi.bumpBackgroundModelCall(backgroundCallDay(now), reason, 'made');
}

/**
 * Outcome not known yet (process still running, or the caller cannot tell).
 * Counted separately from zero and from made.
 */
export function backgroundCallUnknown(reason: BackgroundModelReason, now: number = Date.now()): void {
  dbApi.bumpBackgroundModelCall(backgroundCallDay(now), reason, 'unknown');
}

/**
 * Asked right before each process of a background call starts; throws when it may
 * not. `checkOnly`: work that leads to a launch is about to begin, nothing starts yet.
 */
export type BeforeLaunch = (opts?: { checkOnly?: boolean }) => void;

/** The setting was withdrawn while an allowed call was being set up. Nothing started. */
export class BackgroundCallWithdrawnError extends Error {}

/** Counts a refusal and throws when the reason is no longer allowed. */
export function assertBackgroundCallStillAllowed(reason: BackgroundModelReason): void {
  if (backgroundCallStillAllowed(reason)) return;
  backgroundCallAllowed(reason);
  throw new BackgroundCallWithdrawnError(`background model call ${reason} is no longer allowed`);
}

/** Node's own error of a process that did not start (`EACCES`, `E2BIG`…), or an error it caused. Never the words of a CLI. */
export function processNeverStarted(err: unknown): boolean {
  const e = err as { syscall?: unknown; cause?: unknown } | null | undefined;
  if (typeof e?.syscall === 'string') return e.syscall.startsWith('spawn');
  return e?.cause !== undefined && e.cause !== err && processNeverStarted(e.cause);
}

/**
 * Runs a one-shot under its reason and counts every process it started: a retry
 * on another model is a second launch. Only the launch that answered is `made`;
 * one that failed may have reached its provider and is `unknown`; one whose
 * process could not start is no call. A setting
 * withdrawn while the launch was being set up stops it and is a refusal.
 * A person's request passes through, ungated and uncounted.
 */
export async function countedOneShot(
  reason: BackgroundModelReason,
  requestedBy: ModelCallRequester,
  run: (beforeLaunch?: BeforeLaunch) => Promise<string>,
): Promise<string> {
  if (requestedBy === 'person') return run();
  let launches = 0;
  let answered = false;
  try {
    const out = await run((opts) => {
      try {
        assertBackgroundCallStillAllowed(reason);
      } catch (err) {
        // Its process is up, but its prompt is not sent: no call.
        if (opts?.checkOnly && launches > 0) launches -= 1;
        throw err;
      }
      if (!opts?.checkOnly) launches += 1;
    });
    answered = true;
    return out;
  } catch (err) {
    if (launches > 0 && processNeverStarted(err)) launches -= 1;
    throw err;
  } finally {
    for (let i = 1; i <= launches; i += 1) {
      if (answered && i === launches) backgroundCallMade(reason);
      else backgroundCallUnknown(reason);
    }
  }
}

/** A one-shot ran on another provider than the one configured (never silent). */
export function recordOneShotProviderMove(
  fromBackend: string,
  toBackend: string,
  agent: string | null = null,
  now: number = Date.now(),
): void {
  const day = backgroundCallDay(now);
  dbApi.insertOneShotProviderMove({
    ts: now,
    day,
    fromBackend,
    toBackend,
    agent,
  });
  console.warn(
    `[background-model-calls] one-shot provider move ${fromBackend} → ${toBackend}`
    + (agent ? ` (agent ${agent})` : ''),
  );
}

export function listBackgroundModelCallCounts(day?: string): BackgroundCallCounts[] {
  return dbApi.listBackgroundModelCallCounts(day ?? backgroundCallDay());
}

export function listOneShotProviderMoves(limit = 50): OneShotProviderMove[] {
  return dbApi.listOneShotProviderMoves(limit);
}
