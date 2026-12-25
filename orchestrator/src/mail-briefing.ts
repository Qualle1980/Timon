/**
 * The mail part of the daily briefing. The module `@timon/mail` sets the source while it runs, so the briefing names it
 * without importing a plugin, and a switched-off module leaves no section behind. Like the job search it belongs to one
 * account: the first superadmin's (`ownerUserId` on the section).
 */
export type MailBriefingAccount = {
  account: 'hotmail' | 'gmail' | 'contact' | 'studio';
  /** `ok`, `pending` (not looked at yet) or the reason the mailbox could not be read. */
  state: string;
  /** Lines kept for this mailbox from the last 24 hours, and how many of them are important (level 2 or 3). */
  recent: number;
  importantCount: number;
};

export type MailBriefing = {
  ownerUserId: string;
  accounts: MailBriefingAccount[];
  /** The important ones, one line each: security warnings first, then what is due today, then the newest; cut by the module. `level` is 3 only for today. */
  mails: Array<{ account: 'hotmail' | 'gmail' | 'contact' | 'studio'; from: string; subject: string; summary: string; level: number; needsReply: boolean; badge: 'security' | 'today' | 'overdue' | 'important'; due: string | null }>;
  /** Lines without a rating (the model is not allowed, or has not looked yet). */
  unrated: number;
};

let source: ((now: number) => MailBriefing | null) | null = null;

export function setMailBriefingSource(next: ((now: number) => MailBriefing | null) | null): void {
  source = next;
}

/** Null when no mailbox is switched on. */
export function mailBriefing(now: number): MailBriefing | null {
  return source ? source(now) : null;
}
