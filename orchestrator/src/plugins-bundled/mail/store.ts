/**
 * What the mail module keeps, always per account of Timon: one line per message (sender, subject, time, the mailbox,
 * at most 500 characters of the start, and the sort result) and the last state of each mailbox. Never a full text.
 * Lines older than 30 days are deleted. Every function takes the owner. Answers waiting for the person (`drafts.ts`) live
 * in the same database and are deleted after the same time.
 */
import { db } from '../../db.js';
import { KEEP_DAYS, type MailAccountState, type FetchedMail, type MailAccountId } from './types.js';

db.exec(`
CREATE TABLE IF NOT EXISTS mail_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id TEXT NOT NULL,
  account TEXT NOT NULL,
  ext_id TEXT NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  snippet TEXT NOT NULL,
  bulk INTEGER NOT NULL DEFAULT 0,
  level INTEGER,
  rated_by TEXT,
  summary TEXT,
  needs_reply INTEGER,
  rate_tries INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL,
  UNIQUE (owner_user_id, account, ext_id),
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mail_items_owner ON mail_items(owner_user_id, received_at);
CREATE TABLE IF NOT EXISTS mail_account_state (
  owner_user_id TEXT NOT NULL,
  account TEXT NOT NULL,
  state TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  read_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_user_id, account),
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mail_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id TEXT NOT NULL,
  account TEXT NOT NULL,
  ext_id TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  reply_to_differs INTEGER NOT NULL DEFAULT 0,
  subject TEXT NOT NULL,
  text TEXT NOT NULL,
  in_reply_to TEXT,
  refs TEXT,
  original_from TEXT NOT NULL,
  original_excerpt TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_mail_drafts_owner ON mail_drafts(owner_user_id, created_at);
`);

export type MailRow = {
  id: number;
  account: MailAccountId;
  ext_id: string;
  sender: string;
  subject: string;
  received_at: number;
  snippet: string;
  bulk: number;
  level: number | null;
  rated_by: 'rule' | 'model' | null;
  summary: string | null;
  needs_reply: number | null;
  rate_tries: number;
  fetched_at: number;
};

/** A message the model left out three times stays unrated. */
export const RATE_TRIES_MAX = 3;

/**
 * A newsletter header gives level 0 by rule until the model has looked: portals and authorities send answers the person
 * waits for with the same header, so the rule alone must not bury them. Returns whether the line is new.
 */
export function addMail(owner: string, account: MailAccountId, mail: FetchedMail, now: number): boolean {
  const changes = db.prepare(`INSERT INTO mail_items
    (owner_user_id, account, ext_id, sender, subject, received_at, snippet, bulk, level, rated_by, fetched_at)
    VALUES (@owner, @account, @id, @from, @subject, @at, @snippet, @bulk, @level, @by, @now)
    ON CONFLICT(owner_user_id, account, ext_id) DO NOTHING`).run({
    owner, account, id: mail.id, from: mail.from, subject: mail.subject, at: mail.at ?? now, snippet: mail.snippet,
    bulk: mail.bulk ? 1 : 0, level: mail.bulk ? 0 : null, by: mail.bulk ? 'rule' : null, now,
  }).changes;
  return changes > 0;
}

export function listMail(owner: string, options: { account?: MailAccountId; limit?: number } = {}): MailRow[] {
  return db.prepare(`SELECT * FROM mail_items WHERE owner_user_id = @owner AND (@account IS NULL OR account = @account)
    ORDER BY received_at DESC, id DESC LIMIT @limit`).all({ owner, account: options.account ?? null, limit: options.limit ?? 500 }) as MailRow[];
}

/** Lines the model has not rated and was not asked about too often; personal mail before newsletters, then the newest. */
export function waitingForRating(owner: string, max: number): MailRow[] {
  return db.prepare(`SELECT * FROM mail_items WHERE owner_user_id = ? AND rated_by IS NOT 'model' AND rate_tries < ?
    ORDER BY bulk, received_at DESC, id DESC LIMIT ?`).all(owner, RATE_TRIES_MAX, max) as MailRow[];
}

export function countTries(owner: string, ids: readonly number[]): void {
  const stmt = db.prepare('UPDATE mail_items SET rate_tries = rate_tries + 1 WHERE owner_user_id = ? AND id = ?');
  db.transaction(() => { for (const id of ids) stmt.run(owner, id); })();
}

export function setRating(owner: string, id: number, rating: { level: number; summary: string; needsReply: boolean }): void {
  db.prepare(`UPDATE mail_items SET level = ?, rated_by = 'model', summary = ?, needs_reply = ? WHERE owner_user_id = ? AND id = ?`)
    .run(rating.level, rating.summary, rating.needsReply ? 1 : 0, owner, id);
}

/** Deletes what is older than the keeping time; returns how many lines went. */
export function pruneOld(owner: string, now: number): number {
  const cut = now - KEEP_DAYS * 86_400_000;
  // A draft that is being sent is never deleted under the send.
  db.prepare("DELETE FROM mail_drafts WHERE owner_user_id = ? AND created_at < ? AND status != 'sending'").run(owner, cut);
  return db.prepare('DELETE FROM mail_items WHERE owner_user_id = ? AND received_at < ?').run(owner, cut).changes;
}

export function setAccountState(owner: string, account: MailAccountId, state: MailAccountState, now: number, readCount = 0): void {
  db.prepare(`INSERT INTO mail_account_state (owner_user_id, account, state, checked_at, read_count) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner_user_id, account) DO UPDATE SET state = excluded.state, checked_at = excluded.checked_at, read_count = excluded.read_count`)
    .run(owner, account, state, now, readCount);
}

export type StoredState = { account: MailAccountId; state: MailAccountState; checkedAt: number; readCount: number };
export function accountStates(owner: string): StoredState[] {
  const rows = db.prepare('SELECT account, state, checked_at, read_count FROM mail_account_state WHERE owner_user_id = ?').all(owner) as
    Array<{ account: MailAccountId; state: MailAccountState; checked_at: number; read_count: number }>;
  return rows.map((r) => ({ account: r.account, state: r.state, checkedAt: r.checked_at, readCount: r.read_count }));
}
