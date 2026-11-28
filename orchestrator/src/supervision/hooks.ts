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

let priorExposureByMissionStmt: Database.Statement | null = null;
let bindProviderSessionStmt: Database.Statement | null = null;
/** Provider session ids seen during start() before the exposure row exists. */
const pendingProviderSessions = new Map<string, string>();
/** The launch in progress per mission: only its own exposure rows may be rebound. */
const currentExposureLaunch = new Map<string, string>();
let launchSeq = 0;

/**
 * A backend launch begins (fresh or resume): its exposure rows carry this id,
 * and a provider session id emitted later rebinds only those rows — never rows
 * an earlier launch wrote for a session this launch failed to reopen.
 */
export function beginExposureLaunch(missionId: string): string {
  const id = `${missionId}:launch:${Date.now().toString(36)}:${(launchSeq += 1).toString(36)}`;
  currentExposureLaunch.set(missionId, id);
  return id;
}

/**
 * True when an exposure for this rule/stand was already recorded for the
 * provider session (preferred) or, when no provider id was ever stored on a
 * prior row, for the same mission id alone.
 */
export function priorRuleExposure(
  sessionId: string,
  ruleId: string | number,
  ruleStand: string,
  missionId?: string,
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
    if (priorExposureStmt.get(sessionId, String(ruleId), ruleStand)) return true;
    // Fallback: prior fresh row never received a provider session id (sessionId
    // still equals its missionId). Only when the caller names that mission.
    if (!missionId || missionId === sessionId) return false;
    priorExposureByMissionStmt ??= db.prepare(
      `SELECT 1 AS ok FROM supervision_inbox
        WHERE kind = 'exposure'
          AND json_extract(data, '$.missionId') = ?
          AND json_extract(data, '$.sessionId') = json_extract(data, '$.missionId')
          AND json_extract(data, '$.ruleId') = ?
          AND json_extract(data, '$.ruleStand') = ?
        LIMIT 1`,
    );
    return !!priorExposureByMissionStmt.get(missionId, String(ruleId), ruleStand);
  } catch {
    return false;
  }
}

/**
 * Once the provider session id is known, remember it for a later exposure write
 * (ACP emits it during start(), before the handoff row exists) and bind any
 * fresh exposure rows that still used the mission id as a placeholder sessionId,
 * or that still hold a superseded id from the same launch.
 */
export function bindExposureProviderSession(missionId: string, providerSessionId: string): void {
  if (!missionId || !providerSessionId || providerSessionId === missionId) return;
  const previous = pendingProviderSessions.get(missionId);
  pendingProviderSessions.set(missionId, providerSessionId);
  // No launch of this process (e.g. a reattach after a restart): nothing to rebind.
  const launchId = currentExposureLaunch.get(missionId);
  if (!launchId) return;
  try {
    bindProviderSessionStmt ??= db.prepare(
      `UPDATE supervision_inbox
          SET data = json_set(data, '$.sessionId', ?)
        WHERE kind = 'exposure'
          AND json_extract(data, '$.missionId') = ?
          AND json_extract(data, '$.sessionId') = ?
          AND json_extract(data, '$.launchId') = ?`,
    );
    // Placeholder from a flush of this launch that ran before the provider id arrived.
    bindProviderSessionStmt.run(providerSessionId, missionId, missionId, launchId);
    // This launch wrote a superseded id; rewrite its own rows to the new id.
    // Rows of earlier launches keep their session (a failed reopen of A that
    // opened B must not relabel what only A saw).
    if (previous && previous !== providerSessionId) {
      bindProviderSessionStmt.run(providerSessionId, missionId, previous, launchId);
    }
  } catch {
    /* best effort — inheritance can still fall back to mission id */
  }
}

/**
 * Drop a cached provider session id for this mission. A fresh backend launch
 * or a backend switch must call this so a later flush never inherits a stale id.
 */
export function clearPendingProviderSession(missionId: string): void {
  if (!missionId) return;
  pendingProviderSessions.delete(missionId);
}

/**
 * Production call site used by agent.ts when extractSessionId yields an id
 * (often during ACP start(), before the exposure row exists).
 */
