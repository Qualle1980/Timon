/**
 * Thin evidence hooks for decision points. Each call is synchronous, bounded,
 * and isolated: recordEvidence never throws into the caller.
 */
import { createHash } from 'node:crypto';
import { db } from '../db.js';
import { recordEvidence } from './evidence.js';
import type { ExposureMode, OutcomeKind, WakeClass } from './constants.js';

let runOfMissionStmt: ReturnType<typeof db.prepare> | null = null;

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
    if (!row?.runId || typeof row.runVersion !== 'number') return null;
    return { runId: row.runId, runVersion: row.runVersion };
  } catch {
    return null;
  }
}

/** Hook fields for the run of a mission: both null when it belongs to no workflow run. */
export function runFieldsOf(missionId: string | null | undefined): { runId: string | null; runVersion: number | null } {
  return workflowRunOf(missionId) ?? { runId: null, runVersion: null };
}

/** Immutable stand of a rule's text: a change of the same length still changes it. */
export function ruleStandOf(ruleId: string | number, text: string): string {
  return `${ruleId}@sha256:${createHash('sha256').update(text).digest('hex')}`;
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
      ...(input.runId ? { runId: input.runId, runVersion: input.runVersion ?? 1 } : {}),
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
      ...(input.runId ? { runId: input.runId, runVersion: input.runVersion ?? 1 } : {}),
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
  eventAt?: number;
};

/**
 * Usage per attempt. attemptKey must include event id (or equivalent) so a
 * later upsert of the same (mission, turn_key) does not erase prior attempts
 * from the supervision inbox.
 */
export function hookUsage(input: UsageHookInput): void {
  recordEvidence({
    kind: 'usage',
    logicalKey: `usage:${input.attemptKey}`,
    ownerUserId: input.ownerUserId,
    eventAt: input.eventAt ?? Date.now(),
    data: {
      agent: input.agent,
      missionId: input.missionId,
      turnKey: input.turnKey,
      attemptKey: input.attemptKey,
      tokensIn: input.tokensIn,
      tokensOut: input.tokensOut,
    },
  });
}

/**
 * Map a dispatcher interruption outcome to an OutcomeKind.
 * escalated → failed_terminal (+ optional S1 brake).
 * requeued → retry_recovered (not terminal); boot reconcile → restart_interrupted.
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
  if (outcome === 'requeued') return opts?.phase === 'reconcile' ? 'restart_interrupted' : 'retry_recovered';
  // The mission never started (spawn failed or refused): not a failure of the work.
  if (opts?.phase === 'spawn') return 'unknown';
  if (outcome === 'escalated') return 'failed_terminal';
  // blocked without requeue budget (business / non-requeueable system)
  return 'failed_terminal';
}
