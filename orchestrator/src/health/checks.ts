/**
 * The eight checks of the health list: what was measured goes in, a colour and a plain sentence come out. Nothing
 * here reads a file, a clock or the database (`measure.ts` does), so every state can be tested.
 *
 * The limits are generous on purpose: a list that cries wolf is not read. They were set against two weeks of logs
 * of a 16 GB Windows laptop in daily use.
 */
import { daemonMessage } from '../daemon-message.js';
import { RESTORE_EXIT_CODE } from '../data-version.js';
import { daemonRuns, type DaemonRun, type JournalEntry } from '../start-journal.js';
import type { StudioDotHealth } from '../studio-hold.js';
import type { WorkdayRun, WorkdayStep } from '../workday-end-types.js';
import type { HealthResult, HealthSentence } from './types.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MB = 1024 ** 2;
const GB = 1024 ** 3;

const say = (text: string, message: HealthSentence['message']): HealthSentence => ({ text, message });

export function unreadable(): HealthResult {
  return { status: 'unknown', ...say('This could not be measured.', daemonMessage('health_unreadable')) };
}

// ------------------------------------------------------------------ 1. restarts

/** A start this soon after the last sign of life of a run that ended without a word was not a person's. */
export const RESTART_GAP_MS = 15 * MIN;
export const RESTARTS_YELLOW_PER_DAY = 3;
export const RESTARTS_RED_PER_HOUR = 5;
/** A burst that ended this long ago is history: yellow, no longer red. */
export const RESTARTS_RED_FOR_MS = 6 * HOUR;
export const REFUSED_YELLOW_PER_HOUR = 10;
/** The launcher's brake counts as dealt with once Timon has run this long since. */
export const BRAKE_CALM_MS = HOUR;
export const BRAKE_YELLOW_FOR_MS = DAY;
/** Without a long run since (Timon is only opened briefly), the note stops counting after this. */
export const BRAKE_MAX_AGE_MS = 3 * DAY;

/** The note an outside launcher leaves when it gives up restarting; `restarts` is null when the note is damaged. */
export type RestartBrake = { at: number; restarts: number | null };

/** Starts after a run that was neither stopped nor ended by the computer going off. */
export function unexpectedStarts(runs: readonly DaemonRun[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < runs.length; i += 1) {
    const before = runs[i - 1]!;
    const run = runs[i]!;
    if (before.code === 0 || before.code === RESTORE_EXIT_CODE) continue;
    if (run.boot > before.last) continue;
    if (run.start - before.last > RESTART_GAP_MS) continue;
    out.push(run.start);
  }
  return out;
}

/** The most moments within any one hour, and when the last of that hour was. */
function busiestHour(times: readonly number[]): { count: number; last: number } {
  let best = { count: 0, last: 0 };
  let from = 0;
  for (let i = 0; i < times.length; i += 1) {
    while (times[i]! - times[from]! > HOUR) from += 1;
    if (i - from + 1 >= best.count) best = { count: i - from + 1, last: times[i]! };
  }
  return best;
}

function brakeState(brake: RestartBrake, runs: readonly DaemonRun[], pid: number, now: number): 'active' | 'over' | 'gone' {
  const age = now - brake.at;
  if (age > BRAKE_MAX_AGE_MS) return 'gone';
  const calm = runs.some((run) => (run.pid === pid && run === runs.at(-1) ? now : run.last) - Math.max(run.start, brake.at) >= BRAKE_CALM_MS);
  if (!calm) return 'active';
  return age <= BRAKE_YELLOW_FOR_MS ? 'over' : 'gone';
}

const askGeneral = (): HealthSentence => say(
  'Ask the General to look into it; the daemon log says what happened.',
  daemonMessage('health_do_ask'),
);