export function noteExposureSession(missionId: string, providerSessionId: string): void {
  observe('agent.exposure_session', () => {
    bindExposureProviderSession(missionId, providerSessionId);
  });
}

/** Provider session id remembered from start()/bind, if any. */
export function knownProviderSessionOf(missionId: string): string | undefined {
  return pendingProviderSessions.get(missionId);
}

/** Test helper: drop remembered provider session ids and launches. */
export function resetPendingProviderSessions(): void {
  pendingProviderSessions.clear();
  currentExposureLaunch.clear();
}

/**
 * Record rule exposures for a successful provider handoff.
 * `inherited` only when the same session (or mission fallback) already
 * recorded that rule stand.
 */
export function recordRuleExposures(input: {
  missionId: string;
  startId: string;
  /** Cf. `beginExposureLaunch`. */
  launchId?: string;
  sessionId: string;
  mode: ExposureMode;
  ownerUserId: string | null | undefined;
  rules: ReadonlyArray<{ id: string | number; text: string }>;
  eventAt?: number;
}): void {
  for (const r of input.rules) {
    const ruleStand = ruleStandOf(r.id, r.text);
    if (
      input.mode === 'inherited'
      && !priorRuleExposure(input.sessionId, r.id, ruleStand, input.missionId)
    ) {
      continue;
    }
    hookExposure({
      missionId: input.missionId,
      startId: input.startId,
      launchId: input.launchId,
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

/** Throw inside `observe` so a failed inbox write records a continuity gap. */
function requireEvidence(ok: boolean): void {
  if (!ok) throw new Error('supervision evidence write failed');
}

/** One logical work outcome (task run / workflow node / request). */
export function hookOutcome(input: OutcomeHookInput): void {
  requireEvidence(recordEvidence({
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
  }));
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
  requireEvidence(recordEvidence({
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
  }));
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
  requireEvidence(recordEvidence({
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
  }));
}

export type ExposureHookInput = {
  missionId: string;
  startId: string;
  launchId?: string;
  sessionId: string;
  ruleId: string | number;
  ruleStand: string;
  mode: ExposureMode;
  ownerUserId: string | null | undefined;
  eventAt?: number;
};

/** Rule exposure at provider handoff (fresh / inherited). */
export function hookExposure(input: ExposureHookInput): void {
  requireEvidence(recordEvidence({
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
      ...(input.launchId ? { launchId: input.launchId } : {}),
    },
  }));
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
  noteUsageSeen(input.missionId, input.turnKey);
  const inOk = typeof input.tokensIn === 'number' && Number.isFinite(input.tokensIn);
  const outOk = typeof input.tokensOut === 'number' && Number.isFinite(input.tokensOut);
  const known = inOk && outOk;
  const turnEndAt = input.turnEndAt ?? input.eventAt ?? Date.now();
  requireEvidence(recordEvidence({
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
  }));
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
 * What a mission's end says about its work, for evidence that settles with it
 * (a workflow node, an open request). Same reading as the task paths
 * (`outcomeKindFromInterruption`): a provider limit is `quota`, a stop is
 * `planned_stop`, the boot sweep is `restart_interrupted`; only a failure
 * with no such reason is `failed_terminal`, and a bare `terminated` says nothing.
 */
export function outcomeKindOfMissionEnd(
  status: string,
  reason?: string | null,
  fromSweep?: boolean,
): OutcomeKind {
  if (status === 'completed' && !reason) return 'completed';
  // A limit or a stop keeps its own kind, even when the sweep reports it.
  const byReason = reason ? outcomeKindFromInterruption(reason, 'blocked') : null;
  if (byReason && byReason !== 'failed_terminal') return byReason;
  if (fromSweep) return 'restart_interrupted';
  // Only a mission that failed says its work failed; `terminated` (the reaper's
  // `killed`, a system stop) never counts toward S3.
  return status === 'failed' ? 'failed_terminal' : 'unknown';
}

/**
 * Logical turns (mission + turn key) that already have usage evidence.
 * Coverage is per logical turn: a second `turn_complete` for the same turn
 * (one-shot result then clean exit) writes nothing. Bounded FIFO eviction.
 */
const usageSeen = new Map<string, true>();
/**
 * Missions whose latest logical turn already recorded usage: the next
 * `turn_complete` is absorbed.
 */
const usageAckPending = new Set<string>();
/**
 * After a turn_complete absorbed usage (or wrote a gap), a duplicate
 * notification for the same logical turn is ignored until a new turn opens.
 */
const turnEndConsumed = new Set<string>();
/** Mission ids with an open turn that still needs usage coverage. */
const openTurns = new Map<string, string>();
const USAGE_SEEN_CAP = 5_000;
let gapSeq = 0;
let missionFactsStmt: Database.Statement | null = null;

function usageSeenKey(missionId: string, turnKey: string): string {
  return `${missionId}\0${turnKey}`;
}

function noteUsageSeen(missionId: string, turnKey: string): void {
  const key = usageSeenKey(missionId, turnKey);
  usageSeen.delete(key);
  usageSeen.set(key, true);
  usageAckPending.add(missionId);
  turnEndConsumed.delete(missionId);
  openTurns.delete(missionId);
  if (usageSeen.size > USAGE_SEEN_CAP) usageSeen.delete(usageSeen.keys().next().value!);
}

/** Mark that a mission has an open logical turn awaiting usage (or a gap row). */
export function noteOpenTurn(missionId: string, turnKey: string): void {
  openTurns.set(missionId, turnKey);
  usageAckPending.delete(missionId);
  turnEndConsumed.delete(missionId);
}

/** Clear open-turn tracking (tests). */
export function resetUsageTurnMemory(): void {
  usageSeen.clear();
  usageAckPending.clear();
  turnEndConsumed.clear();
  openTurns.clear();
  gapSeq = 0;
}

function writeUnknownUsageGap(missionId: string, turnKey: string, now: number): void {
  observe('usage.turn_gap', () => {
    missionFactsStmt ??= db.prepare(`SELECT owner_user_id AS owner, agent_name AS agent FROM missions WHERE id = ?`);
    const m = missionFactsStmt.get(missionId) as { owner: string | null; agent: string } | undefined;
    if (!m) return;
    hookUsage({
      missionId,
      turnKey,
      attemptKey: `${missionId}:${turnKey}:unknown`,
      ownerUserId: m.owner,
      agent: m.agent,
      tokensIn: null,
      tokensOut: null,
      turnEndAt: now,
      eventAt: now,
      ...runFieldsOf(missionId),
    });
    usageAckPending.delete(missionId);
    turnEndConsumed.add(missionId);
  });
}

/**
 * Turn-end / mission-end half: called for every bus event; exported for tests.
 * Keyed by logical turn so duplicate notifications for the same turn are no-ops.
 * A `mission_complete` with an open turn and no usage still writes the gap row.
 */
export function noteTurnEnd(ev: BusEvent, now: number = Date.now()): void {
  if (ev.kind === 'mission_complete') {
    if (usageAckPending.has(ev.missionId) || turnEndConsumed.has(ev.missionId)) {
      usageAckPending.delete(ev.missionId);
      turnEndConsumed.delete(ev.missionId);
      openTurns.delete(ev.missionId);
      return;
    }
    const openKey = openTurns.get(ev.missionId);
    if (!openKey) return;
    openTurns.delete(ev.missionId);
    writeUnknownUsageGap(ev.missionId, openKey, now);
    return;
  }
  if (ev.kind !== 'turn_complete') return;
  // Usage for this logical turn already recorded: absorb this notification.
  if (usageAckPending.has(ev.missionId)) {
    usageAckPending.delete(ev.missionId);
    turnEndConsumed.add(ev.missionId);
    openTurns.delete(ev.missionId);
    return;
  }
  // Second (and further) notifications for the same turn (e.g. clean exit
  // after result, then another completion): keep the marker so a third
  // completion cannot invent a false gap.
  if (turnEndConsumed.has(ev.missionId)) {
    return;
  }
  // Not sent: the provider never got the turn, nothing was consumed.
  if (ev.notSent) {
    openTurns.delete(ev.missionId);
    return;
  }
  const turnKey = openTurns.get(ev.missionId) ?? `gap:${now}:${++gapSeq}`;
  openTurns.delete(ev.missionId);
  writeUnknownUsageGap(ev.missionId, turnKey, now);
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
