/**
 * What became of a leftover question, so that it is asked exactly once. A leftover is the same while
 * its path, kind, size and time are the same; anything else is a new question.
 *
 *  `asked`: the person was asked and has not answered.
 *  `kept`:  the person answered "leave it"; holds for good.
 *  `stays`: it could not be put aside safely; it lies where it is and is not asked about again.
 */
import { db } from './db.js';
import type { OwnScratchEntry } from './own-scratch-list.js';

db.exec(`
CREATE TABLE IF NOT EXISTS leftover_answers (
  path TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('asked', 'kept', 'stays')),
  asked_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT ''
)`);

export type LeftoverState = 'asked' | 'kept' | 'stays';
type Key = Pick<OwnScratchEntry, 'path' | 'kind' | 'bytes' | 'files' | 'dirs' | 'mtimeMs' | 'sizeMeasured'>;

/** `kind|mtime|size`; the size part is `?` while it could not be measured, and then matches any. */
function fingerprint(e: Key): string {
  const size = e.sizeMeasured ? `${e.bytes}/${e.files}/${e.dirs}` : '?';
  return `${e.kind}|${Math.trunc(e.mtimeMs)}|${size}`;
}

function same(stored: string, now: string): boolean {
  const [a, b] = [stored.split('|'), now.split('|')];
  return a[0] === b[0] && a[1] === b[1] && (a[2] === b[2] || a[2] === '?' || b[2] === '?');
}

const select = db.prepare(`SELECT fingerprint, state, asked_at FROM leftover_answers WHERE path = ?`);
const upsert = db.prepare(`
INSERT INTO leftover_answers (path, fingerprint, state, asked_at, updated_at, note)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(path) DO UPDATE SET fingerprint = excluded.fingerprint, state = excluded.state,
  asked_at = excluded.asked_at, updated_at = excluded.updated_at, note = excluded.note`);

export function leftoverAnswer(e: Key): { state: LeftoverState; askedAt: number } | null {
  const row = select.get(e.path) as { fingerprint: string; state: LeftoverState; asked_at: number } | undefined;
  return row && same(row.fingerprint, fingerprint(e)) ? { state: row.state, askedAt: row.asked_at } : null;
}

export function setLeftoverAnswer(e: Key, state: LeftoverState, at: number, note = '', askedAt = at): void {
  upsert.run(e.path, fingerprint(e), state, askedAt, at, note);
}

/** The person's "leave it" for every entry given. */
export function answerLeftoversKept(entries: readonly Key[], at: number = Date.now()): void {
  db.transaction(() => {
    for (const e of entries) setLeftoverAnswer(e, 'kept', at, '', leftoverAnswer(e)?.askedAt ?? at);
  })();
}
