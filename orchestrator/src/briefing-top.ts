/**
 * The three parts the morning briefing opens with: what only the person can decide (at most three
 * lines; what went wrong and what has a deadline is never dropped), what was finished overnight, and what waits. Built from
 * the sections already read, so nothing is left out: everything else stays below them.
 */
import { dbApi } from './db.js';
import type { BriefingSection, BriefingStructuredItem } from './daily-briefing.js';
import { PAUSE_WORDS } from './evening-todos.js';
import { finishSince, saidBefore, type FinishEntry, type NotSecuredWhy } from './workday-finish-log.js';
import { seatOwner } from './jobs-briefing.js';
import { latestWorkdayRun } from './workday-end-store.js';
import type { WorkdayRun } from './workday-end-types.js';

export const ONLY_YOU_MAX = 3;
const DONE_MAX = 30;
const WAITING_MAX = 10;

export type Advice = 'deadline' | 'mail' | 'health' | 'approve' | 'rules' | 'leftovers' | 'test' | 'error' | 'notes';

/** What a copy does not hold; absent when it holds everything. */
type Omitted = { leftOut?: number; ignored?: number };

export type TopStructuredItem =
  /** `of`: the line this is about; without it `about` and `count` or `title` say it. */
  | { type: 'only_you'; advice: Advice; of?: BriefingStructuredItem; title?: string; count?: number; section?: string; important?: boolean }
  | { type: 'only_you_more'; count: number; important?: boolean }
  | ({ type: 'night_done'; what: 'task' | 'plan' | 'incident' | 'todo' | 'parked' | 'secured' | 'trashed'; label: string; project?: string; to?: string; count?: number; important?: boolean } & Omitted)
  | ({ type: 'night_waiting'; what: 'paused' | 'blocked' | 'not_secured' | 'would_close'; label: string; project?: string; why?: NotSecuredWhy; because?: string; important?: boolean } & Omitted);

type Line = { text: string; structured: TopStructuredItem };

function section(key: 'only_you' | 'night_done' | 'night_waiting', count: number, lines: Line[], ownerUserId?: string): BriefingSection {
  return { key, ok: true, count, items: lines.map((l) => l.text), structuredItems: lines.map((l) => l.structured), ...(ownerUserId ? { ownerUserId } : {}) };
}

/** The finished end-of-day run the briefing reports on; null when there is none since `since`. */
function reportedRun(since: number): WorkdayRun | null {
  const run = latestWorkdayRun();
  return run?.endedAt && run.state !== 'cancelled' && Date.parse(run.endedAt) >= since ? run : null;
}

/** What went wrong: it stands at the top whatever else waits, and is never cut. */
function failures(sections: readonly BriefingSection[], since: number): Line[] {
  const out: Line[] = [];
  const error = (text: string, over: { of?: BriefingStructuredItem; section?: string }): void => {
    out.push({ text, structured: { type: 'only_you', advice: 'error', ...over, important: true } });
  };
  for (const item of sections.find((s) => s.key === 'workday')?.structuredItems ?? []) {
    if (item.type === 'workday_lost') error(`gone without a trace: ${item.path}`, { of: item });
    else if (item.type === 'workday_no_bin') error(`no Recycle Bin: ${item.count} leftover(s)`, { of: item });
  }
  // Read from the run itself: not every step has a line of its own below.
  const failed = reportedRun(since)?.steps.filter((s) => s.state === 'failed' || s.state === 'timeout') ?? [];
  for (const step of failed) {
    error(`${step.id}: ${step.detail || step.state}`, { of: { type: 'workday_step', id: step.id, state: step.state, detail: step.detail || step.state, important: true } });
  }
  const said = new Set<string>(failed.map((s) => s.id));
  for (const s of sections) {
    if (!s.ok && !said.has(s.key)) error(`${s.key} could not be read`, { section: s.key });
  }
  return out;
}

/**
 * Whose own lines the opening parts may hold: one account, never two. `mine` answers for one item and
 * sets the account when no section has done so yet.
 */
type Audience = { owner?: string; mine: (id: string | null) => boolean };

function audience(): Audience {
  const who: Audience = {
    mine: (id) => {
      if (id === null) return true;
      who.owner ??= seatOwner() ?? id;
      return who.owner === id;
    },
  };
  return who;
}

