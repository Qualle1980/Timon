/**
 * Answers waiting for the person. The General writes only the TEXT of a draft; everything else (the mailbox, the
 * recipient, the subject, the threading headers) comes from the original message as the daemon reads it from the
 * mailbox, never from a caller. The person sees the whole draft on the page and presses Send, Change or Discard.
 *
 * Sending is bound to the text that was shown: each change counts up `version`, and a send names the version it saw.
 * The state `sending` is set with one conditional update BEFORE the network is touched, so two clicks make one send,
 * and a restart that finds `sending` knows it cannot tell whether the mail left (`unclear`, never sent again).
 */
import { db } from '../../db.js';
import { cleanBlock, cleanLine, isMailAddress } from './clean.js';
import type { MailRow } from './store.js';
import { REPLY_TEXT_MAX, type MailAccountId, type OriginalHeaders, type SendFailure, type SendOutcome } from './types.js';

export type DraftStatus = 'draft' | 'sending' | 'sent' | 'failed' | 'unclear';
export type DraftRow = {
  id: number; account: MailAccountId; ext_id: string; to_addr: string; from_addr: string; reply_to_differs: number;
  subject: string; text: string; in_reply_to: string | null; refs: string | null; original_from: string; original_excerpt: string;
  version: number; status: DraftStatus; reason: string | null; created_at: number; updated_at: number; sent_at: number | null;
};

/** A sent draft stays on the page this long, folded under the sent ones, so the person sees that it went. */
export const SENT_SHOW_MS = 7 * 24 * 3_600_000;
/** At most this many answers wait at once: the General cannot fill the page. */
export const OPEN_DRAFTS_MAX = 20;
const EXCERPT_MAX = 300;

/** "Re: …" once: an answer to an answer, or a German "AW:", does not pile up prefixes. */
export function replySubject(subject: string): string {
  const base = cleanLine(subject, 200).replace(/^\s*(?:(?:re|aw|antw|sv)(?:\[\d+\])?\s*:\s*)+/i, '').trim();
  return `Re: ${base || '(no subject)'}`.slice(0, 200);
}

export type Recipient = { to: string; fromAddress: string; replyToDiffers: boolean };

/**
 * Reply-To when it holds exactly one valid address, else From. The page says so when the two differ. Null when no
 * usable address is left: then there is nothing to answer to.
 */
export function chooseRecipient(headers: Pick<OriginalHeaders, 'from' | 'replyTo'>): Recipient | null {
  const from = headers.from && isMailAddress(headers.from) ? headers.from : null;
  const replyTo = headers.replyTo.length === 1 && isMailAddress(headers.replyTo[0]!) ? headers.replyTo[0]! : null;
  const to = replyTo ?? from;
  if (!to) return null;
  return { to, fromAddress: from ?? to, replyToDiffers: replyTo !== null && replyTo.toLowerCase() !== (from ?? '').toLowerCase() };
}

export type DraftInput = {
  row: MailRow; headers: OriginalHeaders; recipient: Recipient; text: string; fromMailbox: string;
};

const get = (owner: string, id: number): DraftRow | undefined =>
  db.prepare('SELECT * FROM mail_drafts WHERE owner_user_id = ? AND id = ?').get(owner, id) as DraftRow | undefined;
export const getDraft = get;

export function listDrafts(owner: string, now: number): DraftRow[] {
  return db.prepare(`SELECT * FROM mail_drafts WHERE owner_user_id = ? AND (status != 'sent' OR sent_at > ?) ORDER BY created_at DESC, id DESC`)
    .all(owner, now - SENT_SHOW_MS) as DraftRow[];
}

/** True while the person still has something to do or to know: everything that has not clearly been sent. */
export const isWaiting = (draft: DraftRow): boolean => draft.status !== 'sent';

const openCount = (owner: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM mail_drafts WHERE owner_user_id = ? AND status != 'sent'`).get(owner) as { n: number }).n;

export type CreateResult = { ok: true; draft: DraftRow; replaced: boolean } | { ok: false; code: 'too_many' | 'busy' };

/** A new draft, or the new text for the draft of the same message that has not been sent (the version counts up). */
export function saveDraft(owner: string, input: DraftInput, now: number): CreateResult {
  const { row, headers, recipient } = input;
  const existing = db.prepare(`SELECT * FROM mail_drafts WHERE owner_user_id = ? AND account = ? AND ext_id = ? AND status != 'sent' ORDER BY id DESC LIMIT 1`)
    .get(owner, row.account, row.ext_id) as DraftRow | undefined;
  if (existing && (existing.status === 'sending' || existing.status === 'unclear')) return { ok: false, code: 'busy' };
  if (existing) {
    db.prepare(`UPDATE mail_drafts SET text = ?, to_addr = ?, from_addr = ?, reply_to_differs = ?, subject = ?, in_reply_to = ?, refs = ?,
      version = version + 1, status = 'draft', reason = NULL, updated_at = ? WHERE id = ? AND owner_user_id = ? AND status IN ('draft', 'failed')`)
      .run(input.text, recipient.to, recipient.fromAddress, recipient.replyToDiffers ? 1 : 0, replySubject(headers.subject || row.subject),
        headers.messageId, headers.references, now, existing.id, owner);
    return { ok: true, draft: get(owner, existing.id)!, replaced: true };
  }
  if (openCount(owner) >= OPEN_DRAFTS_MAX) return { ok: false, code: 'too_many' };
  const id = Number(db.prepare(`INSERT INTO mail_drafts (owner_user_id, account, ext_id, to_addr, from_addr, reply_to_differs, subject, text, in_reply_to, refs,
    original_from, original_excerpt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(owner, row.account, row.ext_id, recipient.to, recipient.fromAddress, recipient.replyToDiffers ? 1 : 0, replySubject(headers.subject || row.subject),
      input.text, headers.messageId, headers.references, cleanLine(row.sender, 200), cleanLine(row.snippet, EXCERPT_MAX), now, now).lastInsertRowid);
  return { ok: true, draft: get(owner, id)!, replaced: false };
}

