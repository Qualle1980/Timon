/**
 * What the mail module keeps, always per account of Timon: one line per message (sender, subject, time, the mailbox,
 * at most 500 characters of the start, and the sort result) and the last state of each mailbox. Never a full text.
 * Also whether the person ticked a line off: that is kept here only, the mailbox never hears of it.
 * Lines older than 30 days are deleted. Every function takes the owner. Answers waiting for the person (`drafts.ts`) live
 * in the same database and are deleted after the same time.
 */
import { db } from '../../db.js';
import type { DueKind } from './due.js';
import type { Category } from './groups.js';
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

/**
 * The way the model sorts. A line rated by an older version is looked at once more; raise it when the kinds change.
 * Version 1 had only a level, version 2 knows the kind and the date.
 */
export const SORT_VERSION = 2;

/** Brings an older table up to date: safe to run again, and all of it or nothing. */
export function upgradeMailItems(): void {
  db.transaction(() => {
    const columns = new Set((db.pragma('table_info(mail_items)') as Array<{ name: string }>).map((c) => c.name));
    const add = (name: string, type: string): boolean => {
      if (columns.has(name)) return false;
      db.exec(`ALTER TABLE mail_items ADD COLUMN ${name} ${type}`);
      return true;
    };
    add('category', 'TEXT');
    add('due', 'TEXT');
    add('due_kind', 'TEXT');
    add('done_at', 'INTEGER');
    add('message_id', 'TEXT');
    add('rate_fails', 'INTEGER NOT NULL DEFAULT 0');
    // Every line gets its tries back once, with the column: a later start must not hand them out again.
    if (add('sort_version', 'INTEGER NOT NULL DEFAULT 1')) db.exec('UPDATE mail_items SET rate_tries = 0');
  }).immediate();
}
upgradeMailItems();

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
  message_id: string | null;
  category: Category | null;
  /** Local wall time, `2026-12-20` or `2026-12-20T15:30` (see `due.ts`). */
  due: string | null;
  due_kind: DueKind | null;
  /** When the person ticked the line off; null = not. */
  done_at: number | null;
  rate_fails: number;
  sort_version: number;
};

/** A message the model left out three times stays unrated. */
export const RATE_TRIES_MAX = 3;
/** A call that broke off says nothing about the messages, so it may happen more often: six hours at one look in half an hour. */
export const RATE_FAILS_MAX = 12;
/** More lines than the mailboxes bring in the keeping time: an old important line must not fall off the page. */
const LIST_MAX = 5_000;

/**
 * A newsletter header gives level 0 by rule until the model has looked: portals and authorities send answers the person
 * waits for with the same header, so the rule alone must not bury them. Returns whether the line is new.
 */
export function addMail(owner: string, account: MailAccountId, mail: FetchedMail, now: number): boolean {
  const changes = db.prepare(`INSERT INTO mail_items
    (owner_user_id, account, ext_id, sender, subject, received_at, snippet, bulk, level, rated_by, fetched_at, message_id)
    VALUES (@owner, @account, @id, @from, @subject, @at, @snippet, @bulk, @level, @by, @now, @messageId)
    ON CONFLICT(owner_user_id, account, ext_id) DO NOTHING`).run({
    owner, account, id: mail.id, from: mail.from, subject: mail.subject, at: mail.at ?? now, snippet: mail.snippet,
    bulk: mail.bulk ? 1 : 0, level: mail.bulk ? 0 : null, by: mail.bulk ? 'rule' : null, now, messageId: mail.message_id || null,
  }).changes;
  // A line kept before Message-IDs were stored gets it on the next look.
  if (changes === 0 && mail.message_id) {
    db.prepare('UPDATE mail_items SET message_id = ? WHERE owner_user_id = ? AND account = ? AND ext_id = ? AND message_id IS NULL')
      .run(mail.message_id, owner, account, mail.id);
  }
  return changes > 0;
}

export function listMail(owner: string, options: { account?: MailAccountId; limit?: number } = {}): MailRow[] {
  // A mail whose answer was already sent no longer waits for one.
  const answered = new Set((db.prepare(`SELECT account, ext_id FROM mail_drafts WHERE owner_user_id = ? AND status = 'sent'`).all(owner) as { account: string; ext_id: string }[])
    .map((d) => `${d.account}\u0000${d.ext_id}`));
  return (db.prepare(`SELECT * FROM mail_items WHERE owner_user_id = @owner AND (@account IS NULL OR account = @account)
    ORDER BY received_at DESC, id DESC LIMIT @limit`).all({ owner, account: options.account ?? null, limit: options.limit ?? LIST_MAX }) as MailRow[])
    .map((row) => (row.needs_reply === 1 && answered.has(`${row.account}\u0000${row.ext_id}`) ? { ...row, needs_reply: 0 } : row));
}

export function getMail(owner: string, id: number): MailRow | undefined {
  return db.prepare('SELECT * FROM mail_items WHERE owner_user_id = ? AND id = ?').get(owner, id) as MailRow | undefined;
}

/**
 * Lines the model has not sorted in the present way and was not asked about too often: the ones never rated first
 * (personal mail before newsletters, then the newest), then the ones rated before there were kinds.
 */
export function waitingForRating(owner: string, max: number): MailRow[] {
  return db.prepare(`SELECT * FROM mail_items WHERE owner_user_id = ? AND sort_version < ? AND rate_tries < ? AND rate_fails < ?
    ORDER BY rated_by IS 'model', bulk, received_at DESC, id DESC LIMIT ?`).all(owner, SORT_VERSION, RATE_TRIES_MAX, RATE_FAILS_MAX, max) as MailRow[];
}

/** The call itself broke off (no answer at all). */
export function countFails(owner: string, ids: readonly number[]): void {
  const stmt = db.prepare('UPDATE mail_items SET rate_fails = rate_fails + 1 WHERE owner_user_id = ? AND id = ?');
  db.transaction(() => { for (const id of ids) stmt.run(owner, id); })();
}

export function countTries(owner: string, ids: readonly number[]): void {
  const stmt = db.prepare('UPDATE mail_items SET rate_tries = rate_tries + 1 WHERE owner_user_id = ? AND id = ?');
  db.transaction(() => { for (const id of ids) stmt.run(owner, id); })();
}

export type StoredRating = { level: number; summary: string; needsReply: boolean; category: Category; due: string | null; dueKind: DueKind | null };
/** Never touches `done_at`: what the person ticked off stays ticked off. */
export function setRating(owner: string, id: number, rating: StoredRating): void {
  db.prepare(`UPDATE mail_items SET level = ?, rated_by = 'model', summary = ?, needs_reply = ?, category = ?, due = ?, due_kind = ?, sort_version = ?
    WHERE owner_user_id = ? AND id = ?`)
    .run(rating.level, rating.summary, rating.needsReply ? 1 : 0, rating.category, rating.due, rating.dueKind, SORT_VERSION, owner, id);
}

/** Ticks a line off, or takes it back. Only here: no mailbox is asked or told. Returns false when there is no such line. */
export function setDone(owner: string, id: number, done: boolean, now: number): boolean {
  return db.prepare('UPDATE mail_items SET done_at = CASE WHEN ? THEN COALESCE(done_at, ?) END WHERE owner_user_id = ? AND id = ?')
    .run(done ? 1 : 0, now, owner, id).changes > 0;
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
