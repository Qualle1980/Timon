/**
 * The night shift's table. No imports: db.ts hands in its handle, so that its session lookup can
 * leave the night conversations out.
 */
export function initNightShiftSchema(db: { exec: (sql: string) => unknown }): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS night_shift_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mode TEXT NOT NULL,
  state TEXT NOT NULL,
  started INTEGER NOT NULL DEFAULT 0,
  advanced INTEGER NOT NULL DEFAULT 0,
  folder TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  files_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  next_step TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  decision TEXT,
  decided_at INTEGER,
  continued_from TEXT,
  changed_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_night_shift_runs_mission ON night_shift_runs(mission_id);
`);
}