export type EditResult = 'ok' | 'changed' | 'closed' | 'missing';

/** The person's own change of the text: only when the draft is still the version they saw, and not while or after it was sent. */
export function editDraft(owner: string, id: number, version: number, text: string, now: number): EditResult {
  const clean = cleanBlock(text, REPLY_TEXT_MAX);
  const changes = db.prepare(`UPDATE mail_drafts SET text = ?, version = version + 1, status = 'draft', reason = NULL, updated_at = ?
    WHERE owner_user_id = ? AND id = ? AND version = ? AND status IN ('draft', 'failed')`).run(clean, now, owner, id, version).changes;
  if (changes > 0) return 'ok';
  return classify(owner, id, version);
}

function classify(owner: string, id: number, version: number): 'changed' | 'closed' | 'missing' {
  const now = get(owner, id);
  if (!now) return 'missing';
  if (now.status === 'sending' || now.status === 'sent' || now.status === 'unclear') return 'closed';
  return now.version === version ? 'closed' : 'changed';
}

/** Discards a draft, whatever came of it, except while it is being sent. */
export function discardDraft(owner: string, id: number): 'ok' | 'sending' | 'missing' {
  const changes = db.prepare(`DELETE FROM mail_drafts WHERE owner_user_id = ? AND id = ? AND status != 'sending'`).run(owner, id).changes;
  if (changes > 0) return 'ok';
  return get(owner, id) ? 'sending' : 'missing';
}

export type Claim = { ok: true; draft: DraftRow } | { ok: false; why: 'changed' | 'closed' | 'missing' };

/**
 * The one step that makes a send happen once: draft (or failed) in the version the person saw becomes `sending`
 * in a single conditional update. A second click, or a click on an older text, finds nothing to claim.
 */
export function claimForSending(owner: string, id: number, version: number, now: number): Claim {
  const changes = db.prepare(`UPDATE mail_drafts SET status = 'sending', reason = NULL, updated_at = ?
    WHERE owner_user_id = ? AND id = ? AND version = ? AND status IN ('draft', 'failed')`).run(now, owner, id, version).changes;
  if (changes > 0) return { ok: true, draft: get(owner, id)! };
  return { ok: false, why: classify(owner, id, version) };
}

/** Records how the send ended. Only a draft in `sending` moves; a failure keeps the draft for another try. */
export function finishSending(owner: string, id: number, outcome: SendOutcome, now: number): DraftRow | undefined {
  const [status, reason, sentAt] = outcome.kind === 'sent' ? ['sent', null, now] : outcome.kind === 'failed' ? ['failed', outcome.reason as SendFailure, null] : ['unclear', null, null];
  db.prepare(`UPDATE mail_drafts SET status = ?, reason = ?, sent_at = ?, updated_at = ? WHERE owner_user_id = ? AND id = ? AND status = 'sending'`)
    .run(status, reason, sentAt, now, owner, id);
  return get(owner, id);
}

/** The drafts this process is sending right now. */
export const sendingNow = new Set<number>();

/** After a restart: a draft still `sending` was interrupted, so nobody knows whether it left. The ones this process still works on are left alone. */
export function markInterruptedSends(now: number): number {
  const inFlight = sendingNow;
  const rows = db.prepare(`SELECT id FROM mail_drafts WHERE status = 'sending'`).all() as Array<{ id: number }>;
  let n = 0;
  for (const { id } of rows) {
    if (inFlight.has(id)) continue;
    n += db.prepare(`UPDATE mail_drafts SET status = 'unclear', updated_at = ? WHERE id = ? AND status = 'sending'`).run(now, id).changes;
  }
  return n;
}

/** What the page and the General's answer show. */
export type DraftView = {
  id: number; account: MailAccountId; to: string; originalFrom: string; replyToDiffers: boolean; fromAddress: string; subject: string; text: string;
  excerpt: string; version: number; status: DraftStatus; reason: string | null; createdAt: number; sentAt: number | null;
};
export const draftView = (d: DraftRow): DraftView => ({
  id: d.id, account: d.account, to: d.to_addr, originalFrom: d.original_from, replyToDiffers: d.reply_to_differs === 1, fromAddress: d.from_addr,
  subject: d.subject, text: d.text, excerpt: d.original_excerpt, version: d.version, status: d.status, reason: d.reason, createdAt: d.created_at, sentAt: d.sent_at,
});
