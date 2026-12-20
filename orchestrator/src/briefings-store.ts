/**
 * Archive of daily briefings. One row per local calendar day; a refresh of
 * the same day updates that row. Rows are never deleted: "remove from list"
 * only sets `removed_from_list_at`. The settings key `briefing.latest` stays
 * the live snapshot for the cockpit widget.
 */
import { randomUUID } from 'node:crypto';
import { db } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS briefings (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  seen_at INTEGER,
  removed_from_list_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_briefings_day ON briefings(day);
CREATE INDEX IF NOT EXISTS idx_briefings_created ON briefings(created_at);
`);

/** Stored briefing JSON; matches `Briefing` in `daily-briefing.ts` without importing it. */
export type StoredBriefing = {
  day: string;
  createdAt: number;
  since: number;
  sections: Array<{
    key: string;
    ok: boolean;
    count: number;
    items: string[];
    structuredItems?: unknown[];
    error?: string;
    /** Another account must not read the section (`sectionsFor`). */
    ownerUserId?: string;
  }>;
};

export type BriefingArchiveRow = {
  id: string;
  day: string;
  createdAt: number;
  data: StoredBriefing;
  seenAt: number | null;
  removedFromListAt: number | null;
};

export type BriefingListItem = {
  id: string;
  day: string;
  createdAt: number;
  summary: string;
  seen: boolean;
  removedFromList: boolean;
};

type Row = {
  id: string;
  day: string;
  created_at: number;
  data_json: string;
  seen_at: number | null;
  removed_from_list_at: number | null;
};

const selectByDay = db.prepare(`SELECT * FROM briefings WHERE day = ?`);
const selectById = db.prepare(`SELECT * FROM briefings WHERE id = ?`);
const selectList = db.prepare(
  `SELECT * FROM briefings
   WHERE (@includeRemoved = 1 OR removed_from_list_at IS NULL)
   ORDER BY day DESC, created_at DESC
   LIMIT @limit`,
);
const insertStmt = db.prepare(
  `INSERT INTO briefings (id, day, created_at, data_json, seen_at, removed_from_list_at)
   VALUES (@id, @day, @created_at, @data_json, NULL, NULL)`,
);
const updateDayStmt = db.prepare(
  `UPDATE briefings SET created_at = @created_at, data_json = @data_json,
    seen_at = NULL, removed_from_list_at = NULL WHERE day = @day`,
);
const markSeenStmt = db.prepare(
  `UPDATE briefings SET seen_at = @seen_at WHERE id = @id AND seen_at IS NULL`,
);
const removeFromListStmt = db.prepare(
  `UPDATE briefings SET removed_from_list_at = @at WHERE id = @id AND removed_from_list_at IS NULL`,
);

function parseData(raw: string): StoredBriefing | null {
  try {
    const parsed = JSON.parse(raw) as StoredBriefing;
    return typeof parsed?.day === 'string' && Array.isArray(parsed.sections) ? parsed : null;
  } catch {
    return null;
  }
}

function fromRow(row: Row): BriefingArchiveRow | null {
  const data = parseData(row.data_json);
  if (!data) return null;
  return {
    id: row.id,
    day: row.day,
    createdAt: row.created_at,
    data,
    seenAt: row.seen_at,
    removedFromListAt: row.removed_from_list_at,
  };
}

/** Short English line for the archive list; the app translates section counts when it has the full row. */
export function briefingArchiveSummary(b: StoredBriefing): string {
  const parts = b.sections
    .filter((s) => s.ok && s.count > 0)
    .slice(0, 4)
    .map((s) => `${s.key}:${s.count}`);
  return parts.length > 0 ? parts.join(' · ') : 'empty';
}

/**
 * Writes or refreshes the day's archive row. A same-day refresh clears seen
 * and removed flags so the morning card can show again after a forced remake.
 */
export function upsertBriefingArchive(briefing: StoredBriefing): BriefingArchiveRow {
  const existing = selectByDay.get(briefing.day) as Row | undefined;
  const dataJson = JSON.stringify(briefing);
  if (existing) {
    updateDayStmt.run({
      day: briefing.day,
      created_at: briefing.createdAt,
      data_json: dataJson,
    });
    const updated = selectByDay.get(briefing.day) as Row;
    return fromRow(updated)!;
  }
  const id = randomUUID();
  insertStmt.run({
    id,
    day: briefing.day,
    created_at: briefing.createdAt,
    data_json: dataJson,
  });
  return {
    id,
    day: briefing.day,
    createdAt: briefing.createdAt,
    data: briefing,
    seenAt: null,
    removedFromListAt: null,
  };
}

/** New content for the day's row; seen and removed stay as the person left them. */
export function updateBriefingArchive(briefing: StoredBriefing): void {
  db.prepare('UPDATE briefings SET data_json = ? WHERE day = ?').run(JSON.stringify(briefing), briefing.day);
}

export function getBriefingArchiveById(id: string): BriefingArchiveRow | null {
  const row = selectById.get(id) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function getBriefingArchiveByDay(day: string): BriefingArchiveRow | null {
  const row = selectByDay.get(day) as Row | undefined;
  return row ? fromRow(row) : null;
}

/** Newest first. `includeRemoved` keeps rows the person took out of the live list. */
export function listBriefingArchive(opts: { includeRemoved?: boolean; limit?: number; readerId?: string } = {}): BriefingListItem[] {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const rows = selectList.all({
    includeRemoved: opts.includeRemoved ? 1 : 0,
    limit,
  }) as Row[];
  const out: BriefingListItem[] = [];
  for (const row of rows) {
    const data = parseData(row.data_json);
    if (!data) continue;
    out.push({
      id: row.id,
      day: row.day,
      createdAt: row.created_at,
      // Another account's own section is not even counted for this reader.
      summary: briefingArchiveSummary({ ...data, sections: data.sections.filter((s) => s.ownerUserId === undefined || s.ownerUserId === opts.readerId) }),
      seen: row.seen_at != null,
      removedFromList: row.removed_from_list_at != null,
    });
  }
  return out;
}

/** Marks seen once; a second call leaves the timestamp alone. */
export function markBriefingSeen(id: string, at: number = Date.now()): BriefingArchiveRow | null {
  const row = selectById.get(id) as Row | undefined;
  if (!row) return null;
  if (row.seen_at == null) markSeenStmt.run({ id, seen_at: at });
  return fromRow(selectById.get(id) as Row);
}

/** Soft-remove from the live list; the archive row stays forever. */
export function removeBriefingFromList(id: string, at: number = Date.now()): BriefingArchiveRow | null {
  const row = selectById.get(id) as Row | undefined;
  if (!row) return null;
  if (row.removed_from_list_at == null) removeFromListStmt.run({ id, at });
  return fromRow(selectById.get(id) as Row);
}

/** Today's archive row when it exists and has not been marked seen yet. */
export function unseenBriefingForDay(day: string): BriefingArchiveRow | null {
  const row = getBriefingArchiveByDay(day);
  if (!row || row.seenAt != null) return null;
  return row;
}
