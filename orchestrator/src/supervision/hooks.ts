/**
 * Thin evidence hooks for decision points. Each call is synchronous, bounded,
 * and isolated: recordEvidence never throws into the caller. Supervision-only
 * reads at call sites run inside `observe`, which also never throws.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { db } from '../db.js';
import { bus, type BusEvent } from '../bus.js';
import { recordEvidence } from './evidence.js';
import { parseSupervisionMode } from './evaluator.js';
import { recordObservationGap } from './observation.js';
import type { ExposureMode, OutcomeKind, WakeClass } from './constants.js';

let runOfMissionStmt: Database.Statement | null = null;
let priorExposureStmt: Database.Statement | null = null;

const observeLogged = new Set<string>();

/** Test helper: clear the once-per-site observe failure log. */
export function resetObserveModeCache(): void {
  observeLogged.clear();
}

/**
 * Run supervision-only work. Never throws into the caller. When supervision is
 * off the callback does not run (no extra reads). Logs at most once per site.
 * Mode is read from the env on every call so a test (or operator) flip of
 * TIMON_SUPERVISION takes effect immediately.
 */
export function observe(site: string, fn: () => void): void {
  try {
    if (parseSupervisionMode(process.env.TIMON_SUPERVISION) !== 'observe') return;
    fn();
  } catch (err) {
    // Best-effort gap mark so quiet/resolve does not treat the hole as calm.
    try { recordObservationGap(Date.now()); } catch { /* never throw */ }
    if (observeLogged.has(site)) return;
    observeLogged.add(site);
    let reason = 'unprintable error';
    try {
      reason = err instanceof Error ? err.message : String(err);
    } catch { /* keep fallback */ }
    try {
      console.warn(`[supervision] observe failed at ${site}: ${reason}`);
    } catch { /* logging must not reach the caller */ }
  }
}

/**
 * The workflow run (and its stored version) a mission belongs to, for S6.
 * A mission outside any workflow has no run: null, never the mission id.
 */
export function workflowRunOf(missionId: string | null | undefined): { runId: string; runVersion: number } | null {
  if (!missionId) return null;
  try {
    runOfMissionStmt ??= db.prepare(
      `SELECT m.workflow_run_id AS runId, w.version AS runVersion
         FROM missions m LEFT JOIN workflow_runs w ON w.id = m.workflow_run_id
        WHERE m.id = ?`,
    );
    const row = runOfMissionStmt.get(missionId) as { runId: string | null; runVersion: number | null } | undefined;
    if (!row?.runId || typeof row.runVersion !== 'number' || !Number.isFinite(row.runVersion)) return null;
    return { runId: row.runId, runVersion: row.runVersion };
  } catch {
    return null;
  }
}

/** Hook fields for the run of a mission: both null when it belongs to no workflow run. */
export function runFieldsOf(missionId: string | null | undefined): { runId: string | null; runVersion: number | null } {
  return workflowRunOf(missionId) ?? { runId: null, runVersion: null };
}

/** Encode run attribution only when both id and a finite version are present. Never invent a version. */
export function encodeRunFields(
  runId?: string | null,
  runVersion?: number | null,
): { runId: string; runVersion: number } | Record<string, never> {
  if (runId && typeof runVersion === 'number' && Number.isFinite(runVersion)) {
    return { runId, runVersion };
  }
  return {};
}

