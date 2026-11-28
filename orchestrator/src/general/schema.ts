/**
 * P13 S1 — General tables (design §3.1 and §2.2).
 * Purely additive: only `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` on new
 * `general_*` tables. No existing table is touched, so an older daemon opens the database and
 * simply ignores these tables (§3.2). Not a DESTRUCTIVE_MIGRATIONS entry.
 * `migrateGeneralSessions` drops only `general_own_sessions`, a general_* table of an unreleased
 * build, without carrying its markers over: a build that still reads it recreates it empty, and
 * its General then starts fresh sessions.
 * No imports: db.ts hands in its handle (src/general import guard, §0.1).
 */

import { PLAN_STATES } from './types.js';

const planStates = PLAN_STATES.map((s) => `'${s}'`).join(',');
const turnStates = ['reserved', 'linked', 'delivered', 'answered', 'cancelled', 'failed', 'merged', 'uncertain']
  .map((s) => `'${s}'`)
  .join(',');

/** Every table this slice adds; the tests assert each exists and nothing else changed. */
export const GENERAL_TABLES = [
  'general_instances',
  'general_missions',
  'general_turns',
  'general_plans',
  'general_plan_steps',
  'general_plan_evidence',
  'general_plan_transitions',
  'general_progress',
  'general_decisions',
  'general_shadow_decisions',
  'general_shadow_idem',
  'general_task_links',
  'general_step_checks',
  'general_events',
  'general_event_floor',
  'general_session_owners',
  'general_held_sessions',
  'general_migration_state',
] as const;