/** Decisions only the person can make: what went wrong first, then what has a deadline. */
function decisions(sections: readonly BriefingSection[], since: number, who: Audience): { urgent: Line[]; rest: Line[]; owned: boolean } {
  const deadlines: Line[] = [];
  const red: Line[] = [];
  const rest: Line[] = [];
  let owned = false;
  /** One account's own lines only ever join a part that account alone reads. */
  const readable = (s: BriefingSection): boolean => {
    if (s.ownerUserId === undefined) return true;
    who.owner ??= s.ownerUserId;
    if (who.owner !== s.ownerUserId) return false;
    owned = true;
    return true;
  };
  const of = (key: string): BriefingStructuredItem[] => {
    const s = sections.find((x) => x.key === key);
    return s?.ok && readable(s) ? s.structuredItems ?? [] : [];
  };
  const mail: Line[] = [];
  for (const m of of('mail')) {
    if (m.type !== 'mail_important') continue;
    const pressing = m.badge === 'overdue' || m.badge === 'today' || m.badge === 'security' || !!m.due;
    const line: Line = { text: `${m.from}: ${m.subject}`, structured: { type: 'only_you', advice: pressing ? 'deadline' : 'mail', of: m, important: true } };
    if (pressing) deadlines.push(line);
    else if (m.needsReply) mail.push(line);
  }
  for (const h of of('health')) {
    if (h.type === 'health_check' && h.status === 'red') red.push({ text: h.text, structured: { type: 'only_you', advice: 'health', of: h, important: true } });
  }
  const asked = latestWorkdayRun()?.steps.find((s) => s.id === 'adviser')?.result?.adviser?.askedEntries ?? [];
  const askedOf = (kind: string): number => asked.filter((e) => 'kind' in e && e.kind === kind).length;
  const approvals = sections.find((s) => s.key === 'approvals');
  // A vault question of the adviser is one of the approvals: said once, by its own name.
  const notes = approvals?.ok ? Math.min(askedOf('note'), approvals.count) : askedOf('note');
  const waiting = approvals?.ok ? approvals.count - notes : 0;
  if (waiting > 0) rest.push({ text: `${waiting} approval(s) wait`, structured: { type: 'only_you', advice: 'approve', count: waiting, important: true } });
  rest.push(...mail);
  const rules = askedOf('rule');
  if (rules > 0) rest.push({ text: `${rules} memory rule(s) wait`, structured: { type: 'only_you', advice: 'rules', count: rules } });
  if (notes > 0) rest.push({ text: `${notes} vault note question(s)`, structured: { type: 'only_you', advice: 'notes', count: notes } });
  const leftovers = sections.find((s) => s.key === 'to_delete')?.count ?? 0;
  if (leftovers > 0) rest.push({ text: `${leftovers} leftover(s): delete?`, structured: { type: 'only_you', advice: 'leftovers', count: leftovers } });
  for (const todo of dbApi.listProjectTodo({ status: 'open', limit: 1000 })) {
    if (todo.progress !== 'to_test' || !who.mine(todo.owner_user_id ?? null)) continue;
    owned ||= (todo.owner_user_id ?? null) !== null;
    rest.push({ text: `test: ${todo.text}`, structured: { type: 'only_you', advice: 'test', title: todo.text.slice(0, 160) } });
  }
  return { urgent: [...failures(sections, since), ...red, ...deadlines], rest, owned };
}

/** One entry per thing, the latest one: a later run's answer replaces an earlier one. */
function latest(since: number): FinishEntry[] {
  const byThing = new Map<string, FinishEntry>();
  for (const e of finishSince(since)) {
    const copy = e.kind === 'secured' || e.kind === 'not_secured';
    byThing.set(copy ? `copy|${e.label}` : `${e.kind}|${e.label}`, e);
  }
  return [...byThing.values()];
}

function omittedOf(e: FinishEntry): Omitted {
  const before = (e.before ?? {}) as { leftOut?: unknown; ignored?: unknown };
  const of = (value: unknown): number => (typeof value === 'number' && value > 0 ? value : 0);
  const leftOut = of(before.leftOut);
  const ignored = of(before.ignored);
  return { ...(leftOut ? { leftOut } : {}), ...(ignored ? { ignored } : {}) };
}

/** Whose an entry of the log is; null for what belongs to nobody in particular. */
function ownerOf(e: FinishEntry): string | null {
  return (e.before as { owner_user_id?: string | null } | null)?.owner_user_id ?? null;
}

type Part = { lines: Line[]; owned: boolean };

function finished(sections: readonly BriefingSection[], since: number, who: Audience): Part {
  const out: Line[] = [];
  let owned = false;
  for (const e of latest(since)) {
    if (e.kind === 'not_secured' || e.kind === 'would_close' || !who.mine(ownerOf(e))) continue;
    owned ||= ownerOf(e) !== null;
    out.push({
      text: `${e.kind}: ${e.label} (${e.reason})`,
      structured: {
        type: 'night_done', what: e.kind, label: e.label, ...(e.project && e.project !== e.label ? { project: e.project } : {}),
        ...(e.kind === 'secured' ? omittedOf(e) : {}),
        // What was put aside is found again by its new place.
        ...(e.kind === 'parked' ? { to: e.subject } : {}),
      },
    });
  }
  for (const item of sections.find((s) => s.key === 'workday')?.structuredItems ?? []) {
    if (item.type === 'workday_trashed') out.push({ text: `trashed: ${item.name}`, structured: { type: 'night_done', what: 'trashed', label: item.name } });
  }
  return { lines: out, owned };
}

