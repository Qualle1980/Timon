/**
 * P13 S2a — the shared turn boundary agent.ts applies to General missions (design §2 steps 8-10, §2.2).
 *
 * Only a call carrying a General turn key opens a backend turn on a mission listed in
 * `general_missions`; every other input to such a mission is stored as a `kind: 'system'` receipt
 * for the General turn queue (S2) instead of being delivered. Missions not in `general_missions`
 * never reach these helpers' write paths.
 *
 * Lives outside `src/general/` (it reads db.ts); the receipt moves are the S0 reducer's.
 */
import { randomUUID } from 'node:crypto';
import { db, dbApi, generalStore } from './db.js';
import { reduceTurn, type TurnReceipt } from './general/turn-state.js';
import type { TurnReceiptRow } from './general/store.js';
import type { Surface, TurnKind, TurnState } from './general/types.js';
import { turnResultOutcome } from './turn-outcome.js';
import type { UserEventOrigin } from './user-origin.js';

/** What the General turn module hands agent.ts for the one turn it opens (§2 step 10). */
export interface GeneralTurnKey {
  readonly turnId: string;
  readonly surface: Surface | null;
  readonly kind: TurnKind;
}

/** A turn key that does not fit its receipt, or an entry that needs one and has none. */
export class GeneralTurnError extends Error {
  readonly code = 'general_turn_invalid';
  constructor(detail: string) {
    super(`general_turn_invalid: ${detail}`);
    this.name = 'GeneralTurnError';
  }
}

/**
 * `general_turns.steer_method`. `native` is written BEFORE a native steer is sent (S0-fix1 Nr. 2:
 * the `steer_send_started` marker) and stays as the method once it went through; `queued` when
 * the steer stops / follows the running turn instead (§2 step 5).
 */
export const STEER_NATIVE = 'native';
export const STEER_QUEUED = 'queued';

/** The stored receipt as the S0 reducer reads it. */
export function receiptOf(row: TurnReceiptRow): TurnReceipt {
  return {
    state: row.state,
    missionRow: row.missionId !== null && dbApi.getMission(row.missionId) != null,
    launchStarted: row.launchStartedAt !== null,
    userEvent: row.userEventId !== null,
    outcome: row.outcome,
    error: row.error,
    mergedInto: row.mergedInto,
    steerSendStarted: row.steerMethod === STEER_NATIVE,
  };
}

function receipt(turnId: string): TurnReceiptRow {
  const row = generalStore.getTurn(turnId);
  if (!row) throw new GeneralTurnError(`receipt ${turnId} not found`);
  return row;
}

function write(row: TurnReceiptRow, patch: Parameters<typeof generalStore.updateTurn>[2]): void {
  const r = generalStore.updateTurn(row.id, row.state, patch, Date.now());
  if (r !== 'ok') throw new GeneralTurnError(`receipt ${row.id}: ${r}`);
}

/**
 * The boundary at an entry that opens a turn:
 *   - `normal`  : not a General mission, the old path unchanged;
 *   - `open`    : the General turn module's own call, it opens the turn;
 *   - `continue`: Timon's own replay of the turn in flight (`origin.turn_retry`), no new turn;
 *   - `queued`  : any other caller — stored as a system receipt, nothing delivered.
 */
export type GeneralGate = 'normal' | 'open' | 'continue' | 'queued';

export function generalGate(
  missionId: string,
  key: GeneralTurnKey | null | undefined,
  text: string,
  turnRetry: boolean,
  /** The sender the queued input came with: its delivery keeps it (worker request ids, p13s21codex2). */
  origin?: UserEventOrigin | null,
): GeneralGate {
  const generalId = generalStore.generalOfMission(missionId);
  if (generalId === null) {
    if (key) throw new GeneralTurnError(`turn key ${key.turnId} for mission ${missionId}, which is no General mission`);
    return 'normal';
  }
  if (key) return 'open';
  if (turnRetry) return 'continue';
  const instance = generalStore.getInstance(generalId);
  if (!instance) throw new GeneralTurnError(`General ${generalId} of mission ${missionId} has no instance`);
  const r = generalStore.reserveTurn({
    id: randomUUID(), generalId, ownerUserId: instance.ownerUserId, kind: 'system', idemKey: null, fingerprint: null,
    surface: null, mode: null, inputText: text, inputOrigin: origin ? JSON.stringify(origin) : null, now: Date.now(),
  });
  if (r.kind === 'conflict') throw new GeneralTurnError(`system receipt for mission ${missionId} not stored (write lock busy)`);
  // An idle General must still pick it up (a worker report after the answer, p13s21codex1).
  const listener = receiptQueuedListener;
  if (listener) queueMicrotask(() => listener(generalId));
  return 'queued';
}

let receiptQueuedListener: ((generalId: string) => void) | null = null;

/** The turn queue (general-port.ts) hears of every system receipt queued here. */
export function onSystemReceiptQueued(fn: ((generalId: string) => void) | null): void {
  receiptQueuedListener = fn;
}

/** The `general` field of the user event (§2 step 8), next to `origin`. */
export function generalEventField(key: GeneralTurnKey): { turnId: string; surface: Surface | null; kind: TurnKind } {
  return { turnId: key.turnId, surface: key.surface, kind: key.kind };
}

/**
 * Called INSIDE the user event's transaction: moves the receipt with the event (S0 reducer
 * `user_event`: linked -> delivered, reserved + native steer marker -> merged). Any other state
 * throws, so the transaction rolls back and neither the event nor the receipt change.
 */