export const GENERAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS general_instances (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT UNIQUE NOT NULL,
  agent_name TEXT,
  conversation_mission_id TEXT,
  inflight_turn_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS general_missions (
  mission_id TEXT PRIMARY KEY,
  general_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS general_turns (
  id TEXT PRIMARY KEY,
  general_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('person','system')),
  idem_key TEXT,
  fingerprint TEXT,
  surface TEXT,
  mode TEXT,
  input_text TEXT NOT NULL,
  input_attachments TEXT,
  reply_to TEXT,
  input_origin TEXT,
  state TEXT NOT NULL CHECK (state IN (${turnStates})),
  mission_id TEXT,
  user_event_id INTEGER,
  answer_event_id INTEGER,
  outcome TEXT,
  error TEXT,
  launch_started_at INTEGER,
  steer_method TEXT,
  merged_into TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner_user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS idx_general_turns_open ON general_turns(general_id, state, created_at);
CREATE TABLE IF NOT EXISTS general_plans (
  id TEXT PRIMARY KEY,
  general_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (${planStates})),
  version INTEGER NOT NULL,
  scope TEXT NOT NULL,
  scope_digest TEXT NOT NULL,
  evidence_set_id TEXT,
  blocked_reason TEXT,
  prev_state TEXT,
  follows_plan_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_general_plans_general ON general_plans(general_id, state);
CREATE TABLE IF NOT EXISTS general_plan_steps (
  id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  repo TEXT,
  repo_path TEXT,
  target_branch TEXT,
  base_sha TEXT,
  paths TEXT NOT NULL,
  agent_name TEXT,
  acceptance TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  user_override TEXT,
  recommended TEXT,
  accepted_at INTEGER,
  task_id TEXT,
  PRIMARY KEY (plan_id, id)
);
CREATE TABLE IF NOT EXISTS general_plan_evidence (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('memory','inventory','upstream','license')),
  subject TEXT NOT NULL,
  scope_digest TEXT NOT NULL,
  head_sha TEXT,
  payload TEXT,
  digest TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_general_evidence_plan ON general_plan_evidence(plan_id, plan_version);
CREATE TABLE IF NOT EXISTS general_plan_transitions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  actor_id TEXT,
  reason TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_general_transitions_plan ON general_plan_transitions(plan_id, seq);
CREATE TABLE IF NOT EXISTS general_progress (
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('researched','approved','built','verified')),
  event_id TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (plan_id, plan_version, phase)
);
CREATE TABLE IF NOT EXISTS general_decisions (
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  evidence_set_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  decided_by TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  result TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (plan_id, plan_version)
);
CREATE TABLE IF NOT EXISTS general_shadow_decisions (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  evidence_set_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  decided_by TEXT NOT NULL,
  would_create TEXT,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_general_shadow_plan ON general_shadow_decisions(plan_id, plan_version);
CREATE TABLE IF NOT EXISTS general_shadow_idem (
  plan_id TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  shadow_id TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  evidence_set_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  PRIMARY KEY (plan_id, idem_key)
);
CREATE TABLE IF NOT EXISTS general_task_links (
  task_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('step','iteration','review','merge','check')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_general_task_links_step ON general_task_links(plan_id, step_id);
CREATE TABLE IF NOT EXISTS general_step_checks (
  plan_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  check_task_id TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (plan_id, step_id, attempt)
);
CREATE TABLE IF NOT EXISTS general_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  general_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_general_events_owner ON general_events(owner_user_id, id);
CREATE TABLE IF NOT EXISTS general_event_floor (
  owner_user_id TEXT PRIMARY KEY,
  pruned_through INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS general_session_owners (
  mission_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  marked_at INTEGER NOT NULL,
  PRIMARY KEY (mission_id, session_id)
);
CREATE TABLE IF NOT EXISTS general_held_sessions (
  session_id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  marked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS general_migration_state (
  k TEXT PRIMARY KEY,
  done_at INTEGER NOT NULL
);
`;

/** Runs the additive schema; idempotent, safe on every boot. */
export function initGeneralSchema(db: { exec(sql: string): unknown }): void {
  db.exec(GENERAL_SCHEMA_SQL);
}

type MigrationDb = {
  exec(sql: string): unknown;
  prepare(sql: string): { get(...params: unknown[]): unknown; run(...params: unknown[]): unknown };
  transaction<T>(fn: () => T): () => T;
};

/** Key in `general_migration_state` once the held-session backfill of the main database ran. */
export const HELD_BACKFILL_MAIN = 'held_sessions_backfill';
/** Key in `general_migration_state` once the held-session backfill of `archive.events` ran. */
export const HELD_BACKFILL_ARCHIVE = 'held_sessions_backfill_archive';

/** Init events (every backend reports its session in a `system` / `init` event) of General missions. */
function initEventSessions(table: 'events' | 'archive.events'): string {
  return `SELECT json_extract(e.payload, '$.session_id') AS s, e.mission_id AS mid
     FROM general_missions g JOIN ${table} e ON e.mission_id = g.mission_id
    WHERE e.type = 'system'
      AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.subtype') END = 'init'`;
}

function backfillOnce(db: MigrationDb, key: string, sources: string[], now: number): void {
  db.transaction(() => {
    if (db.prepare(`SELECT 1 FROM general_migration_state WHERE k = ?`).get(key) !== undefined) return;
    for (const src of sources) {
      db.prepare(
        `INSERT OR IGNORE INTO general_held_sessions (session_id, mission_id, marked_at)
           SELECT s, mid, ? FROM (${src}) WHERE typeof(s) = 'text' AND s <> ''`,
      ).run(now);
    }
    db.prepare(`INSERT INTO general_migration_state (k, done_at) VALUES (?, ?)`).run(key, now);
  })();
}

/**
 * Brings the session bookkeeping of an older build up to date; run on every boot after
 * `initGeneralSchema` (it reads the core `missions`, `events` and `thread_token_totals`).
 *
 * 1. `general_own_sessions` (unreleased builds only) is dropped without carrying its markers
 *    over: a marker was written before the provider reported a fresh session, so it cannot
 *    prove which session the General began. An affected General starts one fresh session.
 * 2. `general_held_sessions` records every session a General mission held, so one it carried on
 *    stays barred to ordinary missions after it moves on. Before this table only the current
 *    session was stored; the earlier ones are read once from what the provider reported (the
 *    session of init events and the usage threads). Later sessions are recorded as they come.
 *    The archived events are read by `backfillGeneralHeldSessionsFromArchive` when the
 *    archive is attached.
 */
export function migrateGeneralSessions(db: MigrationDb, now: number = Date.now()): void {
  const has = (name: string): boolean =>
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
  if (!has('missions')) return;
  if (has('general_own_sessions')) db.exec(`DROP TABLE general_own_sessions`);
  const sources = [
    `SELECT m.session_id AS s, m.id AS mid FROM missions m JOIN general_missions g ON g.mission_id = m.id`,
    `SELECT session_id AS s, mission_id AS mid FROM general_session_owners`,
  ];
  if (has('events')) sources.push(initEventSessions('events'));
  if (has('thread_token_totals')) {
    sources.push(`SELECT t.thread_id AS s, t.mission_id AS mid
       FROM general_missions g JOIN thread_token_totals t ON t.mission_id = g.mission_id`);
  }
  backfillOnce(db, HELD_BACKFILL_MAIN, sources, now);
}

/** Once per database: the sessions of General init events that were moved to `archive.events`.
 *  Called right after the archive is attached; does nothing if `archive.events` is missing. */
export function backfillGeneralHeldSessionsFromArchive(db: MigrationDb, now: number = Date.now()): void {
  const archived = db.prepare(
    `SELECT 1 FROM archive.sqlite_master WHERE type = 'table' AND name = 'events'`,
  ).get() !== undefined;
  if (!archived) return;
  backfillOnce(db, HELD_BACKFILL_ARCHIVE, [initEventSessions('archive.events')], now);
}
