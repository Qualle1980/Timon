/**
 * Persists the evening leftover list so Needs you can show it after a restart.
 * The evening run never deletes; the person dismisses the line or the entries go
 * away (gone on disk), then the line disappears.
 */
import { db } from './db.js';
import type { OwnScratchEntry, OwnScratchListResult } from './own-scratch-list.js';

db.exec(`
CREATE TABLE IF NOT EXISTS own_scratch_leftovers_notice (
  id TEXT PRIMARY KEY,
  listed_at TEXT NOT NULL,
  work_dir TEXT,
  dismissed INTEGER NOT NULL DEFAULT 0,
  entries_json TEXT NOT NULL,
  forgotten_count INTEGER NOT NULL DEFAULT 0,
  forgotten_bytes INTEGER NOT NULL DEFAULT 0
);
`);

const NOTICE_ID = 'current';

type Row = {
  id: string;
  listed_at: string;
  work_dir: string | null;
  dismissed: number;
  entries_json: string;
  forgotten_count: number;
  forgotten_bytes: number;
};

const upsert = db.prepare(`
INSERT INTO own_scratch_leftovers_notice
  (id, listed_at, work_dir, dismissed, entries_json, forgotten_count, forgotten_bytes)
VALUES
  (@id, @listed_at, @work_dir, @dismissed, @entries_json, @forgotten_count, @forgotten_bytes)
ON CONFLICT(id) DO UPDATE SET
  listed_at = excluded.listed_at,
  work_dir = excluded.work_dir,
  dismissed = excluded.dismissed,
  entries_json = excluded.entries_json,
  forgotten_count = excluded.forgotten_count,
  forgotten_bytes = excluded.forgotten_bytes
`);

const selectOne = db.prepare(`SELECT * FROM own_scratch_leftovers_notice WHERE id = ?`);
const dismissStmt = db.prepare(`UPDATE own_scratch_leftovers_notice SET dismissed = 1 WHERE id = ?`);
const clearStmt = db.prepare(`DELETE FROM own_scratch_leftovers_notice WHERE id = ?`);

export type LeftoversNotice = {
  listedAt: string;
  workDir: string | null;
  dismissed: boolean;
  /** Snapshot at list time (forgotten entries the evening stored). */
  entries: OwnScratchEntry[];
  forgottenCount: number;
  forgottenBytes: number;
};

function parseEntries(raw: string): OwnScratchEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: OwnScratchEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (typeof row.path !== 'string' || typeof row.name !== 'string') continue;
      if (row.kind !== 'file' && row.kind !== 'directory') continue;
      if (row.age !== 'recent' && row.age !== 'forgotten') continue;
      if (typeof row.under !== 'string') continue;
      const sizeMeasured = row.sizeMeasured !== false;
      out.push({
        path: row.path,
        name: row.name,
        kind: row.kind,
        files: typeof row.files === 'number' ? row.files : 0,
        dirs: typeof row.dirs === 'number' ? row.dirs : 0,
        bytes: typeof row.bytes === 'number' ? row.bytes : 0,
        sizeMeasured,
        empty: row.empty === true,
        mtimeMs: typeof row.mtimeMs === 'number' ? row.mtimeMs : 0,
        age: row.age,
        under: row.under,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function fromRow(row: Row): LeftoversNotice {
  return {
    listedAt: row.listed_at,
    workDir: row.work_dir,
    dismissed: row.dismissed === 1,
    entries: parseEntries(row.entries_json),
    forgottenCount: row.forgotten_count,
    forgottenBytes: row.forgotten_bytes,
  };
}

/**
 * Writes the evening's forgotten snapshot. A dismissed notice stays dismissed while the list holds
 * nothing new (Wrong: the same leftovers come back every morning); a new or changed entry shows it again.
 */
export function saveLeftoversNotice(list: OwnScratchListResult): void {
  if (list.forgottenCount === 0) {
    clearStmt.run(NOTICE_ID);
    return;
  }
  const before = readLeftoversNotice();
  const key = (e: OwnScratchEntry): string => `${e.mtimeMs}|${e.path}`;
  const known = new Set(before?.dismissed ? before.entries.map(key) : []);
  upsert.run({
    dismissed: before?.dismissed && list.forgotten.every((e) => known.has(key(e))) ? 1 : 0,
    id: NOTICE_ID,
    listed_at: new Date(list.listedAt).toISOString(),
    work_dir: list.workDir,
    entries_json: JSON.stringify(list.forgotten.slice(0, 100)),
    forgotten_count: list.forgottenCount,
    forgotten_bytes: list.forgottenBytes,
  });
}

export function readLeftoversNotice(): LeftoversNotice | null {
  const row = selectOne.get(NOTICE_ID) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function dismissLeftoversNotice(): boolean {
  const row = selectOne.get(NOTICE_ID) as Row | undefined;
  if (!row) return false;
  dismissStmt.run(NOTICE_ID);
  return true;
}

export function clearLeftoversNotice(): void {
  clearStmt.run(NOTICE_ID);
}
