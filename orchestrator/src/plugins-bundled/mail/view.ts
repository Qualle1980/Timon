/** What leaves the store: the page, the briefing part and the General's read-only list. Only cleaned lines. */
import { seatOwner } from '../../jobs-briefing.js';
import type { MailBriefing } from '../../mail-briefing.js';
import { enabledAccounts, sendEnabled } from './config.js';
import { draftView, isWaiting, listDrafts, type DraftView } from './drafts.js';
import type { DueKind } from './due.js';
import { placeOf, REST_GROUPS, type Badge, type MailGroup, type Place, type RestGroup } from './groups.js';
import { accountStates, listMail, type MailRow } from './store.js';
import { MAIL_ACCOUNTS, type MailAccountState, type MailAccountId } from './types.js';

const GROUP_MAX = 100;
const BRIEFING_MAX = 5;
const BRIEFING_DAYS = 2;

export type MailView = {
  id: number; account: MailAccountId; from: string; subject: string; at: number; snippet: string;
  /** As of now: 3 only while the date the message names is today (see `groups.ts`). */
  level: number | null;
  group: MailGroup; badge: Badge | null;
  /** The date the message names, local wall time; null when it names none. */
  due: string | null; dueKind: DueKind | null;
  summary: string | null; needsReply: boolean; newsletter: boolean; ratedBy: 'rule' | 'model' | null;
  doneAt: number | null;
};
/** Without the text: what the General reads. */
export type MailLine = Omit<MailView, 'snippet'>;

export type Placed = { row: MailRow; place: Place };

export function mailView({ row, place }: Placed): MailView {
  return {
    id: row.id, account: row.account, from: row.sender, subject: row.subject, at: row.received_at, snippet: row.snippet,
    level: place.level, group: place.group, badge: place.badge, due: row.due, dueKind: row.due_kind,
    summary: row.summary, needsReply: row.needs_reply === 1, newsletter: row.bulk === 1, ratedBy: row.rated_by, doneAt: row.done_at,
  };
}
export function mailLine(placed: Placed): MailLine {
  const { snippet: _snippet, ...line } = mailView(placed);
  return line;
}

const BADGE_ORDER: Readonly<Record<Badge, number>> = { security: 0, today: 1, overdue: 2, important: 3 };
const byImportance = (a: Placed, b: Placed): number =>
  BADGE_ORDER[a.place.badge ?? 'important'] - BADGE_ORDER[b.place.badge ?? 'important']
  // Today's dates in the order of the day.
  || (a.place.badge === 'today' && b.place.badge === 'today' ? (a.row.due ?? '').localeCompare(b.row.due ?? '') : 0)
  || b.row.received_at - a.row.received_at;

/** Lines of the mailboxes that are switched on, each with its place as of `now`; a switched-off mailbox shows nothing, its old lines wait to be deleted. */
export function shownMail(owner: string, now: number): Placed[] {
  const on = new Set<MailAccountId>(enabledAccounts());
  const rows = listMail(owner).filter((row) => on.has(row.account));
  // Mail to the studio address is also forwarded to Gmail: while both are read, the studio line stands for both.
  const studio = new Set(rows.flatMap((row) => (row.account === 'studio' && row.message_id ? [row.message_id] : [])));
  return rows.filter((row) => !(row.account === 'gmail' && row.message_id !== null && studio.has(row.message_id)))
    .map((row) => ({ row, place: placeOf(row, now) }));
}
const isImportant = (p: Placed): boolean => p.place.group === 'important';

export type PageState = MailAccountState | 'pending';
export type AccountView = { id: MailAccountId; enabled: boolean; sendEnabled: boolean; state: PageState; checkedAt: number | null; readCount: number; count: number; important: number };

export function accountViews(owner: string, shown: readonly Placed[]): AccountView[] {
  const on = new Set<MailAccountId>(enabledAccounts());
  const stored = new Map(accountStates(owner).map((s) => [s.account, s]));
  return MAIL_ACCOUNTS.map((id) => {
    const mine = shown.filter((p) => p.row.account === id);
    const s = stored.get(id);
    return {
      id, enabled: on.has(id), sendEnabled: sendEnabled(id), state: !on.has(id) ? 'off' : s && s.state !== 'off' ? s.state : 'pending',
      checkedAt: on.has(id) && s ? s.checkedAt : null, readCount: s?.readCount ?? 0,
      count: mine.length, important: mine.filter(isImportant).length,
    };
  });
}

export type MailPage = {
  accounts: AccountView[];
  /** Answers that still need the person, newest first. */
  drafts: DraftView[];
  /** Answers sent in the last 7 days. */
  sent: DraftView[];
  important: MailView[];
  /** `count` is the whole group, `items` its newest lines. */
  rest: Record<RestGroup, { count: number; items: MailView[] }>;
};

export function mailPage(owner: string, now = Date.now()): MailPage {
  const shown = shownMail(owner, now);
  const drafts = listDrafts(owner, now);
  const group = (name: RestGroup) => {
    const list = shown.filter((p) => p.place.group === name);
    // What was ticked off last comes first: that is the one to take back.
    if (name === 'done') list.sort((a, b) => (b.row.done_at ?? 0) - (a.row.done_at ?? 0));
    return { count: list.length, items: list.slice(0, GROUP_MAX).map(mailView) };
  };
  return {
    accounts: accountViews(owner, shown),
    drafts: drafts.filter(isWaiting).map(draftView),
    sent: drafts.filter((d) => !isWaiting(d)).map(draftView),
    important: shown.filter(isImportant).sort(byImportance).map(mailView),
    rest: Object.fromEntries(REST_GROUPS.map((name) => [name, group(name)])) as MailPage['rest'],
  };
}

/**
 * The part of the daily briefing: numbers per mailbox and the important lines of the last two days, and whatever is due
 * today, however old the message is. Null while no mailbox is switched on.
 */
export function briefingPart(now: number): MailBriefing | null {
  const owner = seatOwner();
  if (!owner || enabledAccounts().length === 0) return null;
  const shown = shownMail(owner, now);
  const day = now - 86_400_000;
  const important = shown.filter((p) => isImportant(p) && (p.place.badge === 'today' || p.row.received_at >= now - BRIEFING_DAYS * 86_400_000)).sort(byImportance);
  return {
    ownerUserId: owner,
    accounts: accountViews(owner, shown).filter((a) => a.enabled).map((a) => ({
      account: a.id, state: a.state,
      recent: shown.filter((p) => p.row.account === a.id && p.row.received_at >= day).length,
      importantCount: important.filter((p) => p.row.account === a.id).length,
    })),
    mails: important.slice(0, BRIEFING_MAX).map(({ row, place }) => ({
      account: row.account, from: row.sender, subject: row.subject, summary: row.summary ?? '', level: place.level ?? 0, needsReply: row.needs_reply === 1,
      badge: place.badge ?? 'important', due: row.due,
    })),
    unrated: shown.filter((p) => p.place.group === 'unrated').length,
  };
}
