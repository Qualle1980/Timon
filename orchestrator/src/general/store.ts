/**
 * P13 S1 — General store (design §3.2, §2.1 second lock line, §2.2 turn inbox).
 *
 * Every plan transition is ONE synchronous transaction: check state + version, write the new
 * state, append general_plan_transitions, record progress if any. The store never publishes on
 * the bus: it returns what happened and the caller emits after commit.
 *
 * The database handle is injected (structural type) so this folder keeps its import guard (§0.1);
 * db.ts owns the real connection and builds one store over it.
 */

import { randomUUID } from 'node:crypto';
import { planBrief } from './brief.js';
import { decidePlan } from './decision.js';
import { canTransition, isEditable, revise } from './plan-state.js';
import type {
  DecisionOutcome,
  DecisionRequest,
  Evidence,
  GeneralMode,
  Plan,
  PlanEdit,
  PlanScope,
  PlanState,
  PlanStep,
  ProgressPhase,
  Surface,
  TurnKind,
  TurnMode,
  TurnState,
} from './types.js';

// --- injected database shape (better-sqlite3 satisfies it) ---

export interface SqlRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}
export interface SqlStatement {
  run(...params: unknown[]): SqlRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
export interface GeneralDb {
  prepare(sql: string): SqlStatement;
  /** better-sqlite3 shape: `.immediate()` starts the transaction with BEGIN IMMEDIATE. */
  transaction<T>(fn: () => T): { (): T; immediate(): T };
  readonly inTransaction: boolean;
}

/** SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT (and the other BUSY variants): a competing writer holds the lock. */
function isBusy(e: unknown): boolean {
  const code = e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : '';
  return code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_');
}

// --- errors (second lock line, §2.1) ---

/** A General mission tried to create work directly (§2.1): only a narrow generalLink may. */
export class GeneralNoDirectWorkError extends Error {
  readonly code = 'general_no_direct_work';
  constructor(detail: string) {
    super(`general_no_direct_work: ${detail} — submit a plan via general_plan_submit`);
    this.name = 'GeneralNoDirectWorkError';
  }
}

/** A generalLink that does not derive from a stored plan step / root link (§2.1). */
export class GeneralLinkError extends Error {
  readonly code = 'general_link_invalid';
  constructor(detail: string) {
    super(`general_link_invalid: ${detail}`);
    this.name = 'GeneralLinkError';
  }
}

// --- public shapes ---

export type TaskLinkRole = 'step' | 'iteration' | 'review' | 'merge' | 'check';
/** Roles a verification chain derives from its root's link (§2.1, v5). */
export const CHAIN_ROLES: readonly TaskLinkRole[] = ['iteration', 'review', 'merge'];

export interface GeneralLink {
  readonly planId: string;
  readonly stepId: string;
  readonly role: TaskLinkRole;
}

export interface Actor {
  readonly kind: 'person' | 'general' | 'system';
  readonly id: string | null;
}

export interface GeneralInstance {
  readonly id: string;
  readonly ownerUserId: string;
  readonly agentName: string | null;
  readonly conversationMissionId: string | null;
  readonly inflightTurnId: string | null;
  readonly createdAt: number;
}

/** A file stored with a turn before its receipt (§2.2): the agent reads it from this path. */
export interface GeneralAttachment {
  readonly name: string;
  readonly path: string;
  readonly size: number;
  readonly mime: string;
}

export interface TurnReceiptRow {
  readonly id: string;
  readonly generalId: string;
  readonly ownerUserId: string;
  readonly kind: TurnKind;
  readonly idemKey: string | null;
  readonly fingerprint: string | null;
  readonly surface: Surface | null;
  readonly mode: TurnMode | null;
  readonly inputText: string;
  readonly inputAttachments: readonly GeneralAttachment[];
  readonly replyTo: string | null;
  readonly inputOrigin: string | null;
  readonly state: TurnState;
  readonly missionId: string | null;
  readonly userEventId: number | null;
  readonly answerEventId: number | null;
  readonly outcome: string | null;
  readonly error: string | null;
  readonly launchStartedAt: number | null;
  readonly steerMethod: string | null;
  readonly mergedInto: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TurnInput {
  readonly id: string;
  readonly generalId: string;
  readonly ownerUserId: string;
  readonly kind: TurnKind;
  readonly idemKey: string | null;
  readonly fingerprint: string | null;
  readonly surface: Surface | null;
  readonly mode: TurnMode | null;
  readonly inputText: string;
  /** The stored files only (never their bytes); they are written before reserving (§2.2). */
  readonly inputAttachments?: readonly GeneralAttachment[];
  readonly replyTo?: string | null;
  /** JSON of the sender a system receipt came with (worker request ids), kept for its delivery. */
  readonly inputOrigin?: string | null;
  readonly now: number;
}

export type TurnPatch = Partial<{
  state: TurnState;
  missionId: string | null;
  userEventId: number | null;
  answerEventId: number | null;
  outcome: string | null;
  error: string | null;
  launchStartedAt: number | null;
  steerMethod: string | null;
  mergedInto: string | null;
}>;

/** What a client sees of a receipt (never the fingerprint, the key or the stored input). */
export function turnView(t: TurnReceiptRow): Record<string, unknown> {
  return {
    id: t.id, kind: t.kind, state: t.state, surface: t.surface, missionId: t.missionId,
    userEventId: t.userEventId, answerEventId: t.answerEventId, outcome: t.outcome, error: t.error,
    mode: t.mode ?? 'message', steerMethod: t.steerMethod, mergedInto: t.mergedInto, createdAt: t.createdAt, updatedAt: t.updatedAt,
  };
}

/** One persisted entry of a person's General stream (2.3); `id` is the cursor. */
export interface GeneralEventRow {
  readonly id: number;
  readonly generalId: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly createdAt: number;
}

/** Events kept per person; older ones are pruned and a reader behind them gets a reset. */
export const GENERAL_EVENTS_KEEP = 1000;

export interface TransitionInput {
  readonly planId: string;
  readonly expectedVersion: number;
  readonly expectedState: PlanState;
  readonly to: PlanState;
  readonly actor: Actor;
  readonly reason?: string | null;
  readonly now: number;
  /** Phase row written in the same transaction (idempotent by PRIMARY KEY). */
  readonly progress?: { readonly phase: ProgressPhase; readonly eventId?: string | null };
  /** Set with a gate pass (→ researched). */
  readonly evidenceSetId?: string | null;
  /** A gate re-run that yields another evidence set bumps version (§3 Revision). */
  readonly bumpVersion?: boolean;
}

export type TransitionResult =
  | {
      kind: 'ok';
      plan: Plan;
      from: PlanState;
      seq: number;
      progressRecorded: ProgressPhase | null;
    }
  | { kind: 'conflict'; currentVersion: number; currentState: PlanState }
  | { kind: 'invalid'; from: PlanState; to: PlanState }
  | { kind: 'not_found' };

export type ReviseResult =
  | { kind: 'ok'; plan: Plan; seq: number }
  | { kind: 'conflict'; currentVersion: number; currentState: PlanState }
  | { kind: 'not_editable'; state: PlanState }
  | { kind: 'not_found' };

export interface DecideInput<R> {
  readonly planId: string;
  readonly request: DecisionRequest;
  readonly decidedBy: string;
  readonly mode: GeneralMode;
  readonly executable: boolean;
  readonly now: number;
  /** Shadow only: what approval would have created (§7 shadow). */
  readonly wouldCreate?: unknown;
  /**
   * Runs INSIDE the decide transaction after researched → approved, e.g. task creation with
   * `deferPublish`. Throwing rolls back the decision, the transition and every task.
   * Required for an executable approve: without it (or without a linked task per stored step)
   * decide rolls back and returns `no_tasks_for_steps`.
   */
  readonly onApprove?: (plan: Plan) => R;
}

export type DecideResult<R> =
  | { kind: 'not_found' }
  | { kind: 'replay'; outcome: DecisionOutcome; result: unknown }
  | { kind: 'recorded'; outcome: DecisionOutcome; plan: Plan; result: R | null; shadowId?: string }
  | { kind: 'refused'; outcome: DecisionOutcome }
  /** Executable approve rolled back: these stored steps got no linked task (or onApprove was missing). */
  | { kind: 'no_tasks_for_steps'; stepIds: string[] }
  /** A competing writer held the write lock: nothing was written, retry. */
  | { kind: 'conflict' };

/** A shadow decision as its idemKey finds it again. */
export type ShadowReplay = {
  readonly shadowId: string;
  readonly planVersion: number;
  readonly evidenceSetId: string;
  readonly decision: 'approve' | 'reject';
  readonly wouldCreate: unknown;
};

/**
 * The same request again replays the stored shadow decision; another request under the same key
 * is refused with the decision the key already holds (it never records a second row).
 */
export function shadowReplayOf<R>(earlier: ShadowReplay, request: DecisionRequest): DecideResult<R> {
  const same = earlier.planVersion === request.version && earlier.evidenceSetId === request.evidenceSetId
    && earlier.decision === request.decision;
  return same
    ? { kind: 'replay', outcome: { kind: 'replay' }, result: { shadowId: earlier.shadowId, decision: earlier.decision, wouldCreate: earlier.wouldCreate } }
    : { kind: 'refused', outcome: { kind: 'already_decided', decision: earlier.decision } };
}

/** Thrown inside the decide transaction to roll it back; decide() turns it into `no_tasks_for_steps`. */
class NoTasksForStepsError extends Error {
  constructor(readonly stepIds: string[]) {
    super(`no_tasks_for_steps: ${stepIds.join(', ')}`);
  }
}

export interface StoredDecision {
  readonly planId: string;
  readonly planVersion: number;
  readonly evidenceSetId: string;
  readonly decision: 'approve' | 'reject';
  readonly decidedBy: string;
  readonly idemKey: string;
  readonly result: unknown;
  readonly at: number;
}

export interface TransitionRow {
  readonly seq: number;
  readonly planId: string;
  readonly planVersion: number;
  readonly fromState: PlanState | null;
  readonly toState: PlanState;
  readonly actorKind: string;
  readonly actorId: string | null;
  readonly reason: string | null;
  readonly at: number;
}

// --- row shapes ---

type PlanRow = {
  id: string;
  general_id: string;
  goal: string;
  state: PlanState;
  version: number;
  scope: string;
  scope_digest: string;
  evidence_set_id: string | null;
  blocked_reason: string | null;
  prev_state: PlanState | null;
  follows_plan_id: string | null;
};
type StepRow = {
  id: string;
  title: string;
  kind: PlanStep['kind'];
  repo: string | null;
  repo_path: string | null;
  target_branch: string | null;
  base_sha: string | null;
  paths: string;
  agent_name: string | null;
  acceptance: string;
  depends_on: string;
  user_override: string | null;
  task_id: string | null;
};
type TurnRow = {
  id: string;
  general_id: string;
  owner_user_id: string;
  kind: TurnKind;
  idem_key: string | null;
  fingerprint: string | null;
  surface: Surface | null;
  mode: TurnMode | null;
  input_text: string;
  input_attachments: string | null;
  reply_to: string | null;
  input_origin: string | null;
  state: TurnState;
  mission_id: string | null;
  user_event_id: number | null;
  answer_event_id: number | null;
  outcome: string | null;
  error: string | null;
  launch_started_at: number | null;
  steer_method: string | null;
  merged_into: string | null;
  created_at: number;
  updated_at: number;
};
type DecisionRow = {
  plan_id: string;
  plan_version: number;
  evidence_set_id: string;
  decision: 'approve' | 'reject';
  decided_by: string;
  idem_key: string;
  result: string | null;
  at: number;
};

/** Turns a restart must still deliver or settle (§3.2 Abgleich, §2.2). */
const INBOX_STATES: readonly TurnState[] = ['reserved', 'linked', 'delivered'];

const TURN_PATCH_COLUMNS: Readonly<Record<keyof TurnPatch, string>> = {
  state: 'state',
  missionId: 'mission_id',
  userEventId: 'user_event_id',
  answerEventId: 'answer_event_id',
  outcome: 'outcome',
  error: 'error',
  launchStartedAt: 'launch_started_at',
  steerMethod: 'steer_method',
  mergedInto: 'merged_into',
};

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toStep(r: StepRow): PlanStep {
  return {
    id: r.id,
    title: r.title,
    kind: r.kind,
    repo: r.repo,
    repoPath: r.repo_path,
    targetBranch: r.target_branch,
    baseSha: r.base_sha,
    paths: parseJson<string[]>(r.paths, []),
    agentName: r.agent_name,
    acceptance: r.acceptance,
    dependsOn: parseJson<string[]>(r.depends_on, []),
    userOverride: parseJson<PlanStep['userOverride']>(r.user_override, null),
    taskId: r.task_id,
  };
}

function toTurn(r: TurnRow): TurnReceiptRow {
  return {
    id: r.id,
    generalId: r.general_id,
    ownerUserId: r.owner_user_id,
    kind: r.kind,
    idemKey: r.idem_key,
    fingerprint: r.fingerprint,
    surface: r.surface,
    mode: r.mode,
    inputText: r.input_text,
    inputAttachments: parseJson<GeneralAttachment[]>(r.input_attachments, []),
    replyTo: r.reply_to,
    inputOrigin: r.input_origin ?? null,
    state: r.state,
    missionId: r.mission_id,
    userEventId: r.user_event_id,
    answerEventId: r.answer_event_id,
    outcome: r.outcome,
    error: r.error,
    launchStartedAt: r.launch_started_at,
    steerMethod: r.steer_method,
    mergedInto: r.merged_into,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toDecision(r: DecisionRow): StoredDecision {
  return {
    planId: r.plan_id,
    planVersion: r.plan_version,
    evidenceSetId: r.evidence_set_id,
    decision: r.decision,
    decidedBy: r.decided_by,
    idemKey: r.idem_key,
    result: parseJson<unknown>(r.result, null),
    at: r.at,
  };
}

export type GeneralStore = ReturnType<typeof createGeneralStore>;

export function createGeneralStore(db: GeneralDb) {
  /**
   * Every write transaction of the store takes the write lock up front (BEGIN IMMEDIATE): a deferred
   * one could read a plan, then fail to upgrade its WAL snapshot with SQLITE_BUSY_SNAPSHOT after a
   * competing commit. A busy lock at the top level is handed to `onBusy` (the caller's `conflict`
   * result), never thrown; inside an outer transaction it is the outer caller's to handle.
   */
  const tx = <T, C = never>(fn: () => T, onBusy?: () => C): T | C => {
    try {
      return db.transaction(fn).immediate();
    } catch (e) {
      if (onBusy && isBusy(e) && !db.inTransaction) return onBusy();
      throw e;
    }
  };
  /** The plan's current (version, state) as a `conflict` result, for a busy write lock. */
  const busyConflict = (planId: string) => () => {
    const cur = q.planById.get(planId) as { version: number; state: PlanState } | undefined;
    return cur
      ? { kind: 'conflict' as const, currentVersion: cur.version, currentState: cur.state }
      : { kind: 'not_found' as const };
  };

  const q = {
    planById: db.prepare(`SELECT * FROM general_plans WHERE id = ?`),
    plansOfGeneral: db.prepare(`SELECT id FROM general_plans WHERE general_id = ? ORDER BY updated_at DESC, id ASC LIMIT ?`),
    stepsOf: db.prepare(`SELECT * FROM general_plan_steps WHERE plan_id = ? ORDER BY ord ASC`),
    stepExists: db.prepare(`SELECT 1 FROM general_plan_steps WHERE plan_id = ? AND id = ?`),
    insertPlan: db.prepare(
      `INSERT INTO general_plans (id, general_id, goal, state, version, scope, scope_digest, evidence_set_id,
        blocked_reason, prev_state, follows_plan_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ),
    writePlan: db.prepare(
      `UPDATE general_plans SET goal = ?, state = ?, version = ?, scope = ?, scope_digest = ?, evidence_set_id = ?,
        blocked_reason = ?, prev_state = ?, follows_plan_id = ?, updated_at = ? WHERE id = ?`,
    ),
    insertStep: db.prepare(
      `INSERT INTO general_plan_steps (id, plan_id, ord, title, kind, repo, repo_path, target_branch, base_sha, paths,
        agent_name, acceptance, depends_on, user_override, recommended, accepted_at, task_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
    ),
    deleteSteps: db.prepare(`DELETE FROM general_plan_steps WHERE plan_id = ?`),
    setStepTask: db.prepare(`UPDATE general_plan_steps SET task_id = ? WHERE plan_id = ? AND id = ?`),
    appendTransition: db.prepare(
      `INSERT INTO general_plan_transitions (plan_id, plan_version, from_state, to_state, actor_kind, actor_id, reason, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    transitionsOf: db.prepare(`SELECT * FROM general_plan_transitions WHERE plan_id = ? ORDER BY seq ASC`),
    insertProgress: db.prepare(
      `INSERT OR IGNORE INTO general_progress (plan_id, plan_version, phase, event_id, at) VALUES (?, ?, ?, ?, ?)`,
    ),
    progressOf: db.prepare(
      `SELECT plan_version AS planVersion, phase FROM general_progress WHERE plan_id = ? ORDER BY at ASC`,
    ),
    decisionAt: db.prepare(`SELECT * FROM general_decisions WHERE plan_id = ? AND plan_version = ?`),
    insertDecision: db.prepare(
      `INSERT INTO general_decisions (plan_id, plan_version, evidence_set_id, decision, decided_by, idem_key, result, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    setDecisionResult: db.prepare(`UPDATE general_decisions SET result = ? WHERE plan_id = ? AND plan_version = ?`),
    insertShadow: db.prepare(
      `INSERT INTO general_shadow_decisions (id, plan_id, plan_version, evidence_set_id, decision, decided_by, would_create, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    shadowOf: db.prepare(`SELECT * FROM general_shadow_decisions WHERE plan_id = ? ORDER BY at ASC, rowid ASC`),
    insertShadowIdem: db.prepare(
      `INSERT INTO general_shadow_idem (plan_id, idem_key, shadow_id, plan_version, evidence_set_id, decision)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ),
    shadowByIdem: db.prepare(
      `SELECT i.shadow_id AS shadowId, i.plan_version AS planVersion, i.evidence_set_id AS evidenceSetId, i.decision AS decision,
              s.would_create AS wouldCreate
         FROM general_shadow_idem i LEFT JOIN general_shadow_decisions s ON s.id = i.shadow_id
        WHERE i.plan_id = ? AND i.idem_key = ?`,
    ),
    insertEvidence: db.prepare(
      `INSERT INTO general_plan_evidence (id, plan_id, plan_version, kind, subject, scope_digest, head_sha, payload,
        digest, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    evidenceOf: db.prepare(
      `SELECT * FROM general_plan_evidence WHERE plan_id = ? AND plan_version = ? ORDER BY created_at ASC, rowid ASC`,
    ),
    insertLink: db.prepare(
      `INSERT INTO general_task_links (task_id, plan_id, step_id, role, created_at) VALUES (?, ?, ?, ?, ?)`,
    ),
    linksOfPlan: db.prepare(`SELECT task_id AS taskId, step_id AS stepId FROM general_task_links WHERE plan_id = ?`),
    linkOf: db.prepare(`SELECT task_id AS taskId, plan_id AS planId, step_id AS stepId, role FROM general_task_links WHERE task_id = ?`),
    claimCheck: db.prepare(
      `INSERT OR IGNORE INTO general_step_checks (plan_id, step_id, attempt, check_task_id, created_at) VALUES (?, ?, ?, ?, ?)`,
    ),
    checkAt: db.prepare(
      `SELECT check_task_id AS checkTaskId FROM general_step_checks WHERE plan_id = ? AND step_id = ? AND attempt = ?`,
    ),
    insertInstance: db.prepare(
      `INSERT OR IGNORE INTO general_instances (id, owner_user_id, agent_name, conversation_mission_id, inflight_turn_id, created_at)
       VALUES (?, ?, ?, NULL, NULL, ?)`,
    ),
    instanceByOwner: db.prepare(`SELECT * FROM general_instances WHERE owner_user_id = ?`),
    instanceById: db.prepare(`SELECT * FROM general_instances WHERE id = ?`),
    instanceIds: db.prepare(`SELECT id FROM general_instances ORDER BY created_at ASC`),
    setConversation: db.prepare(`UPDATE general_instances SET conversation_mission_id = ? WHERE id = ?`),
    setInflight: db.prepare(`UPDATE general_instances SET inflight_turn_id = ? WHERE id = ?`),
    reserveConversation: db.prepare(
      `UPDATE general_instances SET conversation_mission_id = ? WHERE id = ? AND conversation_mission_id IS NULL`,
    ),
    insertGeneralMission: db.prepare(
      `INSERT OR IGNORE INTO general_missions (mission_id, general_id, created_at) VALUES (?, ?, ?)`,
    ),
    isGeneralMission: db.prepare(`SELECT 1 FROM general_missions WHERE mission_id = ?`),
    isGeneralMissionPrefix: db.prepare(
      `SELECT 1 FROM general_missions WHERE lower(substr(mission_id, 1, length(?))) = lower(?) LIMIT 1`,
    ),
    markOwnSession: db.prepare(
      `INSERT OR IGNORE INTO general_session_owners (mission_id, session_id, marked_at) VALUES (?, ?, ?)`,
    ),
    ownsSession: db.prepare(`SELECT 1 FROM general_session_owners WHERE mission_id = ? AND session_id = ?`),
    sessionOwned: db.prepare(`SELECT 1 FROM general_session_owners WHERE session_id = ?`),
    markHeldSession: db.prepare(
      `INSERT OR IGNORE INTO general_held_sessions (session_id, mission_id, marked_at) VALUES (?, ?, ?)`,
    ),
    sessionHeld: db.prepare(`SELECT 1 FROM general_held_sessions WHERE session_id = ?`),
    conversationOf: db.prepare(`SELECT 1 FROM general_instances WHERE conversation_mission_id = ?`),
    generalOfMission: db.prepare(`SELECT general_id FROM general_missions WHERE mission_id = ?`),
    turnById: db.prepare(`SELECT * FROM general_turns WHERE id = ?`),
    turnByKey: db.prepare(`SELECT * FROM general_turns WHERE owner_user_id = ? AND idem_key = ?`),
    insertTurn: db.prepare(
      `INSERT INTO general_turns (id, general_id, owner_user_id, kind, idem_key, fingerprint, surface, mode, input_text,
        input_attachments, reply_to, input_origin, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
    ),
    inbox: db.prepare(
      `SELECT * FROM general_turns WHERE general_id = ? AND state IN (${INBOX_STATES.map(() => '?').join(',')})
       ORDER BY created_at ASC, rowid ASC`,
    ),
    insertEvent: db.prepare(
      `INSERT INTO general_events (general_id, owner_user_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)`,
    ),
    eventsAfter: db.prepare(
      `SELECT id, general_id, kind, payload, created_at FROM general_events WHERE owner_user_id = ? AND id > ?
       ORDER BY id ASC LIMIT ?`,
    ),
    lastEventId: db.prepare(`SELECT MAX(id) AS id FROM general_events WHERE owner_user_id = ?`),
    pruneCutoff: db.prepare(
      `SELECT id FROM general_events WHERE owner_user_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?`,
    ),
    pruneEvents: db.prepare(`DELETE FROM general_events WHERE owner_user_id = ? AND id <= ?`),
    setFloor: db.prepare(
      `INSERT INTO general_event_floor (owner_user_id, pruned_through) VALUES (?, ?)
       ON CONFLICT(owner_user_id) DO UPDATE SET pruned_through = MAX(pruned_through, excluded.pruned_through)`,
    ),
    floorOf: db.prepare(`SELECT pruned_through AS through FROM general_event_floor WHERE owner_user_id = ?`),
  };

  /**
   * Stream listeners hear only "something new for this person", never the payload: the write may
   * sit inside an outer transaction that is still open (or rolls back). They read from the table,
   * after the current synchronous work, so they only ever see committed rows.
   */
  const listeners = new Set<(ownerUserId: string) => void>();
  const pendingOwners = new Set<string>();
  let flushArmed = false;
  const notify = (ownerUserId: string): void => {
    pendingOwners.add(ownerUserId);
    if (flushArmed) return;
    flushArmed = true;
    setImmediate(() => {
      flushArmed = false;
      const owners = [...pendingOwners];
      pendingOwners.clear();
      for (const o of owners) for (const l of [...listeners]) {
        try { l(o); } catch { /* a broken listener must not stop the others */ }
      }
    });
  };

  /** Appends an event of the person in the caller's transaction; prunes the person's oldest now and then. */
  function appendEvent(generalId: string, ownerUserId: string, kind: string, payload: unknown, now: number): void {
    q.insertEvent.run(generalId, ownerUserId, kind, JSON.stringify(payload), now);
    // Per owner, on each of its inserts (one indexed lookup): a shared id counter decides nothing.
    const cut = q.pruneCutoff.get(ownerUserId, GENERAL_EVENTS_KEEP) as { id: number } | undefined;
    if (cut) {
      q.pruneEvents.run(ownerUserId, cut.id);
      q.setFloor.run(ownerUserId, cut.id);
    }

    notify(ownerUserId);
  }

  function appendTurnEvent(turnId: string, now: number): void {
    const row = q.turnById.get(turnId) as TurnRow | undefined;
    if (!row) return;
    appendEvent(row.general_id, row.owner_user_id, 'general_turn', turnView(toTurn(row)), now);
  }

  /** `general_brief` (design 11.1): the spoken text of a new plan version, in the write's transaction. */
  function appendBriefEvent(plan: Plan, now: number): void {
    const inst = q.instanceById.get(plan.generalId) as { owner_user_id: string } | undefined;
    if (!inst) return;
    appendEvent(plan.generalId, inst.owner_user_id, 'general_brief', planBrief(plan), now);
  }

  function readShadowByIdem(planId: string, idemKey: string): ShadowReplay | null {
    const r = q.shadowByIdem.get(planId, idemKey) as
      | { shadowId: string; planVersion: number; evidenceSetId: string; decision: 'approve' | 'reject'; wouldCreate: string | null }
      | undefined;
    return r ? { ...r, wouldCreate: parseJson<unknown>(r.wouldCreate, null) } : null;
  }

  function readPlan(id: string): (Plan & { prevState: PlanState | null }) | null {
    const row = q.planById.get(id) as PlanRow | undefined;
    if (!row) return null;
    const steps = (q.stepsOf.all(id) as StepRow[]).map(toStep);
    return {
      id: row.id,
      generalId: row.general_id,
      goal: row.goal,
      state: row.state,
      version: row.version,
      evidenceSetId: row.evidence_set_id,
      scope: parseJson<PlanScope>(row.scope, { goal: row.goal, repos: [], dependencies: [] }),
      scopeDigest: row.scope_digest,
      steps,
      blockedReason: row.blocked_reason,
      followsPlanId: row.follows_plan_id,
      prevState: row.prev_state,
    };
  }

  function stripPrev(p: Plan & { prevState?: PlanState | null }): Plan {
    const { prevState: _prev, ...plan } = p;
    return plan;
  }

  function writeSteps(planId: string, steps: readonly PlanStep[]): void {
    steps.forEach((s, ord) => {
      q.insertStep.run(
        s.id, planId, ord, s.title, s.kind, s.repo, s.repoPath, s.targetBranch, s.baseSha, JSON.stringify(s.paths),
        s.agentName, s.acceptance, JSON.stringify(s.dependsOn), s.userOverride ? JSON.stringify(s.userOverride) : null,
        s.taskId,
      );
    });
  }

  function appendTransition(
    planId: string, version: number, from: PlanState | null, to: PlanState, actor: Actor, reason: string | null, at: number,
  ): number {
    return Number(q.appendTransition.run(planId, version, from, to, actor.kind, actor.id, reason, at).lastInsertRowid);
  }

  /** The transition body; the caller holds the transaction. */
  function transitionIn(input: TransitionInput): TransitionResult {
    const cur = readPlan(input.planId);
    if (!cur) return { kind: 'not_found' };
    // Optimistic lock: the caller read (version, state); anything else committed in between wins.
    if (cur.version !== input.expectedVersion || cur.state !== input.expectedState) {
      return { kind: 'conflict', currentVersion: cur.version, currentState: cur.state };
    }
    const from = cur.state;
    const to = input.to;
    if (!canTransition(from, to)) return { kind: 'invalid', from, to };
    // Kap. 3: blocked goes back into the state it came from (or fails for good).
    if (from === 'blocked' && to !== 'failed' && cur.prevState !== null && to !== cur.prevState) {
      return { kind: 'invalid', from, to };
    }
    const version = input.bumpVersion ? cur.version + 1 : cur.version;
    const evidenceSetId = input.evidenceSetId !== undefined ? input.evidenceSetId : cur.evidenceSetId;
    const reason = input.reason ?? null;
    const prevState = to === 'blocked' ? from : null;
    const blockedReason = to === 'blocked' ? reason : null;
    q.writePlan.run(
      cur.goal, to, version, JSON.stringify(cur.scope), cur.scopeDigest, evidenceSetId, blockedReason, prevState,
      cur.followsPlanId, input.now, cur.id,
    );
    const seq = appendTransition(cur.id, version, from, to, input.actor, reason, input.now);
    let progressRecorded: ProgressPhase | null = null;
    if (input.progress) {
      const r = q.insertProgress.run(cur.id, version, input.progress.phase, input.progress.eventId ?? null, input.now);
      if (r.changes > 0) progressRecorded = input.progress.phase;
    }
    const plan = stripPrev(readPlan(cur.id)!);
    return { kind: 'ok', plan, from, seq, progressRecorded };
  }

  return {
    // ── plans ────────────────────────────────────────────────────────────
    /** Stores a new plan with its steps and its first transition row (from NULL). */
    insertPlan(plan: Plan, actor: Actor, now: number): { kind: 'ok'; seq: number } | { kind: 'exists' } | { kind: 'conflict' } {
      return tx(() => {
        if (q.planById.get(plan.id)) return { kind: 'exists' as const };
        q.insertPlan.run(
          plan.id, plan.generalId, plan.goal, plan.state, plan.version, JSON.stringify(plan.scope), plan.scopeDigest,
          plan.evidenceSetId, plan.blockedReason, plan.followsPlanId, now, now,
        );
        writeSteps(plan.id, plan.steps);
        const seq = appendTransition(plan.id, plan.version, null, plan.state, actor, 'submit', now);
        appendBriefEvent(stripPrev(readPlan(plan.id)!), now);
        return { kind: 'ok' as const, seq };
      }, () => ({ kind: 'conflict' as const }));
    },

    /** The General's plans, most recently changed first (the person's plan list). */
    listPlans(generalId: string, limit: number): Plan[] {
      return (q.plansOfGeneral.all(generalId, limit) as { id: string }[])
        .map((r) => readPlan(r.id)).filter((p): p is NonNullable<typeof p> => p !== null).map(stripPrev);
    },

    getPlan(id: string): Plan | null {
      const p = readPlan(id);
      return p ? stripPrev(p) : null;
    },

    /** One transaction: check (version, state), write, append transition, progress if any (§3.2). */
    transition(input: TransitionInput): TransitionResult {
      return tx(() => transitionIn(input), busyConflict(input.planId));
    },

    /** Edit in draft/researched: version+1, state draft, evidence cleared (S0 `revise`). */
    revisePlan(input: {
      planId: string; expectedVersion: number; edit: PlanEdit; actor: Actor; now: number;
    }): ReviseResult {
      return tx(() => {
        const cur = readPlan(input.planId);
        if (!cur) return { kind: 'not_found' as const };
        if (cur.version !== input.expectedVersion) {
          return { kind: 'conflict' as const, currentVersion: cur.version, currentState: cur.state };
        }
        if (!isEditable(cur.state)) return { kind: 'not_editable' as const, state: cur.state };
        const next = revise(stripPrev(cur), input.edit);
        q.writePlan.run(
          next.goal, next.state, next.version, JSON.stringify(next.scope), next.scopeDigest, next.evidenceSetId,
          next.blockedReason, null, next.followsPlanId, input.now, next.id,
        );
        q.deleteSteps.run(next.id);
        writeSteps(next.id, next.steps);
        const seq = appendTransition(next.id, next.version, cur.state, 'draft', input.actor, 'revise', input.now);
        const plan = stripPrev(readPlan(next.id)!);
        appendBriefEvent(plan, input.now);
        return { kind: 'ok' as const, plan, seq };
      }, busyConflict(input.planId));
    },

    setStepTask(planId: string, stepId: string, taskId: string): void {
      q.setStepTask.run(taskId, planId, stepId);
    },

    listTransitions(planId: string): TransitionRow[] {
      return (q.transitionsOf.all(planId) as Array<Record<string, unknown>>).map((r) => ({
        seq: r.seq as number,
        planId: r.plan_id as string,
        planVersion: r.plan_version as number,
        fromState: (r.from_state as PlanState | null) ?? null,
        toState: r.to_state as PlanState,
        actorKind: r.actor_kind as string,
        actorId: (r.actor_id as string | null) ?? null,
        reason: (r.reason as string | null) ?? null,
        at: r.at as number,
      }));
    },

    // ── progress ─────────────────────────────────────────────────────────
    /** Idempotent by PRIMARY KEY; true when this call wrote the row. */
    recordProgress(planId: string, planVersion: number, phase: ProgressPhase, eventId: string | null, now: number): boolean {
      return q.insertProgress.run(planId, planVersion, phase, eventId, now).changes > 0;
    },
    listProgress(planId: string): { planVersion: number; phase: ProgressPhase }[] {
      return q.progressOf.all(planId) as { planVersion: number; phase: ProgressPhase }[];
    },

    // ── evidence ─────────────────────────────────────────────────────────
    addEvidence(e: Evidence): void {
      q.insertEvidence.run(
        e.id, e.planId, e.planVersion, e.kind, e.subject, e.scopeDigest, e.headSha,
        e.payload === undefined ? null : JSON.stringify(e.payload), e.digest, e.recordedBy, e.createdAt,
      );
    },
    listEvidence(planId: string, planVersion: number): Evidence[] {
      return (q.evidenceOf.all(planId, planVersion) as Array<Record<string, unknown>>).map((r) => ({
        id: r.id as string,
        planId: r.plan_id as string,
        planVersion: r.plan_version as number,
        kind: r.kind as Evidence['kind'],
        subject: r.subject as string,
        scopeDigest: r.scope_digest as string,
        headSha: (r.head_sha as string | null) ?? null,
        payload: parseJson<unknown>((r.payload as string | null) ?? null, null),
        digest: r.digest as string,
        recordedBy: r.recorded_by as string,
        createdAt: r.created_at as number,
      }));
    },

    // ── decisions (§3.1: one executable decision per version; shadow log separate) ──
    getDecision(planId: string, planVersion: number): StoredDecision | null {
      const r = q.decisionAt.get(planId, planVersion) as DecisionRow | undefined;
      return r ? toDecision(r) : null;
    },
    listShadowDecisions(planId: string): Array<Record<string, unknown>> {
      return q.shadowOf.all(planId) as Array<Record<string, unknown>>;
    },
    /** The shadow decision recorded under `idemKey` for this plan, if any (a lost answer replays from it). */
    getShadowByIdem(planId: string, idemKey: string): ShadowReplay | null {
      return readShadowByIdem(planId, idemKey);
    },

    /**
     * The decide transaction (Kap. 3.3 steps 1-3 via S0 `decidePlan`). An approve writes the decision,
     * researched → approved and progress `approved`, then runs `onApprove` in the same transaction.
     * Nothing is published here. An executable approve must create at least one linked task for every
     * stored step; otherwise it rolls back (no decision row, no transition) and returns
     * `no_tasks_for_steps`, so the slot stays free for a correct retry.
     */
    decide<R>(input: DecideInput<R>): DecideResult<R> {
      try {
        return tx((): DecideResult<R> => {
          const cur = readPlan(input.planId);
          if (!cur) return { kind: 'not_found' };
          const plan = stripPrev(cur);
          const asExisting = (r: DecisionRow | undefined) =>
            r ? { planVersion: r.plan_version, evidenceSetId: r.evidence_set_id, decision: r.decision, idemKey: r.idem_key } : null;
          const base = { mode: input.mode, executable: input.executable, plan, request: input.request };
          // A lost answer for an older version replays from that version's row; otherwise the current one counts.
          const byRequest = q.decisionAt.get(plan.id, input.request.version) as DecisionRow | undefined;
          let outcome = decidePlan({ ...base, existing: asExisting(byRequest) });
          let stored = byRequest;
          if (outcome.kind !== 'replay') {
            stored = q.decisionAt.get(plan.id, plan.version) as DecisionRow | undefined;
            outcome = decidePlan({ ...base, existing: asExisting(stored) });
          }
          if (outcome.kind === 'replay') {
            return { kind: 'replay', outcome, result: parseJson<unknown>(stored?.result ?? null, null) };
          }
          if (outcome.kind === 'shadow_record') {
            // A retried shadow decision (same idemKey) replays the stored one; the key never records twice.
            const earlier = readShadowByIdem(plan.id, input.request.idemKey);
            if (earlier) return shadowReplayOf(earlier, input.request);
            const shadowId = randomUUID();
            q.insertShadow.run(
              shadowId, plan.id, plan.version, input.request.evidenceSetId, input.request.decision, input.decidedBy,
              input.wouldCreate === undefined ? null : JSON.stringify(input.wouldCreate), input.now,
            );
            q.insertShadowIdem.run(plan.id, input.request.idemKey, shadowId, plan.version, input.request.evidenceSetId, input.request.decision);
            return { kind: 'recorded', outcome, plan, result: null, shadowId };
          }
          if (outcome.kind !== 'approve' && outcome.kind !== 'reject') return { kind: 'refused', outcome };

          q.insertDecision.run(
            plan.id, plan.version, input.request.evidenceSetId, input.request.decision, input.decidedBy,
            input.request.idemKey, null, input.now,
          );
          const actor: Actor = { kind: 'person', id: input.decidedBy };
          const moved = transitionIn({
            planId: plan.id,
            expectedVersion: plan.version,
            expectedState: 'researched',
            to: outcome.kind === 'approve' ? 'approved' : 'draft',
            actor,
            reason: outcome.kind,
            now: input.now,
            progress: outcome.kind === 'approve' ? { phase: 'approved' } : undefined,
          });
          if (moved.kind !== 'ok') throw new Error(`decide: unexpected transition result ${moved.kind}`);
          let result: R | null = null;
          if (outcome.kind === 'approve') {
            // An executable approval with nothing to dispatch must not take the slot: every stored step
            // needs a task linked in THIS transaction (links from before do not count).
            const linkedBefore = new Set((q.linksOfPlan.all(plan.id) as { taskId: string }[]).map((l) => l.taskId));
            result = input.onApprove ? input.onApprove(moved.plan) : null;
            const fresh = new Set(
              (q.linksOfPlan.all(plan.id) as { taskId: string; stepId: string }[])
                .filter((l) => !linkedBefore.has(l.taskId)).map((l) => l.stepId),
            );
            const missing = (q.stepsOf.all(plan.id) as StepRow[]).map((s) => s.id).filter((id) => !fresh.has(id));
            if (missing.length > 0) throw new NoTasksForStepsError(missing);
          }
          q.setDecisionResult.run(JSON.stringify({ decision: outcome.kind, result }), plan.id, plan.version);
          return { kind: 'recorded', outcome, plan: stripPrev(readPlan(plan.id)!), result };
        }, (): DecideResult<R> => ({ kind: 'conflict' }));
      } catch (e) {
        // Thrown inside the transaction: the decision, the transition and every task are rolled back.
        if (e instanceof NoTasksForStepsError) return { kind: 'no_tasks_for_steps', stepIds: e.stepIds };
        throw e;
      }
    },

    // ── task links / step checks ────────────────────────────────────────
    /**
     * The narrow authority of §2.1: the step must be stored; a chain role (iteration/review/merge)
     * derives from its root, so `parentTaskId` must carry a link to the same plan and step.
     */
    assertLinkAllowed(link: GeneralLink, parentTaskId: string | null): void {
      if (!q.stepExists.get(link.planId, link.stepId)) {
        throw new GeneralLinkError(`no stored step ${link.stepId} in plan ${link.planId}`);
      }
      if (CHAIN_ROLES.includes(link.role)) {
        const root = parentTaskId ? (q.linkOf.get(parentTaskId) as { planId: string; stepId: string } | undefined) : undefined;
        if (!root || root.planId !== link.planId || root.stepId !== link.stepId) {
          throw new GeneralLinkError(`role ${link.role} needs a parent task linked to ${link.planId}/${link.stepId}`);
        }
      }
    },
    /** Written by createTask in the task's own transaction. */
    linkTask(taskId: string, link: GeneralLink, now: number): void {
      q.insertLink.run(taskId, link.planId, link.stepId, link.role, now);
    },
    getTaskLink(taskId: string): (GeneralLink & { taskId: string }) | null {
      return (q.linkOf.get(taskId) as (GeneralLink & { taskId: string }) | undefined) ?? null;
    },
    /** Exactly one check task per step and attempt (§3.1); claim before createTask in the same transaction. */
    claimStepCheck(input: {
      planId: string; stepId: string; attempt: number; checkTaskId: string; now: number;
    }): { kind: 'claimed' } | { kind: 'exists'; checkTaskId: string } {
      const r = q.claimCheck.run(input.planId, input.stepId, input.attempt, input.checkTaskId, input.now);
      if (r.changes > 0) return { kind: 'claimed' };
      const row = q.checkAt.get(input.planId, input.stepId, input.attempt) as { checkTaskId: string } | undefined;
      if (!row) throw new Error('claimStepCheck: check task id already used by another step');
      return { kind: 'exists', checkTaskId: row.checkTaskId };
    },

    // ── instances / General missions ────────────────────────────────────
    /** One instance per person (§11.3 Nr. 1): a second call returns the stored one. */
    ensureInstance(input: { id: string; ownerUserId: string; agentName: string | null; now: number }): {
      instance: GeneralInstance; created: boolean;
    } {
      return tx(() => {
        const created = q.insertInstance.run(input.id, input.ownerUserId, input.agentName, input.now).changes > 0;
        const row = q.instanceByOwner.get(input.ownerUserId) as Record<string, unknown>;
        return { instance: toInstance(row), created };
      });
    },
    getInstanceByOwner(ownerUserId: string): GeneralInstance | null {
      const row = q.instanceByOwner.get(ownerUserId) as Record<string, unknown> | undefined;
      return row ? toInstance(row) : null;
    },
    /** Every instance, oldest first (the queue settles each one at boot). */
    listInstanceIds(): string[] {
      return (q.instanceIds.all() as { id: string }[]).map((r) => r.id);
    },
    getInstance(id: string): GeneralInstance | null {
      const row = q.instanceById.get(id) as Record<string, unknown> | undefined;
      return row ? toInstance(row) : null;
    },
    /** Marks a mission as the General's (the only source of "is General mission", §3.1). */
    linkGeneralMission(input: { generalId: string; missionId: string; now: number }): void {
      tx(() => {
        q.insertGeneralMission.run(input.missionId, input.generalId, input.now);
        q.setConversation.run(input.missionId, input.generalId);
      });
    },
    /** A General's conversation id (also before its mission row exists: files already wait there). */
    isConversation(missionId: string): boolean {
      return q.conversationOf.get(missionId) !== undefined;
    },
    isGeneralMission(missionId: string): boolean {
      return q.isGeneralMission.get(missionId) !== undefined;
    },
    /**
     * Whether a General mission's id starts with `prefix`: the eight characters a fenced launch's request
     * file names are all the Windows fence knows of a mission when it picks a slot (`setGeneralMissionHook`).
     */
    isGeneralMissionPrefix(prefix: string): boolean {
      return prefix.length > 0 && q.isGeneralMissionPrefix.get(prefix, prefix) !== undefined;
    },
    /** A launch of the General mission, fresh or on a session of its own, reported `sessionId`. */
    markOwnSession(missionId: string, sessionId: string, now: number = Date.now()): void {
      q.markOwnSession.run(missionId, sessionId, now);
    },
    /** False for a session the General mission did not begin (an ordinary chat's it carried on before fresh starts). */
    ownsSession(missionId: string, sessionId: string): boolean {
      return q.ownsSession.get(missionId, sessionId) !== undefined;
    },
    /** Some General mission began `sessionId`. */
    sessionOwned(sessionId: string): boolean {
      return q.sessionOwned.get(sessionId) !== undefined;
    },
    /** The General mission holds `sessionId` (begun or carried on): it stays a General transcript for good. */
    markHeldSession(missionId: string, sessionId: string, now: number = Date.now()): void {
      q.markHeldSession.run(sessionId, missionId, now);
    },
    /** Some General mission held `sessionId` at some point. */
    sessionHeld(sessionId: string): boolean {
      return q.sessionHeld.get(sessionId) !== undefined;
    },
    /** The General a mission belongs to (S2a: a system receipt is queued on its instance). */
    generalOfMission(missionId: string): string | null {
      const row = q.generalOfMission.get(missionId) as { general_id: string } | undefined;
      return row?.general_id ?? null;
    },
    /**
     * The conversation's mission id, fixed before the mission exists when needed (a turn's files go
     * to that mission's folder, the only one its agent may read). Keeps an id already set.
     */
    reserveConversation(generalId: string, missionId: string): string | null {
      q.reserveConversation.run(missionId, generalId);
      return (q.instanceById.get(generalId) as { conversation_mission_id: string | null } | undefined)?.conversation_mission_id ?? null;
    },
    setInflightTurn(generalId: string, turnId: string | null): void {
      q.setInflight.run(turnId, generalId);
    },

    // ── turn inbox (§2.2) ───────────────────────────────────────────────
    /** Stores the input with the receipt; the same key returns the stored receipt, never a second turn. */
    reserveTurn(input: TurnInput):
      | { kind: 'reserved'; turn: TurnReceiptRow }
      | { kind: 'duplicate'; turn: TurnReceiptRow; sameFingerprint: boolean }
      | { kind: 'conflict' } {
      return tx(() => {
        if (input.idemKey !== null) {
          const prior = q.turnByKey.get(input.ownerUserId, input.idemKey) as TurnRow | undefined;
          if (prior) {
            return { kind: 'duplicate' as const, turn: toTurn(prior), sameFingerprint: prior.fingerprint === input.fingerprint };
          }
        }
        q.insertTurn.run(
          input.id, input.generalId, input.ownerUserId, input.kind, input.idemKey, input.fingerprint, input.surface,
          input.mode, input.inputText, JSON.stringify(input.inputAttachments ?? []), input.replyTo ?? null, input.inputOrigin ?? null,
          input.now, input.now,
        );
        appendTurnEvent(input.id, input.now);
        return { kind: 'reserved' as const, turn: toTurn(q.turnById.get(input.id) as TurnRow) };
      }, () => ({ kind: 'conflict' as const }));
    },
    getTurn(id: string): TurnReceiptRow | null {
      const r = q.turnById.get(id) as TurnRow | undefined;
      return r ? toTurn(r) : null;
    },
    /** What a restart still has to deliver or settle, oldest first; needs nothing from the client. */
    listInbox(generalId: string): TurnReceiptRow[] {
      return (q.inbox.all(generalId, ...INBOX_STATES) as TurnRow[]).map(toTurn);
    },
    /** Compare-and-set on the receipt state; the S0 reducer decides the next state. */
    updateTurn(id: string, expectedState: TurnState, patch: TurnPatch, now: number): 'ok' | 'conflict' | 'not_found' {
      return tx(() => {
        const cur = q.turnById.get(id) as TurnRow | undefined;
        if (!cur) return 'not_found' as const;
        if (cur.state !== expectedState) return 'conflict' as const;
        const keys = (Object.keys(patch) as (keyof TurnPatch)[]).filter((k) => patch[k] !== undefined);
        const sets = keys.map((k) => `${TURN_PATCH_COLUMNS[k]} = ?`);
        const values = keys.map((k) => patch[k] as unknown);
        db.prepare(`UPDATE general_turns SET ${[...sets, 'updated_at = ?'].join(', ')} WHERE id = ?`).run(...values, now, id);
        appendTurnEvent(id, now);
        return 'ok' as const;
      }, () => 'conflict' as const);
    },

    // ── the person's stream (§2.3) ──────────────────────────────────────
    /** Highest event id of the person = the `cursor` of `GET /api/general/state` (0 = none yet). */
    eventCursor(ownerUserId: string): number {
      const r = q.lastEventId.get(ownerUserId) as { id: number | null } | undefined;
      return Math.max(r?.id ?? 0, (q.floorOf.get(ownerUserId) as { through: number } | undefined)?.through ?? 0);
    },
    /**
     * The person's events after `after`, oldest first. `gap`: events after `after` were pruned
     * (or more than `limit` wait): the reader must reload the state instead of replaying.
     */
    eventsAfter(ownerUserId: string, after: number, limit: number): { events: GeneralEventRow[]; gap: boolean } {
      const floor = (q.floorOf.get(ownerUserId) as { through: number } | undefined)?.through ?? 0;
      if (after < floor) return { events: [], gap: true };
      const rows = q.eventsAfter.all(ownerUserId, after, limit + 1) as {
        id: number; general_id: string; kind: string; payload: string; created_at: number;
      }[];
      if (rows.length > limit) return { events: [], gap: true };
      return {
        gap: false,
        events: rows.map((r) => ({ id: r.id, generalId: r.general_id, kind: r.kind, payload: parseJson<unknown>(r.payload, null), createdAt: r.created_at })),
      };
    },
    /** Called (asynchronously, after commit) with the owner of every new event. */
    onEvents(listener: (ownerUserId: string) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

function toInstance(r: Record<string, unknown>): GeneralInstance {
  return {
    id: r.id as string,
    ownerUserId: r.owner_user_id as string,
    agentName: (r.agent_name as string | null) ?? null,
    conversationMissionId: (r.conversation_mission_id as string | null) ?? null,
    inflightTurnId: (r.inflight_turn_id as string | null) ?? null,
    createdAt: r.created_at as number,
  };
}
