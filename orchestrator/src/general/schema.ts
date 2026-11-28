/**
 * P13 S1 — General tables (design §3.1 and §2.2).
 * Purely additive: only `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` on new
 * `general_*` tables. No existing table is touched, so an older daemon opens the database and
 * simply ignores these tables (§3.2). Not a DESTRUCTIVE_MIGRATIONS entry.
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
`;

/** Runs the additive schema; idempotent, safe on every boot. */
export function initGeneralSchema(db: { exec(sql: string): unknown }): void {
  db.exec(GENERAL_SCHEMA_SQL);
}