export function checkRestarts(input: { journal: readonly JournalEntry[]; brake: RestartBrake | null; pid: number; now: number }): HealthResult {
  const { now, brake } = input;
  const runs = daemonRuns(input.journal);
  const state = brake ? brakeState(brake, runs, input.pid, now) : 'gone';
  if (brake && state === 'active') {
    return {
      status: 'red',
      ...(brake.restarts !== null
        ? say(`Timon went down again and again: after ${brake.restarts} restarts in a row its launcher stopped trying.`, daemonMessage('health_restarts_brake', { count: brake.restarts }))
        : say('Timon went down again and again, and its launcher stopped restarting it.', daemonMessage('health_restarts_brake_plain'))),
      action: askGeneral(),
    };
  }
  // Without this daemon's own start the record is not kept: nothing can be said.
  if (runs.at(-1)?.pid !== input.pid) return unreadable();
  const crashes = unexpectedStarts(runs).filter((t) => t > now - DAY);
  const burst = busiestHour(crashes);
  if (burst.count >= RESTARTS_RED_PER_HOUR && now - burst.last < RESTARTS_RED_FOR_MS) {
    return {
      status: 'red',
      ...say(`Timon went down and started again ${burst.count} times within an hour.`, daemonMessage('health_restarts_loop', { count: burst.count })),
      action: askGeneral(),
    };
  }
  if (brake && state === 'over') {
    return { status: 'yellow', ...say('Timon went down again and again in the last day. It has been running steadily since.', daemonMessage('health_restarts_brake_over')) };
  }
  if (crashes.length >= RESTARTS_YELLOW_PER_DAY) {
    return {
      status: 'yellow',
      ...say(`Timon went down and started again ${crashes.length} times in the last 24 hours.`, daemonMessage('health_restarts_some', { count: crashes.length })),
      action: askGeneral(),
    };
  }
  const refused = busiestHour(input.journal.filter((x) => x.e === 'refused' && x.t > now - DAY).map((x) => x.t));
  if (refused.count >= REFUSED_YELLOW_PER_HOUR) {
    return {
      status: 'yellow',
      ...say(`Timon was started ${refused.count} times within an hour although it was already running. The extra starts ended by themselves.`, daemonMessage('health_restarts_refused', { count: refused.count })),
      action: askGeneral(),
    };
  }
  return { status: 'green', ...say('Timon runs steadily.', daemonMessage('health_restarts_ok')) };
}

// ------------------------------------------------------------------ 2. stalls

export const STALL_YELLOW_MS = 15_000;
export const STALL_RED_MS = 45_000;
/** Watched for less than this today and nothing seen: too early to call it fine. */
const STALL_MIN_WATCH_MS = MIN;

const sameDay = (a: number, b: number): boolean => new Date(a).toDateString() === new Date(b).toDateString();
const clock = (t: number): string => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export function checkStall(input: { journal: readonly JournalEntry[]; watchedSince: number | null; now: number }): HealthResult {
  const { now } = input;
  let worst: { ms: number; t: number } | null = null;
  for (const x of input.journal) {
    if (x.e === 'stall' && sameDay(x.t, now) && (!worst || x.ms > worst.ms)) worst = { ms: x.ms, t: x.t };
  }
  if (worst && worst.ms >= STALL_YELLOW_MS) {
    const seconds = Math.round(worst.ms / 1000);
    const time = clock(worst.t);
    return {
      status: worst.ms >= STALL_RED_MS ? 'red' : 'yellow',
      ...say(`Timon did not react for ${seconds} seconds today, at ${time}.`, daemonMessage('health_stall_long', { seconds, time })),
      action: say('It is running again. If it happens often, ask the General to look into it.', daemonMessage('health_stall_do')),
    };
  }
  if (input.watchedSince === null || now - input.watchedSince < STALL_MIN_WATCH_MS) return unreadable();
  return worst
    ? { status: 'green', ...say(`Timon reacts promptly. The longest pause today was ${Math.round(worst.ms / 1000)} seconds.`, daemonMessage('health_stall_short', { seconds: Math.round(worst.ms / 1000) })) }
    : { status: 'green', ...say('Timon reacts promptly.', daemonMessage('health_stall_ok')) };
}

// ------------------------------------------------------------------ 3. disk

export const DISK_YELLOW_BYTES = 15 * GB;
export const DISK_RED_BYTES = 5 * GB;