export function recordUserEvent(key: GeneralTurnKey, missionId: string, eventId: number, runningTurn: string | null): TurnState {
  const row = receipt(key.turnId);
  if (row.missionId !== null && row.missionId !== missionId) {
    throw new GeneralTurnError(`receipt ${row.id} belongs to mission ${row.missionId}, not ${missionId}`);
  }
  const next = reduceTurn(receiptOf(row), { type: 'user_event' }).receipt;
  if (next.state === row.state) throw new GeneralTurnError(`receipt ${row.id} in state ${row.state} cannot take a user event`);
  write(row, {
    state: next.state,
    userEventId: eventId,
    ...(row.missionId === null ? { missionId } : {}),
    ...(next.state === 'merged' && row.mergedInto === null && runningTurn ? { mergedInto: runningTurn } : {}),
  });
  return next.state;
}

/** `launch_started_at` BEFORE `launchMissionProcess` (§2.2): only where the reducer takes it. */
export function recordLaunchStarted(key: GeneralTurnKey): void {
  const row = receipt(key.turnId);
  if (row.launchStartedAt !== null) return;
  if (!reduceTurn(receiptOf(row), { type: 'launch_started' }).receipt.launchStarted) return;
  write(row, { launchStartedAt: Date.now() });
}

/**
 * S0-fix1 Nr. 2: the marker stands before the native steer is sent; only from `reserved`.
 * S2a-fix1 Nr. 3: the parent (the open turn the steer joins) is read BEFORE the send and stored
 * with the marker as `merged_into`: the parent's end may come before the steer's ack.
 */
export function recordSteerSendStarted(key: GeneralTurnKey, parentTurnId: string | null): void {
  const row = receipt(key.turnId);
  if (row.state !== 'reserved') throw new GeneralTurnError(`native steer needs a reserved receipt, ${row.id} is ${row.state}`);
  write(row, { steerMethod: STEER_NATIVE, mergedInto: parentTurnId });
}

/**
 * S2a-fix1 Nr. 4: the steer was refused BEFORE anything was sent (`MissionSession.steer` =
 * `not_sent`): the text reached no backend, the marker and its parent go. Never after a send began.
 */
export function clearSteerSendStarted(key: GeneralTurnKey): void {
  const row = receipt(key.turnId);
  if (row.state === 'reserved' && row.steerMethod === STEER_NATIVE) write(row, { steerMethod: null, mergedInto: null });
}

/**
 * S2a-fix1 Nr. 1: a queued steer on a live stdin is NOT written while the running turn goes on
 * (§2 step 5: one General turn in work). The receipt stays `reserved` (`steer_queued` -> wait)
 * and is delivered as the next turn once the running one ended (the S2 queue consumer).
 */
export function recordSteerQueued(key: GeneralTurnKey): void {
  const row = receipt(key.turnId);
  if (row.steerMethod === STEER_NATIVE) throw new GeneralTurnError(`steer receipt ${row.id} has a native send marker`);
  if (reduceTurn(receiptOf(row), { type: 'steer_queued' }).action !== 'wait') {
    throw new GeneralTurnError(`steer receipt ${row.id} is ${row.state}`);
  }
  write(row, { steerMethod: STEER_QUEUED });
}

/** A queued steer (§2 step 5) is delivered as its own turn: the receipt is linked to the mission first. */
export function linkQueuedSteer(key: GeneralTurnKey, missionId: string): void {
  const row = receipt(key.turnId);
  // A native send may have reached the backend: never a second delivery (S0 rule).
  if (row.steerMethod === STEER_NATIVE) throw new GeneralTurnError(`steer receipt ${row.id} has a native send marker`);
  if (row.state === 'reserved') write(row, { state: 'linked', missionId, steerMethod: STEER_QUEUED });
  else if (row.state === 'linked') write(row, { steerMethod: STEER_QUEUED });
  else throw new GeneralTurnError(`steer receipt ${row.id} is ${row.state}`);
}

type TurnEnd = { state: 'answered' | 'cancelled' | 'failed'; outcome: string };

/**
 * End of a turn from a `turn_complete` (§2 step 9): none while a Timon replay is pending
 * (`timon_retry`); a missing outcome is `completed` (agent.ts publishes success without one).
 */
export function turnEndOf(ev: { outcome?: string | null; ended?: boolean }, retryPending: boolean): TurnEnd | null {
  if (retryPending) return null;
  const delivered: TurnReceipt = {
    state: 'delivered', missionRow: true, launchStarted: true, userEvent: true, outcome: null, error: null, mergedInto: null, steerSendStarted: false,
  };
  const r = reduceTurn(delivered, { type: 'turn_complete', outcome: ev.outcome ?? null }).receipt;
  return { state: r.state as TurnEnd['state'], outcome: r.outcome ?? 'completed' };
}

/**
 * The same end read from the events after a restart: the first `result` after the turn's user
 * event that is not a replayed failure (`timon_retry`) nor an echo.
 */
export function durableTurnEnd(missionId: string, userEventId: number): (TurnEnd & { eventId: number }) | null {
  const rows = db.prepare(
    `SELECT id, payload FROM events WHERE mission_id = ? AND type = 'result' AND id > ? ORDER BY id ASC`,
  ).all(missionId, userEventId) as { id: number; payload: string }[];
  for (const r of rows) {
    let p: Record<string, unknown>;
    try { p = JSON.parse(r.payload) as Record<string, unknown>; } catch { continue; }
    if (p.timon_retry !== undefined) continue;
    const outcome = turnResultOutcome(p, { steered: p.timon_steered === true, echo: p.timon_echo === true });
    if (outcome === null) continue;
    const end = turnEndOf({ outcome }, false)!;
    return { eventId: r.id, ...end };
  }
  return null;
}
