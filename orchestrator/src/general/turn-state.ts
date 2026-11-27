/**
 * P13 General S0 — durable turn receipt as a pure state function (design Kap. 2.2, §0.1).
 *
 * The daemon persists the receipt (`general_turns`); this reducer only says which state the
 * receipt moves to and what the daemon does next. Never an automatic second send once the
 * text may have reached a backend (uncertain / lost).
 */
import type { TurnAction, TurnEvent, TurnState } from './types.js';

export interface TurnReceipt {
  readonly state: TurnState;
  /** `missions` row exists for the linked mission. */
  readonly missionRow: boolean;
  /** `launch_started_at` set (written before `launchMissionProcess`). */
  readonly launchStarted: boolean;
  /** User event with `general.turnId` written (same transaction as `delivered`). */
  readonly userEvent: boolean;
  readonly outcome: string | null;
  readonly error: string | null;
  /** `merged_into`: the turn this one was natively steered into. */
  readonly mergedInto: string | null;
  /** Pre-send marker: a native steer of this reserved turn may have reached the backend. */
  readonly steerSendStarted: boolean;
}

const TERMINAL: ReadonlySet<TurnState> = new Set<TurnState>(['answered', 'cancelled', 'failed', 'merged', 'uncertain']);

function fresh(): TurnReceipt {
  return { state: 'reserved', missionRow: false, launchStarted: false, userEvent: false, outcome: null, error: null, mergedInto: null, steerSendStarted: false };
}

export function reduceTurn(
  receipt: TurnReceipt | null,
  event: TurnEvent,
): { receipt: TurnReceipt; action: TurnAction } {
  if (receipt === null) {
    if (event.type !== 'reserve') throw new TypeError(`turn receipt must be reserved first (got ${event.type})`);
    return { receipt: fresh(), action: 'deliver' };
  }
  const same = { receipt, action: 'none' as TurnAction };
  // A native steer's ack names the turn that answers it, and it is authoritative. It may come
  // after the logged input already merged the receipt (agent.ts logs before it returns), or
  // after a restart marked the send uncertain: in both cases it links the turn, once.
  if (event.type === 'steer_native' && receipt.steerSendStarted) {
    if (receipt.state === 'merged' && receipt.mergedInto == null) {
      return { receipt: { ...receipt, mergedInto: event.into ?? null }, action: 'none' };
    }
    if (receipt.state === 'uncertain') {
      return { receipt: { ...receipt, state: 'merged', mergedInto: event.into ?? null }, action: 'none' };
    }
  }
  // `uncertain` waits for the person ("maybe arrived — send again?"); nothing moves it automatically.
  if (TERMINAL.has(receipt.state)) return same;
  const s = receipt.state;

  switch (event.type) {
    case 'reserve':
      // Same idempotency key again: the stored receipt is the answer, no second turn.
      return same;
    case 'link':
      return s === 'reserved' ? { receipt: { ...receipt, state: 'linked' }, action: 'deliver' } : same;
    case 'mission_row':
      return s === 'linked' ? { receipt: { ...receipt, missionRow: true }, action: 'deliver' } : same;
    case 'launch_started':
      return s === 'linked' && receipt.missionRow
        ? { receipt: { ...receipt, launchStarted: true }, action: 'wait' }
        : same;
    case 'user_event':
      if (s === 'linked') return { receipt: { ...receipt, state: 'delivered', userEvent: true }, action: 'wait' };
      // A native steer whose input was logged into the running turn: merged, one result for both.
      if (s === 'reserved' && receipt.steerSendStarted) {
        return { receipt: { ...receipt, state: 'merged', userEvent: true }, action: 'none' };
      }
      return same;
    case 'turn_complete': {
      if (s !== 'delivered') return same;
      const outcome = event.outcome ?? null;
      // Bus: no outcome = success (bus.ts turn_complete, agent.ts:7131).
      if (outcome === null || outcome === 'completed') {
        return { receipt: { ...receipt, state: 'answered', outcome: outcome ?? 'completed' }, action: 'none' };
      }
      if (outcome === 'cancelled') return { receipt: { ...receipt, state: 'cancelled', outcome }, action: 'none' };
      return { receipt: { ...receipt, state: 'failed', outcome, error: `turn ${outcome}` }, action: 'none' };
    }
    case 'retry_scheduled':
      // A transient failure TIMON retries itself (`timon_retry`) stays delivered.
      return s === 'delivered' ? { receipt, action: 'wait' } : same;
    case 'steer_native':
      // Native steer: this waiting turn is merged into the running one; one result for both.
      return s === 'reserved'
        ? { receipt: { ...receipt, state: 'merged', mergedInto: event.into ?? null }, action: 'none' }
        : same;
    case 'steer_send_started':
      return s === 'reserved' ? { receipt: { ...receipt, steerSendStarted: true }, action: 'wait' } : same;
    case 'steer_queued':
      // Queued steer: the running turn ends on its own first; this one waits its turn.
      return s === 'reserved' ? { receipt, action: 'wait' } : same;
    case 'restart': {
      if (s === 'reserved') {
        // Native steer send begun, no steer_native / user_event recorded: it may have arrived.
        if (receipt.steerSendStarted) return { receipt: { ...receipt, state: 'uncertain' }, action: 'mark_uncertain' };
        return { receipt, action: 'deliver' };
      }
      if (s === 'linked') {
        // No mission row yet: spawn with the SAME id and the stored input.
        if (!receipt.missionRow) return { receipt, action: 'deliver' };
        // Row exists, launch not begun: the text reached no backend -> resume in place.
        if (!receipt.launchStarted) return { receipt, action: 'resume' };
        // Launch begun, no user event: the process may have the text -> no automatic resend.
        return { receipt: { ...receipt, state: 'uncertain' }, action: 'mark_uncertain' };
      }
      // delivered without a result: lost; failed with reason, no automatic resend.
      return {
        receipt: { ...receipt, state: 'failed', error: 'lost: no result before restart' },
        action: 'none',
      };
    }
  }
}
