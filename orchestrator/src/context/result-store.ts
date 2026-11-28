/**
 * P14 S1: the context result store (`context_results`) behind `tool_result_get`.
 *
 * One immutable snapshot per (mission, call id) of exactly the string the model
 * received as `function_call_output`, with its own sha256 and utf-8 byte count.
 * Later slices (S2) may replace an old output in the conversation by its ref;
 * S1 replaces nothing — it only stores and pages.
 *
 *   - Immutable: a second snapshot of the same call keeps the first (same text →
 *     same ref, other text → `conflict`); the table refuses UPDATE by trigger.
 *   - Never stored: a `private_read` result (P14 B1), an error output and a
 *     `tool_result_get` page; all stay inline. A snapshot over
 *     RESULT_SNAPSHOT_MAX_BYTES is refused, never cut: a cut string would not be
 *     the one the model saw.
 *   - Expired rows are deleted on store open and at most once per
 *     RESULT_PRUNE_INTERVAL_MS on snapshot (and by `pruneExpired`).
 *   - Read back only by the same mission AND the same owner (null matches null
 *     only), before `expires_at`. A foreign or unknown ref reads `not_found`, the
 *     same answer either way (no existence oracle). Pages are capped.
 *   - FK to `missions` ON DELETE CASCADE: a deleted mission takes its snapshots.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Database } from 'better-sqlite3';

/** Largest snapshot kept (utf-8 bytes). A larger output simply stays inline. */
export const RESULT_SNAPSHOT_MAX_BYTES = 1024 * 1024;
/** Largest page `tool_result_get` returns (UTF-16 code units, the string's own index). */
export const RESULT_PAGE_MAX = 16_000;
/** How long a snapshot can be read back. */
export const RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The class a private vault read will carry (P14 B1/S4): never stored. */
export const PRIVATE_READ_CLASS = 'private_read';
/** The retrieval tool itself: its pages are never snapshotted. */
export const RESULT_GET_TOOL = 'tool_result_get';
/** Expired rows are deleted on store open and at most this often on snapshot. */
export const RESULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export type ResultSnapshotInput = {
  readonly missionId: string;
  readonly ownerUserId: string | null;
  readonly callId: string;
  readonly tool: string;
  /** The call's effective class (journal `class`); `private_read` is refused. */
  readonly toolClass: string;
  readonly isError: boolean;
  /** Exactly the string the model received. */
  readonly output: string;
  readonly now?: number;
};

export type SnapshotOutcome =
  | { readonly ok: true; readonly ref: string; readonly created: boolean }
  | { readonly ok: false; readonly reason: 'private_read' | 'error_output' | 'retrieval_page' | 'too_large' | 'invalid' | 'conflict' };

export type ResultPageQuery = {
  readonly missionId: string;
  readonly ownerUserId: string | null;
  readonly ref: string;
  readonly offset?: number;
  readonly length?: number;
  readonly now?: number;
};

export type ResultPageError = { readonly code: 'not_found' | 'expired' | 'invalid_range'; readonly message: string };

export type ResultPage =
  | {
    readonly ok: true;
    readonly ref: string;
    readonly offset: number;
    readonly length: number;
    /** Length of the whole snapshot (UTF-16 code units). */
    readonly total: number;
    readonly text: string;
    /** Where the next page starts; null at the end. */
    readonly next_offset: number | null;
    readonly bytes: number;
    readonly sha256: string;
  }
  | { readonly ok: false; readonly error: ResultPageError };

export type ContextResultRow = {
  ref: string;
  mission_id: string;
  owner_user_id: string | null;
  call_id: string;
  tool: string;
  text: string;
  bytes: number;
  sha256: string;
  created_at: number;
  expires_at: number;
};