/** The limits shrink with a small disk: 15 GB free of 64 is not a warning. */
export function checkDisk(input: { free: number; total: number } | null): HealthResult {
  if (!input || !(input.total > 0)) return unreadable();
  const gb = Math.round((input.free / GB) * 10) / 10;
  const action = say('Free some space: empty the recycle bin, remove large files or programs you no longer need.', daemonMessage('health_disk_do'));
  if (input.free < Math.min(DISK_RED_BYTES, input.total * 0.04)) {
    return { status: 'red', ...say(`Only ${gb} GB are free on the system drive. Timon may soon fail to save.`, daemonMessage('health_disk_critical', { gb })), action };
  }
  if (input.free < Math.min(DISK_YELLOW_BYTES, input.total * 0.1)) {
    return { status: 'yellow', ...say(`The system drive is getting full: ${gb} GB are free.`, daemonMessage('health_disk_low', { gb })), action };
  }
  return { status: 'green', ...say(`The system drive has ${gb} GB free.`, daemonMessage('health_disk_ok', { gb })) };
}

// ------------------------------------------------------------------ 4. memory

export const MEMORY_YELLOW_BYTES = 700 * MB;
export const MEMORY_RED_BYTES = 300 * MB;
/** Low in this many looks in a row: a build or a browser start takes everything for a minute. */
export const MEMORY_LOOKS = 3;

/** `samples`: the last looks, oldest first; null where the system's figure does not mean "available". */
export function checkMemory(samples: readonly number[] | null): HealthResult {
  if (samples === null) return { status: 'off', ...say('Free memory is not checked on this system.', daemonMessage('health_memory_off')) };
  const last = samples.slice(-MEMORY_LOOKS);
  if (last.length === 0 || last.some((x) => !(x > 0))) return unreadable();
  const best = Math.max(...last);
  const gb = Math.round((last.at(-1)! / GB) * 10) / 10;
  if (best >= MEMORY_YELLOW_BYTES) return { status: 'green', ...say('There is enough free memory.', daemonMessage('health_memory_ok')) };
  if (last.length < MEMORY_LOOKS) {
    return { status: 'unknown', ...say('Little memory is free right now. Timon is watching whether it stays that way.', daemonMessage('health_memory_watching')) };
  }
  const red = best < MEMORY_RED_BYTES;
  return {
    status: red ? 'red' : 'yellow',
    ...(red
      ? say(`Memory has been almost used up for a while: ${gb} GB are free.`, daemonMessage('health_memory_critical', { gb }))
      : say(`Memory has been short for a while: ${gb} GB are free.`, daemonMessage('health_memory_low', { gb }))),
    action: say('Close programs you do not need right now.', daemonMessage('health_memory_do')),
  };
}

// ------------------------------------------------------------------ 5. backup

/** Whole days Timon was on, between the last backup and today. */
export const BACKUP_YELLOW_DAYS = 3;
export const BACKUP_RED_DAYS = 7;

const startOfDay = (t: number): number => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const nextDay = (t: number): number => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); };
const daysBetween = (a: number, b: number): number => Math.round((startOfDay(b) - startOfDay(a)) / DAY);

/**
 * Days after `since` and before today on which Timon ran: a computer that was off for a holiday missed no backup.
 * Days older than the journal count as days it was on, for want of knowing.
 */
export function activeDaysSince(since: number, journal: readonly JournalEntry[], now: number): number {
  const runs = daemonRuns(journal);
  const known = runs[0] ? startOfDay(runs[0].start) : Infinity;
  const today = startOfDay(now);
  let count = 0;
  for (let day = nextDay(since); day < today; day = nextDay(day)) {
    const end = nextDay(day);
    if (day < known || runs.some((run) => run.start < end && run.last >= day)) count += 1;
  }
  return count;
}

export type BackupFacts = {
  /** Who makes the backups here; null: nobody was asked to. */
  by: 'night' | 'workday' | null;
  /** The backup folder could not be opened (an external drive that is not plugged in). */
  reachable: boolean;
  /** When the newest complete archive was written. */
  newest: number | null;
};

