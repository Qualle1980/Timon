/** The mail page as `GET /api/mail` answers it (`orchestrator/src/plugins-bundled/mail/`), and its wording. */
import { t } from '@/lib/i18n';
import { formatDate, formatDateTime, formatTime } from '@/lib/intl';

export const MAIL_ACCOUNTS = ['hotmail', 'gmail', 'contact', 'studio'] as const;
export type MailAccount = (typeof MAIL_ACCOUNTS)[number];

/** The folded groups, in the order of the page (the sent answers stand before `done`). */
export const REST_KINDS = ['ordinary', 'github', 'jobs', 'housing', 'dot', 'signin', 'newsletter', 'past', 'unrated', 'done'] as const;
export type RestKind = (typeof REST_KINDS)[number];
/** Why a line is important; the daemon works it out at the moment it answers. */
export type MailBadge = 'security' | 'today' | 'overdue' | 'important';

export type MailItem = {
  id: number;
  account: MailAccount;
  from: string;
  subject: string;
  at: number;
  snippet: string;
  level: number | null;
  group: 'important' | RestKind;
  badge: MailBadge | null;
  /** The date the mail names, as local wall time: `2026-12-20` or `2026-12-20T15:30`. */
  due: string | null;
  dueKind: 'appointment' | 'deadline' | null;
  summary: string | null;
  needsReply: boolean;
  newsletter: boolean;
  ratedBy: 'rule' | 'model' | null;
  doneAt: number | null;
};

export type MailAccountView = {
  id: MailAccount;
  enabled: boolean;
  /** The separate switch for sending answers from this mailbox. */
  sendEnabled: boolean;
  /** `off`, `pending`, `ok` or the reason the mailbox could not be read. */
  state: string;
  checkedAt: number | null;
  readCount: number;
  count: number;
  important: number;
};

export type DraftStatus = 'draft' | 'sending' | 'sent' | 'failed' | 'unclear';

/** An answer waiting for the person; `version` is what a send or a change must name. All text in it is plain text. */
export type DraftItem = {
  id: number;
  account: MailAccount;
  to: string;
  originalFrom: string;
  replyToDiffers: boolean;
  fromAddress: string;
  subject: string;
  text: string;
  excerpt: string;
  version: number;
  status: DraftStatus;
  reason: string | null;
  createdAt: number;
  sentAt: number | null;
};

export type MailGroup = { count: number; items: MailItem[] };

export type MailReply = {
  accounts: MailAccountView[];
  /** Answers that still need the person. */
  drafts: DraftItem[];
  /** Answers sent in the last day. */
  sent: DraftItem[];
  important: MailItem[];
  rest: Record<RestKind, MailGroup>;
  running: boolean;
  lastLook: { at: number; triage: string } | null;
  ratingAllowed: boolean;
};

/** One whole mail, fetched from the mailbox for this view and kept nowhere. */
export type FullMail =
  | { ok: true; id: number; from: string; to: string[]; at: number; subject: string; text: string; truncated: boolean }
  | { ok: false; problem: string };

/** One file of a mail as the daemon lists it (`orchestrator/src/plugins-bundled/mail/attachments.ts`). The name is already safe to show and save. */
export type MailAttachment = {
  id: string;
  name: string;
  size: number | null;
  type: string;
  inline: boolean;
  downloadable: boolean;
  risky: boolean;
};

export type AttachmentList =
  | { ok: true; attachments: MailAttachment[] }
  | { ok: false; problem: string };

/** The daemon refuses a bigger file; the page says so before anyone clicks. */
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
/** A picture is shown in the page only up to this size; a bigger one is only saved. */
export const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;
/** The picture types the page may show (the daemon checks the first bytes too). Never SVG, never HTML. */
export const PREVIEW_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export const canPreview = (file: MailAttachment): boolean =>
  file.downloadable && !file.risky && (PREVIEW_TYPES as readonly string[]).includes(file.type.toLowerCase())
  && (file.size === null || file.size <= PREVIEW_MAX_BYTES);

export const tooLarge = (file: MailAttachment): boolean => file.size !== null && file.size > ATTACHMENT_MAX_BYTES;

/** Problems the person can fix themselves: shown as a notice and not as a failure. */
export function stateTone(state: string): 'ok' | 'quiet' | 'problem' {
  if (state === 'ok') return 'ok';
  return state === 'off' || state === 'pending' ? 'quiet' : 'problem';
}

export function stateText(account: MailAccountView, when: string): string {
  return t(`mailPage.state.${account.state}`, { when, count: account.readCount });
}

/** Why some lines carry no rating; null when none lack one. */
export function unratedNotice(reply: MailReply): 'notAllowed' | 'waiting' | null {
  if (reply.rest.unrated.count === 0) return null;
  return reply.ratingAllowed ? 'waiting' : 'notAllowed';
}

/** True when no mailbox is switched on. */
export function allOff(reply: MailReply): boolean {
  return reply.accounts.every((a) => !a.enabled);
}

/** Wall time without a zone: read as this machine's local time, whatever a browser would guess for a bare date. */
function dueDate(due: string): Date | null {
  const date = new Date(due.includes('T') ? due : `${due}T00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function badgeText(mail: Pick<MailItem, 'badge' | 'due'>): string {
  const at = mail.badge === 'today' && mail.due?.includes('T') ? dueDate(mail.due) : null;
  if (at) return t('mailPage.badge.todayAt', { time: formatTime(at) });
  return mail.badge ? t(`mailPage.badge.${mail.badge}`) : '';
}

/** The date a mail names, in words; empty when it names none. */
export function dueText(due: string | null): string {
  const date = due ? dueDate(due) : null;
  if (!due || !date) return '';
  return due.includes('T') ? formatDateTime(date, { dateStyle: 'medium', timeStyle: 'short' }) : formatDate(date);
}

/** A sent answer leaves the waiting ones the moment the daemon says it went, without waiting for the next look at the page. */
export function withDraft(reply: MailReply, draft: DraftItem): MailReply {
  const others = (list: DraftItem[]): DraftItem[] => list.filter((d) => d.id !== draft.id);
  if (draft.status === 'sent') return { ...reply, drafts: others(reply.drafts), sent: [draft, ...others(reply.sent)] };
  return { ...reply, drafts: reply.drafts.map((d) => (d.id === draft.id ? draft : d)) };
}

/** Ticking off moves the line at once; the next answer of the daemon settles the order and the counts per mailbox. */
export function withDone(reply: MailReply, mail: MailItem, done: boolean, now: number): MailReply {
  if (!done) return { ...reply, rest: { ...reply.rest, done: without(reply.rest.done, mail.id) } };
  const moved: MailItem = { ...mail, group: 'done', badge: null, doneAt: now };
  const group = without(reply.rest.done, mail.id);
  return {
    ...reply,
    important: reply.important.filter((m) => m.id !== mail.id),
    rest: { ...reply.rest, done: { count: group.count + 1, items: [moved, ...group.items] } },
  };
}

function without(group: MailGroup, id: number): MailGroup {
  const items = group.items.filter((m) => m.id !== id);
  return { count: group.count - (group.items.length - items.length), items };
}