export type ContextResultStore = {
  snapshot(input: ResultSnapshotInput): SnapshotOutcome;
  page(query: ResultPageQuery): ResultPage;
  /** Deletes the snapshots expired at `now`; returns how many. */
  pruneExpired(now?: number): number;
  list(missionId: string): ContextResultRow[];
};

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS context_results (
  ref TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  owner_user_id TEXT,
  call_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  text TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (mission_id, call_id),
  FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS idx_context_results_expires ON context_results(expires_at);
CREATE TRIGGER IF NOT EXISTS context_results_immutable BEFORE UPDATE ON context_results
BEGIN SELECT RAISE(ABORT, 'context_results rows are immutable'); END;
`;

const REF = /^cr_[0-9a-f]{32}$/;
const NOT_FOUND: ResultPage = Object.freeze({
  ok: false as const, error: Object.freeze({ code: 'not_found' as const, message: 'no stored result under this ref' }),
});
const invalidRange = (message: string): ResultPage => ({ ok: false, error: { code: 'invalid_range', message } });

const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max;
const ownerOk = (v: unknown): v is string | null => v === null || text(v, 200);
const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
const timeOf = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : Date.now());

const prune = (database: Database, now: number): number =>
  database.prepare(`DELETE FROM context_results WHERE expires_at <= ?`).run(now).changes;

export function createContextResultStore(
  database: Database,
  opts: { ttlMs?: number; pruneIntervalMs?: number } = {},
): ContextResultStore {
  const ttlMs = opts.ttlMs ?? RESULT_TTL_MS;
  const pruneIntervalMs = opts.pruneIntervalMs ?? RESULT_PRUNE_INTERVAL_MS;
  let ready = false;
  /** Time of the last prune a snapshot ran; null until the first snapshot. */
  let lastPrune: number | null = null;
  const ensure = (): void => {
    if (ready) return;
    database.exec(TABLE_SQL);
    // Lazy delete on open: rows expired while the daemon was down go now.
    try { prune(database, Date.now()); } catch { /* a busy db prunes next time */ }
    ready = true;
  };
  /** At most once per interval, on snapshot: expired rows are deleted, not only unreadable. */
  const maybePrune = (now: number): void => {
    if (lastPrune === null) { lastPrune = now; return; }
    if (now - lastPrune < pruneIntervalMs) return;
    lastPrune = now;
    try { prune(database, now); } catch { /* next interval */ }
  };

  const byCall = (missionId: string, callId: string) => database.prepare(
    `SELECT ref, sha256 FROM context_results WHERE mission_id = ? AND call_id = ?`,
  ).get(missionId, callId) as { ref: string; sha256: string } | undefined;

  return {
    snapshot(input) {
      if (!input || typeof input !== 'object') return { ok: false, reason: 'invalid' };
      if (input.toolClass === PRIVATE_READ_CLASS) return { ok: false, reason: 'private_read' };
      if (input.isError !== false) return { ok: false, reason: 'error_output' };
      // A page of a stored result is never stored again (no recursion, no copies).
      if (input.tool === RESULT_GET_TOOL) return { ok: false, reason: 'retrieval_page' };
      const { missionId, ownerUserId, callId, tool, output } = input;
      if (!text(missionId, 200) || !text(callId, 200) || !text(tool, 64) || !ownerOk(ownerUserId)
        || typeof output !== 'string') return { ok: false, reason: 'invalid' };
      const bytes = Buffer.byteLength(output, 'utf8');
      if (bytes > RESULT_SNAPSHOT_MAX_BYTES) return { ok: false, reason: 'too_large' };
      const sha256 = createHash('sha256').update(output, 'utf8').digest('hex');
      const now = timeOf(input.now);
      ensure();
      maybePrune(now);
      const ref = `cr_${randomBytes(16).toString('hex')}`;
      // Insert-or-keep: the first snapshot of a call wins, never replaced.
      const inserted = database.prepare(`
INSERT INTO context_results (ref, mission_id, owner_user_id, call_id, tool, text, bytes, sha256, created_at, expires_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (mission_id, call_id) DO NOTHING`).run(
        ref, missionId, ownerUserId, callId, tool, output, bytes, sha256, now, now + ttlMs,
      ).changes === 1;
      if (inserted) return { ok: true, ref, created: true };
      const existing = byCall(missionId, callId);
      if (!existing) return { ok: false, reason: 'invalid' };
      return existing.sha256 === sha256 ? { ok: true, ref: existing.ref, created: false } : { ok: false, reason: 'conflict' };
    },

    page(query) {
      if (!query || typeof query.ref !== 'string' || !REF.test(query.ref)) return NOT_FOUND;
      if (!text(query.missionId, 200) || !ownerOk(query.ownerUserId)) return NOT_FOUND;
      ensure();
      const row = database.prepare(
        `SELECT ref, owner_user_id, text, bytes, sha256, expires_at FROM context_results WHERE ref = ? AND mission_id = ?`,
      ).get(query.ref, query.missionId) as Pick<ContextResultRow, 'ref' | 'owner_user_id' | 'text' | 'bytes' | 'sha256' | 'expires_at'> | undefined;
      // Null owner matches a null owner only; any other difference is the same not_found.
      if (!row || row.owner_user_id !== query.ownerUserId) return NOT_FOUND;
      if (timeOf(query.now) >= row.expires_at) {
        return { ok: false, error: { code: 'expired', message: 'the stored result has expired' } };
      }
      const total = row.text.length;
      let offset = query.offset ?? 0;
      const asked = query.length ?? RESULT_PAGE_MAX;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > total) return invalidRange(`offset must be an integer from 0 to ${total}`);
      if (!Number.isSafeInteger(asked) || asked < 1) return invalidRange('length must be a positive integer');
      // Never split a surrogate pair: a start on its second half moves back to the first,
      const splits = (at: number): boolean => at > 0 && at < total
        && isHigh(row.text.charCodeAt(at - 1)) && isLow(row.text.charCodeAt(at));
      if (splits(offset)) offset -= 1;
      let end = Math.min(total, offset + Math.min(asked, RESULT_PAGE_MAX));
      // and an end inside one shrinks the page, or (a one-unit page) takes the whole pair.
      if (splits(end)) end = end - offset > 1 ? end - 1 : end + 1;
      return {
        ok: true,
        ref: row.ref,
        offset,
        length: end - offset,
        total,
        text: row.text.slice(offset, end),
        next_offset: end < total ? end : null,
        bytes: row.bytes,
        sha256: row.sha256,
      };
    },

    pruneExpired(now) {
      ensure();
      return prune(database, timeOf(now));
    },

    list(missionId) {
      ensure();
      return database.prepare(`SELECT * FROM context_results WHERE mission_id = ? ORDER BY created_at, rowid`).all(missionId) as ContextResultRow[];
    },
  };
}

export type ResultSnapshotQueue = {
  /** O(1): false when the queue is full (the snapshot is dropped, the output stays inline). Never throws. */
  push(input: ResultSnapshotInput): boolean;
};

/**
 * Off the turn's path: `push` only queues; the writes run on later ticks, ONE
 * snapshot per tick (so one tick hashes and writes at most RESULT_SNAPSHOT_MAX_BYTES),
 * never wait for another writer (busy timeout 0 for the write), and a failure is a
 * content-free warning. Bounded by count and by queued utf-8 bytes.
 */
export function createResultSnapshotQueue(
  store: Pick<ContextResultStore, 'snapshot'>,
  opts: { database?: Database; maxQueued?: number; maxQueuedBytes?: number; warn?: (message: string) => void } = {},
): ResultSnapshotQueue {
  const maxQueued = opts.maxQueued ?? 64;
  const maxQueuedBytes = opts.maxQueuedBytes ?? 8 * RESULT_SNAPSHOT_MAX_BYTES;
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const queue: Array<{ input: ResultSnapshotInput; bytes: number }> = [];
  let queuedBytes = 0;
  let scheduled = false;

  const writeOne = (input: ResultSnapshotInput): void => {
    const db = opts.database;
    if (!db) { store.snapshot(input); return; }
    const timeout = db.pragma('busy_timeout', { simple: true }) as number;
    db.pragma('busy_timeout = 0');
    try { store.snapshot(input); } finally { db.pragma(`busy_timeout = ${Number(timeout) || 0}`); }
  };

  const step = (): void => {
    const item = queue.shift();
    if (item) {
      queuedBytes -= item.bytes;
      try { writeOne(item.input); } catch { warn('[context] a result snapshot was not stored'); }
    }
    if (queue.length > 0) setImmediate(step);
    else scheduled = false;
  };

  return {
    push(input) {
      try {
        const size = typeof input?.output === 'string' ? Buffer.byteLength(input.output, 'utf8') : 0;
        if (queue.length >= maxQueued || queuedBytes + size > maxQueuedBytes) return false;
        queue.push({ input, bytes: size });
        queuedBytes += size;
        if (!scheduled) { scheduled = true; setImmediate(step); }
        return true;
      } catch {
        return false;
      }
    },
  };
}
