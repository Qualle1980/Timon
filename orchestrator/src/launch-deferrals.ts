/**
 * P16a `launch_deferrals`: what the launch boundary held back, with the reason
 * and the next step, so the app and `timon doctor` say it in one sentence
 * (F2) instead of letting work wait silently. Nothing here expires: a row
 * goes away when the same subject launches, or when its mission is deleted.
 *
 * The table is created on first use (idempotent `CREATE TABLE IF NOT EXISTS`),
 * so this module needs no hook in the schema boot of `db.ts`.
 */
import { db } from './db.js';
import type { LaunchRefusal } from './launch-boundary.js';

export type DeferralSubject = 'mission' | 'turn' | 'one-shot' | 'script' | 'repo-script' | 'task';

export type LaunchDeferral = {
  subject_kind: DeferralSubject;
  subject_id: string;
  code: LaunchRefusal;
  reason: string;
  next_step: string;
  since: number;
  updated_at: number;
  attempts: number;
};

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS launch_deferrals (
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  code TEXT NOT NULL,
  reason TEXT NOT NULL,
  next_step TEXT NOT NULL,
  since INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (subject_kind, subject_id)
) WITHOUT ROWID;
`;

const STATE_SQL = `
CREATE TABLE IF NOT EXISTS launch_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
`;

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(TABLE_SQL);
  db.exec(STATE_SQL);
  ready = true;
}

let accountsSeen = false;
/**
 * Row 1 of the precedence table is the fall back to zero accounts (§4.3: a
 * database made new, the last account deleted): an install that had accounts
 * and has none now runs nothing unattended. A first run before any account
 * has no unattended work yet; the onboarding chat is the person's own.
 * `users` is the current count; the first non-zero count is remembered.
 */
export function accountsFellBackToNone(users: number): boolean {
  try {
    ensure();
    if (users > 0) {
      if (!accountsSeen) {
        db.prepare(`INSERT OR IGNORE INTO launch_state (key, value) VALUES ('accounts_seen', ?)`).run(String(Date.now()));
        accountsSeen = true;
      }
      return false;
    }
    if (accountsSeen) return true;
    accountsSeen = !!db.prepare(`SELECT 1 FROM launch_state WHERE key = 'accounts_seen'`).get();
    return accountsSeen;
  } catch {
    return false;
  }
}

/** Records (or counts again) a held-back launch. Never throws: a deferral that cannot be written must not hide the refusal itself. */
export function recordLaunchDeferral(input: {
  subjectKind: DeferralSubject;
  subjectId: string;
  code: LaunchRefusal;
  reason: string;
  nextStep: string;
  now?: number;
}): void {
  try {
    ensure();
    const now = input.now ?? Date.now();
    db.prepare(`
      INSERT INTO launch_deferrals (subject_kind, subject_id, code, reason, next_step, since, updated_at, attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT (subject_kind, subject_id) DO UPDATE SET
        code = excluded.code, reason = excluded.reason, next_step = excluded.next_step,
        updated_at = excluded.updated_at, attempts = launch_deferrals.attempts + 1
    `).run(input.subjectKind, input.subjectId, input.code, input.reason, input.nextStep, now, now);
  } catch (err) {
    console.warn(`[launch] deferral of ${input.subjectKind} ${input.subjectId.slice(0, 8)} not recorded: ${(err as Error).message}`);
  }
}

/** The subject launched after all: its deferral is over. */
export function clearLaunchDeferral(subjectKind: DeferralSubject, subjectId: string): void {
  try {
    ensure();
    db.prepare('DELETE FROM launch_deferrals WHERE subject_kind = ? AND subject_id = ?').run(subjectKind, subjectId);
  } catch { /* best effort, like the record */ }
}

/** Every deferral of one kind is over except `keep` (the dispatcher: what is still queued and held back). */
export function clearLaunchDeferralsExcept(subjectKind: DeferralSubject, keep: readonly string[]): void {
  try {
    ensure();
    const rows = db.prepare('SELECT subject_id FROM launch_deferrals WHERE subject_kind = ?').all(subjectKind) as { subject_id: string }[];
    const kept = new Set(keep);
    const drop = db.prepare('DELETE FROM launch_deferrals WHERE subject_kind = ? AND subject_id = ?');
    for (const row of rows) if (!kept.has(row.subject_id)) drop.run(subjectKind, row.subject_id);
  } catch { /* best effort, like the record */ }
}

export function listLaunchDeferrals(limit = 50): LaunchDeferral[] {
  ensure();
  return db.prepare('SELECT * FROM launch_deferrals ORDER BY updated_at DESC LIMIT ?').all(limit) as LaunchDeferral[];
}

export function launchDeferralOf(subjectKind: DeferralSubject, subjectId: string): LaunchDeferral | null {
  ensure();
  return (db.prepare('SELECT * FROM launch_deferrals WHERE subject_kind = ? AND subject_id = ?')
    .get(subjectKind, subjectId) as LaunchDeferral | undefined) ?? null;
}

const SUBJECT_WORDS: Record<DeferralSubject, string> = {
  mission: 'A mission',
  turn: 'A message',
  'one-shot': 'A background job',
  script: 'A script',
  'repo-script': 'A repository check',
  task: 'A queued task',
};

/** The one sentence the app and `timon doctor` show (F2): what waits, why, and what to do. */
export function deferralSentence(d: Pick<LaunchDeferral, 'subject_kind' | 'subject_id' | 'reason' | 'next_step'>): string {
  const reason = d.reason.trim().replace(/\.$/, '');
  return `${SUBJECT_WORDS[d.subject_kind]} (${d.subject_id.slice(0, 8)}) waits because ${lowerFirst(reason)}. Next step: ${d.next_step.trim()}`;
}

function lowerFirst(s: string): string {
  // Keep acronyms and names (API, Windows) as they are.
  if (/^[A-Z]{2}/.test(s) || /^(Windows|Timon|Linux|macOS)\b/.test(s)) return s;
  return s.charAt(0).toLowerCase() + s.slice(1);
}
