/** What leaves the store: the page, the briefing part and the General's read-only list. Only cleaned lines. */
import { seatOwner } from '../../jobs-briefing.js';
import type { MailBriefing } from '../../mail-briefing.js';
import { enabledAccounts, sendEnabled } from './config.js';
import { draftView, listDrafts, type DraftView } from './drafts.js';
import { accountStates, listMail, type MailRow } from './store.js';
import { MAIL_ACCOUNTS, type MailAccountState, type MailAccountId } from './types.js';

/** From this level on a message is "important"; 3 is "needs the person today". */
export const IMPORTANT_LEVEL = 2;
const GROUP_MAX = 100;
const BRIEFING_MAX = 5;

export type MailView = {
  id: number; account: MailAccountId; from: string; subject: string; at: number; snippet: string;
  level: number | null; summary: string | null; needsReply: boolean; newsletter: boolean; ratedBy: 'rule' | 'model' | null;
};
/** Without the text: what the General reads. */
export type MailLine = Omit<MailView, 'snippet'>;

export function mailView(row: MailRow): MailView {
  return {
    id: row.id, account: row.account, from: row.sender, subject: row.subject, at: row.received_at, snippet: row.snippet,
    level: row.level, summary: row.summary, needsReply: row.needs_reply === 1, newsletter: row.bulk === 1, ratedBy: row.rated_by,
  };
}
export function mailLine(row: MailRow): MailLine {
  const { snippet: _snippet, ...line } = mailView(row);
  return line;
}

const byImportance = (a: MailRow, b: MailRow): number => (b.level ?? 0) - (a.level ?? 0) || b.received_at - a.received_at;

/** Lines of the mailboxes that are switched on; a switched-off mailbox shows nothing, its old lines wait to be deleted. */
export function shownMail(owner: string): MailRow[] {
  const on = new Set<MailAccountId>(enabledAccounts());
  return listMail(owner).filter((row) => on.has(row.account));
}

export type PageState = MailAccountState | 'pending';
export type AccountView = { id: MailAccountId; enabled: boolean; sendEnabled: boolean; state: PageState; checkedAt: number | null; readCount: number; count: number; important: number };

export function accountViews(owner: string, rows: readonly MailRow[]): AccountView[] {
  const on = new Set<MailAccountId>(enabledAccounts());
  const stored = new Map(accountStates(owner).map((s) => [s.account, s]));
  return MAIL_ACCOUNTS.map((id) => {
    const mine = rows.filter((r) => r.account === id);
    const s = stored.get(id);
    return {
      id, enabled: on.has(id), sendEnabled: sendEnabled(id), state: !on.has(id) ? 'off' : s && s.state !== 'off' ? s.state : 'pending',
      checkedAt: on.has(id) && s ? s.checkedAt : null, readCount: s?.readCount ?? 0,
      count: mine.length, important: mine.filter((r) => (r.level ?? 0) >= IMPORTANT_LEVEL).length,
    };
  });
}

export type MailPage = {
  accounts: AccountView[];
  /** Answers waiting for the person, newest first, and the ones sent in the last day. */
  drafts: DraftView[];
  important: MailView[];
  rest: { newsletter: { count: number; items: MailView[] }; ordinary: { count: number; items: MailView[] }; unrated: { count: number; items: MailView[] } };
};

export function mailPage(owner: string, now = Date.now()): MailPage {
  const rows = shownMail(owner);
  const important = rows.filter((r) => (r.level ?? 0) >= IMPORTANT_LEVEL).sort(byImportance);
  const rest = rows.filter((r) => (r.level ?? 0) < IMPORTANT_LEVEL);
  const group = (list: MailRow[]) => ({ count: list.length, items: list.slice(0, GROUP_MAX).map(mailView) });
  return {
    accounts: accountViews(owner, rows),
    drafts: listDrafts(owner, now).map(draftView),
    important: important.map(mailView),
    rest: {
      newsletter: group(rest.filter((r) => r.bulk === 1)),
      ordinary: group(rest.filter((r) => r.bulk !== 1 && r.level !== null)),
      unrated: group(rest.filter((r) => r.bulk !== 1 && r.level === null)),
    },
  };
}

/** The part of the daily briefing: numbers per mailbox and the important lines. Null while no mailbox is switched on. */
export function briefingPart(now: number): MailBriefing | null {
  const owner = seatOwner();
  if (!owner || enabledAccounts().length === 0) return null;
  const rows = shownMail(owner);
  const day = now - 86_400_000;
  const important = rows.filter((r) => (r.level ?? 0) >= IMPORTANT_LEVEL && r.received_at >= now - 2 * 86_400_000).sort(byImportance);
  return {
    ownerUserId: owner,
    accounts: accountViews(owner, rows).filter((a) => a.enabled).map((a) => ({
      account: a.id, state: a.state,
      recent: rows.filter((r) => r.account === a.id && r.received_at >= day).length,
      importantCount: important.filter((r) => r.account === a.id).length,
    })),
    mails: important.slice(0, BRIEFING_MAX).map((r) => ({ account: r.account, from: r.sender, subject: r.subject, summary: r.summary ?? '', level: r.level ?? 0, needsReply: r.needs_reply === 1 })),
    unrated: rows.filter((r) => r.level === null).length,
  };
}
