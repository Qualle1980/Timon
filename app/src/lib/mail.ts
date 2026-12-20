/** The mail page as `GET /api/mail` answers it (`orchestrator/src/plugins-bundled/mail/`), and its wording. */
import { t } from '@/lib/i18n';

export const MAIL_ACCOUNTS = ['hotmail', 'gmail', 'contact'] as const;
export type MailAccount = (typeof MAIL_ACCOUNTS)[number];

export type MailItem = {
  id: number;
  account: MailAccount;
  from: string;
  subject: string;
  at: number;
  snippet: string;
  level: number | null;
  summary: string | null;
  needsReply: boolean;
  newsletter: boolean;
  ratedBy: 'rule' | 'model' | null;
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
  drafts: DraftItem[];
  important: MailItem[];
  rest: { newsletter: MailGroup; ordinary: MailGroup; unrated: MailGroup };
  running: boolean;
  lastLook: { at: number; triage: string } | null;
  ratingAllowed: boolean;
};

export const REST_KINDS = ['newsletter', 'ordinary', 'unrated'] as const;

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
