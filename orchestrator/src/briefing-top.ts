/**
 * The three parts the morning briefing opens with: what only the person can decide (at most three
 * lines, deadlines first and never dropped), what was finished overnight, and what waits. Built from
 * the sections already read, so nothing is left out: everything else stays below them.
 */
import { dbApi } from './db.js';
import type { BriefingSection, BriefingStructuredItem } from './daily-briefing.js';
import { PAUSE_WORDS } from './evening-todos.js';
import { finishSince, type FinishEntry, type NotSecuredWhy } from './workday-finish-log.js';
import { latestWorkdayRun } from './workday-end-store.js';

export const ONLY_YOU_MAX = 3;
const DONE_MAX = 30;
const WAITING_MAX = 10;

export type Advice = 'deadline' | 'mail' | 'health' | 'approve' | 'rules' | 'leftovers' | 'test';

/** What a copy does not hold; absent when it holds everything. */
type Omitted = { leftOut?: number; ignored?: number };

export type TopStructuredItem =
  /** `of`: the line this is about; without it `about` and `count` or `title` say it. */
  | { type: 'only_you'; advice: Advice; of?: BriefingStructuredItem; title?: string; count?: number; important?: boolean }
  | { type: 'only_you_more'; count: number; important?: boolean }
  | ({ type: 'night_done'; what: 'task' | 'plan' | 'incident' | 'todo' | 'parked' | 'secured' | 'trashed'; label: string; project?: string; to?: string; important?: boolean } & Omitted)
  | ({ type: 'night_waiting'; what: 'paused' | 'blocked' | 'not_secured'; label: string; project?: string; why?: NotSecuredWhy; important?: boolean } & Omitted);

type Line = { text: string; structured: TopStructuredItem };

function section(key: 'only_you' | 'night_done' | 'night_waiting', count: number, lines: Line[], ownerUserId?: string): BriefingSection {
  return { key, ok: true, count, items: lines.map((l) => l.text), structuredItems: lines.map((l) => l.structured), ...(ownerUserId ? { ownerUserId } : {}) };
}

/** Decisions only the person can make, the ones with a deadline first. */
function decisions(sections: readonly BriefingSection[]): { urgent: Line[]; rest: Line[]; ownerUserId?: string } {
  const urgent: Line[] = [];
  const rest: Line[] = [];
  let owner: string | undefined;
  /** One account's own lines only ever join a part that account alone reads. */
  const readable = (s: BriefingSection): boolean => {
    if (s.ownerUserId === undefined) return true;
    owner ??= s.ownerUserId;
    return owner === s.ownerUserId;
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
    if (pressing) urgent.push(line);
    else if (m.needsReply) mail.push(line);
  }
  for (const h of of('health')) {
    if (h.type === 'health_check' && h.status === 'red') rest.push({ text: h.text, structured: { type: 'only_you', advice: 'health', of: h, important: true } });
  }
  const approvals = sections.find((s) => s.key === 'approvals');
  if (approvals?.ok && approvals.count > 0) {
    rest.push({ text: `${approvals.count} approval(s) wait`, structured: { type: 'only_you', advice: 'approve', count: approvals.count, important: true } });
  }
  rest.push(...mail);
  const asked = latestWorkdayRun()?.steps.find((s) => s.id === 'adviser')?.result?.adviser?.askedEntries ?? [];
  const rules = asked.filter((e) => 'kind' in e && e.kind === 'rule').length;
  if (rules > 0) rest.push({ text: `${rules} memory rule(s) wait`, structured: { type: 'only_you', advice: 'rules', count: rules } });
  const leftovers = sections.find((s) => s.key === 'to_delete')?.count ?? 0;
  if (leftovers > 0) rest.push({ text: `${leftovers} leftover(s): delete?`, structured: { type: 'only_you', advice: 'leftovers', count: leftovers } });
  for (const todo of dbApi.listProjectTodo({ status: 'open', limit: 1000 })) {
    if (todo.progress !== 'to_test' || (todo.owner_user_id ?? null) !== null) continue;
    rest.push({ text: `test: ${todo.text}`, structured: { type: 'only_you', advice: 'test', title: todo.text.slice(0, 160) } });
  }
  return { urgent, rest, ...(owner ? { ownerUserId: owner } : {}) };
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

function finished(sections: readonly BriefingSection[], since: number): Line[] {
  const out: Line[] = [];
  for (const e of latest(since)) {
    if (e.kind === 'not_secured') continue;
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
  return out;
}

function waiting(since: number): Line[] {
  const line = (what: 'paused' | 'blocked', label: string, project: string | null): Line => ({
    text: `${what}: ${label}`,
    structured: { type: 'night_waiting', what, label: label.slice(0, 160), ...(project && project !== label ? { project } : {}) },
  });
  const notSecured = latest(since).filter((e) => e.kind === 'not_secured').map((e): Line => {
    const why = (e.before as { why?: NotSecuredWhy } | null)?.why;
    return {
      text: `not_secured: ${e.label} (${e.reason})`,
      structured: { type: 'night_waiting', what: 'not_secured', label: e.label, ...(why ? { why } : {}), ...omittedOf(e) },
    };
  });
  return [
    ...notSecured,
    ...dbApi.listTasks('BLOCKED').map((t) => line('blocked', t.title, t.project ?? null)),
    ...dbApi.listProjectTodo({ status: 'open', limit: 1000 })
      .filter((t) => (t.owner_user_id ?? null) === null && PAUSE_WORDS.test(t.text))
      .map((t) => line('paused', t.text, t.project ?? null)),
  ];
}

/** Empty when there is nothing to say in any of the three. */
export function topSections(sections: readonly BriefingSection[], since: number): BriefingSection[] {
  const { urgent, rest, ownerUserId } = decisions(sections);
  const shown = [...urgent, ...rest.slice(0, Math.max(0, ONLY_YOU_MAX - urgent.length))];
  const more = urgent.length + rest.length - shown.length;
  if (more > 0) shown.push({ text: `${more} more below`, structured: { type: 'only_you_more', count: more } });
  const done = finished(sections, since);
  const wait = waiting(since);
  if (shown.length === 0 && done.length === 0 && wait.length === 0) return [];
  const out = [section('only_you', urgent.length + rest.length, shown, ownerUserId)];
  if (done.length > 0) out.push(section('night_done', done.length, done.slice(0, DONE_MAX)));
  if (wait.length > 0) out.push(section('night_waiting', wait.length, wait.slice(0, WAITING_MAX)));
  return out;
}