export function checkBackup(input: BackupFacts & { journal: readonly JournalEntry[]; now: number }): HealthResult {
  const { now, newest, journal } = input;
  if (input.by === null) return { status: 'off', ...say('No automatic backup is switched on.', daemonMessage('health_backup_off')) };
  if (!input.reachable) {
    return {
      status: 'unknown',
      ...say('The backup folder cannot be reached.', daemonMessage('health_backup_unreachable')),
      action: say('Check that its drive is connected.', daemonMessage('health_backup_do_drive')),
    };
  }
  const action = input.by === 'workday'
    ? say('The next end-of-day run makes one: use it tonight instead of switching the computer off.', daemonMessage('health_backup_do_workday'))
    : say('The next one is made during the night: leave the computer on for it.', daemonMessage('health_backup_do_night'));
  if (newest === null) {
    const first = daemonRuns(journal)[0]?.start ?? now;
    const missed = activeDaysSince(first, journal, now);
    if (missed < BACKUP_YELLOW_DAYS) return { status: 'unknown', ...say('There is no backup yet.', daemonMessage('health_backup_first')), action };
    return { status: missed >= BACKUP_RED_DAYS ? 'red' : 'yellow', ...say('No backup has ever been made.', daemonMessage('health_backup_never')), action };
  }
  const days = Math.max(0, daysBetween(newest, now));
  const missed = activeDaysSince(newest, journal, now);
  if (missed >= BACKUP_YELLOW_DAYS) {
    return {
      status: missed >= BACKUP_RED_DAYS ? 'red' : 'yellow',
      ...say(`The last backup is ${days} days old.`, daemonMessage('health_backup_old', { days })),
      action,
    };
  }
  return {
    status: 'green',
    ...say(days === 0 ? 'The last backup is from today.' : days === 1 ? 'The last backup is from yesterday.' : `The last backup is ${days} days old.`, daemonMessage('health_backup_ok', { days })),
  };
}

// ------------------------------------------------------------------ 6. end of day

/** An older run says nothing about today. */
export const WORKDAY_MAX_AGE_MS = 7 * DAY;
/** A step that had work and did none of it counts once it happened this often in a row. */
export const WORKDAY_EMPTY_RUNS = 3;

/**
 * The step had work in front of it and finished none. `note-links` is left out: a note without a reason to be linked
 * stays a candidate for ever. A step the person did not allow is `skipped` and has no such figures: a choice, not a fault.
 */
function didNothing(step: WorkdayStep | undefined): boolean {
  if (!step || step.state !== 'done' || step.id === 'note-links') return false;
  if (step.result?.news) return step.result.news.releases > 0 && step.result.news.proposals.length === 0;
  return (step.total ?? 0) > 0 && step.done === 0;
}

const stepFailed = (step: WorkdayStep): boolean =>
  step.state === 'failed' || step.state === 'timeout' || step.state === 'waiting' || step.state === 'running';

/** `runs`: the latest ones, newest first. */
export function checkWorkday(input: { configured: boolean; runs: readonly WorkdayRun[]; now: number }): HealthResult {
  if (!input.configured) return { status: 'off', ...say('The end-of-day run is not set up.', daemonMessage('health_workday_off')) };
  // A trial run, one the person cancelled and one still going say nothing.
  const runs = input.runs.filter((r) => !r.probe && r.state !== 'cancelled' && r.state !== 'running');
  const last = runs[0];
  if (!last || input.now - Date.parse(last.endedAt ?? last.startedAt) > WORKDAY_MAX_AGE_MS) {
    return { status: 'off', ...say('No end-of-day run in the last 7 days.', daemonMessage('health_workday_none')) };
  }
  if (last.state === 'interrupted') {
    return { status: 'yellow', ...say('The last end-of-day run was cut off before it was done.', daemonMessage('health_workday_cut')) };
  }
  const failed = last.steps.filter(stepFailed).map((s) => s.id);
  if (failed.some((id) => id === 'backup' || id === 'backup-check')) {
    return {
      status: 'red',
      ...say('The backup of the last end-of-day run failed.', daemonMessage('health_workday_backup')),
      action: say('Run the end of day again tonight. If it fails again, ask the General to look into it.', daemonMessage('health_workday_do')),
    };
  }
  if (failed.length > 0) {
    const steps = failed.join(', ');
    return {
      status: 'yellow',
      ...say(`Not everything worked in the last end-of-day run: ${steps}.`, daemonMessage('health_workday_failed', { steps })),
      action: say('The next run tries again by itself.', daemonMessage('health_workday_retry')),
    };
  }
  const recent = runs.slice(0, WORKDAY_EMPTY_RUNS);
  const empty = recent.length < WORKDAY_EMPTY_RUNS ? []
    : last.steps.map((s) => s.id).filter((id) => recent.every((r) => didNothing(r.steps.find((s) => s.id === id))));
  if (empty.length > 0) {
    const steps = empty.join(', ');
    return {
      status: 'yellow',
      ...say(`These end-of-day steps ran several times without any result: ${steps}.`, daemonMessage('health_workday_empty', { steps })),
      action: askGeneral(),
    };
  }
  return { status: 'green', ...say('The last end-of-day run went through.', daemonMessage('health_workday_ok')) };
}