/** From this many closings of one kind on they are one line with their number. */
const SUMMED_FROM = 5;
const CLOSINGS = ['task', 'plan', 'incident', 'todo'] as const;

/** Keeps the report short: many closings of one kind stand as one line, at the place of the first. */
function summed(lines: readonly Line[]): Line[] {
  let out = [...lines];
  for (const what of CLOSINGS) {
    const same = (l: Line): boolean => l.structured.type === 'night_done' && l.structured.what === what;
    const count = out.filter(same).length;
    if (count < SUMMED_FROM) continue;
    const at = out.findIndex(same);
    out = out.filter((l) => !same(l));
    out.splice(at, 0, { text: `${count} ${what}(s) closed`, structured: { type: 'night_done', what, label: '', count } });
  }
  return out;
}

/** `reports` are never cut: the person must see every item the evening will soon close by itself. */
function waiting(since: number, who: Audience): Part & { reports: Line[] } {
  let owned = false;
  const mine = (id: string | null): boolean => {
    if (!who.mine(id)) return false;
    owned ||= id !== null;
    return true;
  };
  const line = (what: 'paused' | 'blocked', label: string, project: string | null): Line => ({
    text: `${what}: ${label}`,
    structured: { type: 'night_waiting', what, label: label.slice(0, 160), ...(project && project !== label ? { project } : {}) },
  });
  const whyOf = (e: FinishEntry): NotSecuredWhy | undefined => (e.before as { why?: NotSecuredWhy } | null)?.why;
  // A lasting state is said once, not every morning; a copy that failed is said each time.
  const lasting = (e: FinishEntry): boolean => {
    const why = whyOf(e);
    return (why === 'no_git' || why === 'paused') && saidBefore(e.label, why, since);
  };
  const notSecured = latest(since).filter((e) => e.kind === 'not_secured' && !lasting(e)).map((e): Line => {
    const why = whyOf(e);
    return {
      text: `not_secured: ${e.label} (${e.reason})`,
      structured: { type: 'night_waiting', what: 'not_secured', label: e.label, ...(why ? { why } : {}), ...omittedOf(e) },
    };
  });
  const reports = latest(since).filter((e) => e.kind === 'would_close' && mine(ownerOf(e))).map((e): Line => ({
    text: `would_close: ${e.label} (${e.reason})`,
    structured: { type: 'night_waiting', what: 'would_close', label: e.label, because: e.reason, ...(e.project ? { project: e.project } : {}) },
  }));
  const lines = [
    ...notSecured,
    ...dbApi.listTasks('BLOCKED').map((t) => line('blocked', t.title, t.project ?? null)),
    ...dbApi.listProjectTodo({ status: 'open', limit: 1000 })
      .filter((t) => PAUSE_WORDS.test(t.text) && mine(t.owner_user_id ?? null))
      .map((t) => line('paused', t.text, t.project ?? null)),
  ];
  return { reports, lines, owned };
}

/** Empty when there is nothing to say in any of the three. */
export function topSections(sections: readonly BriefingSection[], since: number): BriefingSection[] {
  const who = audience();
  const { urgent, rest, owned } = decisions(sections, since, who);
  const shown = [...urgent, ...rest.slice(0, Math.max(0, ONLY_YOU_MAX - urgent.length))];
  const more = urgent.length + rest.length - shown.length;
  if (more > 0) shown.push({ text: `${more} more below`, structured: { type: 'only_you_more', count: more } });
  const done = finished(sections, since, who);
  const wait = waiting(since, who);
  const waits = [...wait.reports, ...wait.lines.slice(0, WAITING_MAX)];
  if (shown.length === 0 && done.lines.length === 0 && waits.length === 0) return [];
  const own = (has: boolean): string | undefined => (has ? who.owner : undefined);
  const out = [section('only_you', urgent.length + rest.length, shown, own(owned))];
  if (done.lines.length > 0) out.push(section('night_done', done.lines.length, summed(done.lines).slice(0, DONE_MAX), own(done.owned)));
  if (waits.length > 0) out.push(section('night_waiting', wait.reports.length + wait.lines.length, waits, own(wait.owned)));
  return out;
}