/** Immutable stand of a rule's text: a change of the same length still changes it. */
export function ruleStandOf(ruleId: string | number, text: string): string {
  return `${ruleId}@sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/** True when an exposure for this session/rule/stand was already recorded. */
export function priorRuleExposure(
  sessionId: string,
  ruleId: string | number,
  ruleStand: string,
): boolean {
  try {
    priorExposureStmt ??= db.prepare(
      `SELECT 1 AS ok FROM supervision_inbox
        WHERE kind = 'exposure'
          AND json_extract(data, '$.sessionId') = ?
          AND json_extract(data, '$.ruleId') = ?
          AND json_extract(data, '$.ruleStand') = ?
        LIMIT 1`,
    );
    return !!priorExposureStmt.get(sessionId, String(ruleId), ruleStand);
  } catch {
    return false;
  }
}

/**
 * Record rule exposures for a successful provider handoff.
 * `inherited` only when the same session already recorded that rule stand.
 */
export function recordRuleExposures(input: {
  missionId: string;
  startId: string;
  sessionId: string;
  mode: ExposureMode;
  ownerUserId: string | null | undefined;
  rules: ReadonlyArray<{ id: string | number; text: string }>;
  eventAt?: number;
}): void {
  for (const r of input.rules) {
    const ruleStand = ruleStandOf(r.id, r.text);
    if (input.mode === 'inherited' && !priorRuleExposure(input.sessionId, r.id, ruleStand)) {
      continue;
    }
    hookExposure({
      missionId: input.missionId,
      startId: input.startId,
      sessionId: input.sessionId,
      ruleId: r.id,
      ruleStand,
      mode: input.mode,
      ownerUserId: input.ownerUserId,
      eventAt: input.eventAt,
    });
  }
}

export type OutcomeHookInput = {
  workKey: string;
  ownerUserId: string | null | undefined;
  agent: string;
  outcome: OutcomeKind;
  eventAt?: number;
  brake?: 'crash_loop_ceiling' | 'verification_cap' | 'agent_restart_ceiling';
  progressForCause?: boolean;
  causeKey?: string;
  runId?: string | null;
  runVersion?: number | null;
  backend?: string | null;
};

/** One logical work outcome (task run / workflow node / request). */
export function hookOutcome(input: OutcomeHookInput): void {
  recordEvidence({
    kind: 'outcome',
    logicalKey: `outcome:${input.workKey}:${input.outcome}:${input.brake ?? ''}`,
    ownerUserId: input.ownerUserId,
    eventAt: input.eventAt ?? Date.now(),
    data: {
      agent: input.agent,
      outcome: input.outcome,
      workKey: input.workKey,
      ...(input.brake ? { brake: input.brake } : {}),
      ...(input.progressForCause ? { progressForCause: true, causeKey: input.causeKey } : {}),
      ...encodeRunFields(input.runId, input.runVersion),
      ...(input.backend ? { backend: input.backend } : {}),
    },
  });
}

export type WakeHookInput = {
  deliveryId: string;
  ownerUserId: string | null | undefined;
  agent: string;
  causeKey: string;
  class: WakeClass;
  eventAt?: number;
  runId?: string | null;
  runVersion?: number | null;
};

/** One wake operation (delivered / error / backlog / retry). */
export function hookWake(input: WakeHookInput): void {
  recordEvidence({
    kind: 'wake',
    logicalKey: `wake:${input.deliveryId}:${input.class}`,
    ownerUserId: input.ownerUserId,
    eventAt: input.eventAt ?? Date.now(),
    data: {
      class: input.class,
      agent: input.agent,
      causeKey: input.causeKey,
      deliveryId: input.deliveryId,
      ...encodeRunFields(input.runId, input.runVersion),
    },
  });
}

export type RefusalHookInput = {
  requestKey: string;
  ownerUserId: string | null | undefined;
  agent: string;
  code: string;
  missionId: string;
  eventAt?: number;
  runId?: string | null;
  runVersion?: number | null;
};

/** Agent refusal with a mission token (authz / delegation / merge_not_proven). */
export function hookRefusal(input: RefusalHookInput): void {
  recordEvidence({
    kind: 'refusal',
    logicalKey: `refusal:${input.requestKey}`,
    ownerUserId: input.ownerUserId,
    eventAt: input.eventAt ?? Date.now(),
    data: {
      agent: input.agent,
      code: input.code,
      requestKey: input.requestKey,
      missionId: input.missionId,
      ...encodeRunFields(input.runId, input.runVersion),
    },
  });
}

export type ExposureHookInput = {
  missionId: string;
  startId: string;
  sessionId: string;
  ruleId: string | number;
  ruleStand: string;
  mode: ExposureMode;
  ownerUserId: string | null | undefined;
  eventAt?: number;
};

/** Rule exposure at provider handoff (fresh / inherited). */
export function hookExposure(input: ExposureHookInput): void {
  recordEvidence({
    kind: 'exposure',
    logicalKey: `exposure:${input.missionId}:${input.startId}:${input.ruleId}`,
    ownerUserId: input.ownerUserId,
    eventAt: input.eventAt ?? Date.now(),
    data: {
      mode: input.mode,
      ruleId: String(input.ruleId),
      ruleStand: input.ruleStand,
      missionId: input.missionId,
      startId: input.startId,
      sessionId: input.sessionId,
    },
  });
}

export type UsageHookInput = {
  missionId: string;
  turnKey: string;
  /** Unique per attempt so upsert replacements stay distinct in the inbox. */
  attemptKey: string;
  ownerUserId: string | null | undefined;
  agent: string;
  tokensIn: number | null;
  tokensOut: number | null;
  /** Logical turn end time for S4 hour bucketing (part B). */
  turnEndAt?: number;
  eventAt?: number;
  runId?: string | null;
  runVersion?: number | null;
};

/**
 * Usage per attempt. attemptKey must include event id (or equivalent) so a
 * later upsert of the same (mission, turn_key) does not erase prior attempts
 * from the supervision inbox.
 * Known only when BOTH token counts are finite numbers; otherwise both null.
 */
export function hookUsage(input: UsageHookInput): void {
  noteUsageSeen(input.missionId);
  const inOk = typeof input.tokensIn === 'number' && Number.isFinite(input.tokensIn);
  const outOk = typeof input.tokensOut === 'number' && Number.isFinite(input.tokensOut);
  const known = inOk && outOk;
  const turnEndAt = input.turnEndAt ?? input.eventAt ?? Date.now();
  recordEvidence({
    kind: 'usage',
    logicalKey: `usage:${input.attemptKey}`,
    ownerUserId: input.ownerUserId,
    eventAt: input.eventAt ?? turnEndAt,
    data: {
      agent: input.agent,
      missionId: input.missionId,
      turnKey: input.turnKey,
      attemptKey: input.attemptKey,
      tokensIn: known ? input.tokensIn : null,
      tokensOut: known ? input.tokensOut : null,
      turnEndAt,
      ...encodeRunFields(input.runId, input.runVersion),
    },
  });
}

/**
 * Map a dispatcher interruption outcome to an OutcomeKind.
 * escalated → failed_terminal (+ optional S1 brake).
 * requeued → retry_recovered (not terminal); boot reconcile → restart_interrupted.
 * Budget spent during reconcile (blocked/escalated) is also restart_interrupted.
 * user_stop → planned_stop.
 * rate_limit / overloaded / exhausted → quota.
 */
export function outcomeKindFromInterruption(
  reason: string,
  outcome: 'requeued' | 'blocked' | 'escalated' | 'noop',
  opts?: { phase?: 'run' | 'spawn' | 'reconcile' },
): OutcomeKind | null {
  if (outcome === 'noop') return null;
  if (reason === 'user_stop' || reason === 'stopped') return 'planned_stop';
  // Provider-side: the agent's work did not fail.
  if (reason === 'rate_limit' || reason === 'overloaded' || reason === 'exhausted' || reason === 'backend_unavailable') {
    return 'quota';
  }
  if (opts?.phase === 'reconcile') {
    // Interrupted by daemon restart / orphan reconcile: never a terminal failure of the work.
    return 'restart_interrupted';
  }
  if (outcome === 'requeued') return 'retry_recovered';
  // The mission never started (spawn failed or refused): not a failure of the work.
  if (opts?.phase === 'spawn') return 'unknown';
  if (outcome === 'escalated') return 'failed_terminal';
  // blocked without requeue budget (business / non-requeueable system)
  return 'failed_terminal';
}

/**
 * Missions whose current turn already has usage evidence. A turn end
 * (`turn_complete`, from any of its publishers) without one gets exactly one
 * unknown usage row, so S4 sees the gap instead of a silent zero.
 * Bounded: the oldest entries go first (a mission that dies mid-turn never
 * sends its turn end).
 */
const usageSeen = new Map<string, true>();
const USAGE_SEEN_CAP = 5_000;
let gapSeq = 0;
let missionFactsStmt: Database.Statement | null = null;

function noteUsageSeen(missionId: string): void {
  usageSeen.delete(missionId);
  usageSeen.set(missionId, true);
  if (usageSeen.size > USAGE_SEEN_CAP) usageSeen.delete(usageSeen.keys().next().value!);
}

/** The turn-end half: called for every bus event; exported for tests. */
export function noteTurnEnd(ev: BusEvent, now: number = Date.now()): void {
  if (ev.kind !== 'turn_complete') return;
  const hadUsage = usageSeen.delete(ev.missionId);
  // Not sent: the provider never got the turn, nothing was consumed.
  if (hadUsage || ev.notSent) return;
  observe('usage.turn_gap', () => {
    missionFactsStmt ??= db.prepare(`SELECT owner_user_id AS owner, agent_name AS agent FROM missions WHERE id = ?`);
    const m = missionFactsStmt.get(ev.missionId) as { owner: string | null; agent: string } | undefined;
    if (!m) return;
    const turnKey = `gap:${now}:${++gapSeq}`;
    hookUsage({
      missionId: ev.missionId,
      turnKey,
      attemptKey: `${ev.missionId}:${turnKey}:unknown`,
      ownerUserId: m.owner,
      agent: m.agent,
      tokensIn: null,
      tokensOut: null,
      turnEndAt: now,
      eventAt: now,
      ...runFieldsOf(ev.missionId),
    });
    usageSeen.delete(ev.missionId); // the gap row itself is not the next turn's usage
  });
}

/**
 * Owner and agent of a mission, for evidence only (the refusing actor of S5).
 * Supervision-internal read: the result goes into evidence, never back to an
 * HTTP caller, so routes need no owned-read of their own for it.
 */
export function missionActorOf(missionId: string): { ownerUserId: string | null; agent: string } {
  missionFactsStmt ??= db.prepare(`SELECT owner_user_id AS owner, agent_name AS agent FROM missions WHERE id = ?`);
  const m = missionFactsStmt.get(missionId) as { owner: string | null; agent: string } | undefined;
  return { ownerUserId: m?.owner ?? null, agent: m?.agent ?? 'unknown' };
}

/** Watch turn ends for usage gaps; returns the stop function. */
export function watchUsageGaps(): () => void {
  const onEvent = (ev: BusEvent) => noteTurnEnd(ev);
  bus.on('event', onEvent);
  return () => { bus.off('event', onEvent); };
}