// ------------------------------------------------------------------ 7. sign-ins

export type SignInFact = {
  name: string;
  /** The main agent works on it: without it, Timon does not answer. */
  main: boolean;
  /** Null: the program cannot say, or has not answered yet. */
  signedIn: boolean | null;
  /** Signed out at the look before as well: one refused turn is settled within minutes. */
  lasting: boolean;
};

export function checkSignIns(facts: readonly SignInFact[] | null): HealthResult {
  if (facts === null) return unreadable();
  if (facts.length === 0) return { status: 'off', ...say('No AI program with a sign-in is in use.', daemonMessage('health_signin_none')) };
  const out = facts.filter((f) => f.signedIn === false);
  const lasting = out.filter((f) => f.lasting);
  const action = say('Sign in again under Settings, AI models.', daemonMessage('health_signin_do'));
  const main = lasting.find((f) => f.main);
  if (main) {
    return { status: 'red', ...say(`${main.name} is no longer signed in. The General works with it.`, daemonMessage('health_signin_main', { name: main.name })), action };
  }
  if (lasting.length > 0) {
    const names = lasting.map((f) => f.name).join(', ');
    return { status: 'yellow', ...say(`These AI programs are not signed in: ${names}.`, daemonMessage('health_signin_out', { names })), action };
  }
  if (out.length > 0 || facts.some((f) => f.signedIn === null)) return unreadable();
  return { status: 'green', ...say('The AI programs in use are signed in.', daemonMessage('health_signin_ok')) };
}

// ------------------------------------------------------------------ 8. Dot mail

/** Looks in a row (five minutes apart, only while the computer is awake) without a successful collection. */
export const DOT_YELLOW_LOOKS = 6;
export const DOT_RED_LOOKS = 24;

/** `health` null: the video studio is not running. `looksWithout`: looks since the last successful collection moved on. */
export function checkDot(input: { health: StudioDotHealth | null; looksWithout: number; now: number }): HealthResult {
  const { health } = input;
  if (!health || !health.enabled) return { status: 'off', ...say('The mailbox for pictures is not used.', daemonMessage('health_dot_off')) };
  const action = say('Check the mail address and the app password in the settings of the video factory.', daemonMessage('health_dot_do'));
  if (!health.ready) {
    return { status: 'yellow', ...say('The mailbox for pictures is switched on, but its sign-in is not complete.', daemonMessage('health_dot_setup')), action };
  }
  if (health.stopped > 0) {
    return { status: 'red', ...say('Pictures were ordered, but the mailbox is no longer read: the sign-in or the program failed.', daemonMessage('health_dot_stopped')), action };
  }
  if (health.lastOkAt === null) return { status: 'off', ...say('No picture order is open, so the mailbox is not read.', daemonMessage('health_dot_idle')) };
  const minutes = Math.max(0, Math.round((input.now - health.lastOkAt) / MIN));
  if (input.looksWithout >= DOT_YELLOW_LOOKS) {
    return {
      status: input.looksWithout >= DOT_RED_LOOKS ? 'red' : 'yellow',
      ...say(`Pictures were ordered, but the mailbox was last read ${minutes} minutes ago.`, daemonMessage('health_dot_stale', { minutes })),
      action,
    };
  }
  return { status: 'green', ...say('The mailbox for the ordered pictures is read regularly.', daemonMessage('health_dot_ok')) };
}
