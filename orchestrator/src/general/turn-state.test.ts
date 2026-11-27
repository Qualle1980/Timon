/**
 * §9 Nr. 5f — reduceTurn (Kap. 2.2 receipt per turn, §0.1 event/action list).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TurnAction, TurnEvent } from './types.js';
import { reduceTurn, type TurnReceipt } from './turn-state.js';

function run(events: readonly TurnEvent[], start: TurnReceipt | null = null): { receipt: TurnReceipt; actions: TurnAction[] } {
  let receipt = start;
  const actions: TurnAction[] = [];
  for (const e of events) {
    const r = reduceTurn(receipt, e);
    receipt = r.receipt;
    actions.push(r.action);
  }
  assert.ok(receipt);
  return { receipt, actions };
}

const DELIVERED: readonly TurnEvent[] = [
  { type: 'reserve' },
  { type: 'link' },
  { type: 'mission_row' },
  { type: 'launch_started' },
  { type: 'user_event' },
];

test('happy path: reserve -> linked -> delivered, deliver until handed over, then wait', () => {
  // Catches: a missing boundary or a premature resend while delivering.
  const { receipt, actions } = run(DELIVERED);
  assert.equal(receipt.state, 'delivered');
  assert.deepEqual(actions, ['deliver', 'deliver', 'deliver', 'wait', 'wait']);
});

test('turn_complete without outcome -> answered', () => {
  // Catches: a missing outcome read as failure (bus: no outcome = success).
  const { receipt, actions } = run([...DELIVERED, { type: 'turn_complete' }]);
  assert.equal(receipt.state, 'answered');
  assert.equal(actions.at(-1), 'none');
});

test('turn_complete cancelled / failed -> cancelled / failed', () => {
  // Catches: every ending collapsed into answered.
  assert.equal(run([...DELIVERED, { type: 'turn_complete', outcome: 'cancelled' }]).receipt.state, 'cancelled');
  const f = run([...DELIVERED, { type: 'turn_complete', outcome: 'failed' }]).receipt;
  assert.equal(f.state, 'failed');
  assert.ok(f.error);
});

test('retry_scheduled stays delivered, then success -> answered', () => {
  // Catches: a transient timon_retry failure ending the turn as failed.
  const mid = run([...DELIVERED, { type: 'retry_scheduled' }]);
  assert.equal(mid.receipt.state, 'delivered');
  assert.equal(mid.actions.at(-1), 'wait');
  assert.equal(run([{ type: 'turn_complete' }], mid.receipt).receipt.state, 'answered');
});

test('steer_native: B merged into A, one result for both', () => {
  // Catches: B getting its own (second) answer or being resent after a native steer.
  const a = run(DELIVERED);
  const b = run([{ type: 'reserve' }, { type: 'steer_native', into: 'turn-a' }]);
  assert.equal(b.receipt.state, 'merged');
  assert.equal(b.receipt.mergedInto, 'turn-a');
  assert.equal(b.actions.at(-1), 'none');
  assert.equal(run([{ type: 'turn_complete' }], a.receipt).receipt.state, 'answered');
  const bAfter = reduceTurn(b.receipt, { type: 'turn_complete' });
  assert.equal(bAfter.receipt.state, 'merged');
  assert.equal(bAfter.action, 'none');
  // A restart must not resend a merged turn either.
  assert.equal(reduceTurn(b.receipt, { type: 'restart' }).action, 'none');
});

test('steer_queued: A ends on its own, then B is delivered', () => {
  // Catches: a queued steer being merged into A or sent while A is still running.
  const b0 = run([{ type: 'reserve' }, { type: 'steer_queued' }]);
  assert.equal(b0.receipt.state, 'reserved');
  assert.equal(b0.actions.at(-1), 'wait');
  const a = run([...DELIVERED, { type: 'turn_complete' }]);
  assert.equal(a.receipt.state, 'answered');
  const b = run([{ type: 'link' }, { type: 'mission_row' }, { type: 'launch_started' }, { type: 'user_event' }, { type: 'turn_complete' }], b0.receipt);
  assert.equal(b.receipt.state, 'answered');
});

test('restart after launch_started without user_event -> uncertain + mark_uncertain', () => {
  // Catches: an automatic second send when the process may already have the text.
  const r = run([{ type: 'reserve' }, { type: 'link' }, { type: 'mission_row' }, { type: 'launch_started' }, { type: 'restart' }]);
  assert.equal(r.receipt.state, 'uncertain');
  assert.equal(r.actions.at(-1), 'mark_uncertain');
  // A second restart must not resend either.
  assert.equal(reduceTurn(r.receipt, { type: 'restart' }).action, 'none');
});

test('restart before launch_started (mission row exists) -> resume', () => {
  // Catches: a turn that never reached a backend being marked uncertain or spawned twice.
  const r = run([{ type: 'reserve' }, { type: 'link' }, { type: 'mission_row' }, { type: 'restart' }]);
  assert.equal(r.receipt.state, 'linked');
  assert.equal(r.actions.at(-1), 'resume');
});

test('restart when reserved or linked without mission row -> deliver from the receipt (same id)', () => {
  // Catches: a reserved turn lost on restart, or linked-without-row resumed into a missing mission.
  assert.equal(run([{ type: 'reserve' }, { type: 'restart' }]).actions.at(-1), 'deliver');
  const l = run([{ type: 'reserve' }, { type: 'link' }, { type: 'restart' }]);
  assert.equal(l.receipt.state, 'linked');
  assert.equal(l.actions.at(-1), 'deliver');
});

test('restart when delivered without result -> failed (lost), no resend', () => {
  // Catches: a lost turn being resent automatically (double effect).
  const r = run([...DELIVERED, { type: 'restart' }]);
  assert.equal(r.receipt.state, 'failed');
  assert.ok(r.receipt.error);
  assert.equal(r.actions.at(-1), 'none');
});

test('duplicate reserve on an existing receipt -> unchanged, none', () => {
  // Catches: a repeated submit with the same key creating a second delivery.
  const a = run(DELIVERED);
  const r = reduceTurn(a.receipt, { type: 'reserve' });
  assert.deepEqual(r.receipt, a.receipt);
  assert.equal(r.action, 'none');
});

test('terminal states ignore further events', () => {
  // Catches: a finished turn being reopened by a late event.
  const done = run([...DELIVERED, { type: 'turn_complete' }]).receipt;
  for (const e of [{ type: 'user_event' }, { type: 'turn_complete', outcome: 'failed' }, { type: 'restart' }] as TurnEvent[]) {
    const r = reduceTurn(done, e);
    assert.equal(r.receipt.state, 'answered');
    assert.equal(r.action, 'none');
  }
});

test('events before reserve are rejected', () => {
  // Catches: a receipt appearing without the reserved boundary (input not stored).
  assert.throws(() => reduceTurn(null, { type: 'link' }));
});

test('reduceTurn does not mutate its input receipt', () => {
  // Catches: shared mutable state between reducer calls.
  const a = run([{ type: 'reserve' }]).receipt;
  const copy = { ...a };
  reduceTurn(a, { type: 'link' });
  assert.deepEqual(a, copy);
});
