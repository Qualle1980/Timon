/** Shapes shared by the mail module: the accounts, what a reader returns, and the states shown to the person. */
import { z } from 'zod';

export const MAIL_ACCOUNTS = ['hotmail', 'gmail', 'contact', 'studio'] as const;
export type MailAccountId = (typeof MAIL_ACCOUNTS)[number];

/** Most characters of a message's start that are ever kept. */
export const SNIPPET_MAX = 500;
/** Messages are kept this long, then deleted. */
export const KEEP_DAYS = 30;

/** One message as a reader returns it: header facts and a cleaned start, never a full text. */
export const FetchedMailSchema = z.object({
  id: z.string().min(1).max(300),
  from: z.string().max(400),
  subject: z.string().max(400),
  at: z.number().nullable(),
  bulk: z.boolean(),
  snippet: z.string().max(5000),
  /** IMAP only: the Message-ID, to tell that a forwarded copy is the same message. */
  message_id: z.string().max(400).optional(),
});
export type FetchedMail = z.infer<typeof FetchedMailSchema>;

/** Why an account could not be read; each one is shown as its own state, none is a crash. */
export type AccountProblem =
  | 'python_missing' | 'login_refused' | 'connect_failed' | 'timeout' | 'protocol'
  | 'not_signed_in' | 'server_missing' | 'unexpected_server' | 'no_password' | 'not_set_up';

export type FetchResult = { ok: true; messages: FetchedMail[] } | { ok: false; problem: AccountProblem };

/** A state of one account on the page. `off` = the switch is off, `ok` = read at `checkedAt`. */
export type MailAccountState = 'off' | 'ok' | AccountProblem;

/** Why one message could not be read on demand. `message_gone`: the mailbox renumbered or the message was removed. */
export type ReadProblem = AccountProblem | 'message_gone';

/** What an answer needs from the original message; read from the mailbox on the daemon side, never taken from a caller. */
export type OriginalHeaders = {
  /** The From address, or null when there is none. */
  from: string | null;
  /** Every address of Reply-To (none when the header is absent). */
  replyTo: string[];
  /** IMAP only: the Message-ID and References, for In-Reply-To and References of the answer. */
  messageId: string | null;
  references: string | null;
  subject: string;
  /** Who it was written to, when the mailbox says so. */
  to?: string[];
};

export type OriginalResult =
  | { ok: true; text: string; truncated: boolean; headers: OriginalHeaders }
  | { ok: false; problem: ReadProblem };

/** Most characters of one message text that `mail_read` returns. */
export const READ_TEXT_MAX = 20_000;
/** Most characters of one message text on the person's own page: longer than any real message, a guard for the memory only. */
export const FULL_TEXT_MAX = 1_000_000;
/** Recipients shown for one message. */
export const TO_MAX = 50;

/** Why a send was refused, always before the server accepted the message. `send_not_allowed`: the Hotmail sign-in has no right to send. */
export type SendFailure = AccountProblem | 'send_not_allowed' | 'refused' | 'recipient_refused' | 'bad_input';

/** What came of one send. `unclear`: the message may or may not have left; it is never sent again by itself. */
export type SendOutcome = { kind: 'sent' } | { kind: 'failed'; reason: SendFailure } | { kind: 'unclear' };

/** Most characters of an answer. */
export const REPLY_TEXT_MAX = 5_000;
