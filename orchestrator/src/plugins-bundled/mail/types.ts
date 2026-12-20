/** Shapes shared by the mail module: the accounts, what a reader returns, and the states shown to the person. */
import { z } from 'zod';

export const MAIL_ACCOUNTS = ['hotmail', 'gmail', 'contact'] as const;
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
});
export type FetchedMail = z.infer<typeof FetchedMailSchema>;

/** Why an account could not be read; each one is shown as its own state, none is a crash. */
export type AccountProblem =
  | 'python_missing' | 'login_refused' | 'connect_failed' | 'timeout' | 'protocol'
  | 'not_signed_in' | 'server_missing' | 'unexpected_server' | 'no_password' | 'not_set_up';

export type FetchResult = { ok: true; messages: FetchedMail[] } | { ok: false; problem: AccountProblem };

/** A state of one account on the page. `off` = the switch is off, `ok` = read at `checkedAt`. */
export type MailAccountState = 'off' | 'ok' | AccountProblem;
