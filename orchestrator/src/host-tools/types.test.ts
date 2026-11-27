import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { canTransition, envelopeDigest, isTerminalState, JOURNAL_STATES, stricterClass, type ToolCallEnvelope } from './types.js';

test('running is entered only from approved', () => {
  // Wrong variant caught: received -> running allowed, so a SAFE call (or a
  // bug) could run without the single consumption of an approval.
  for (const from of JOURNAL_STATES) assert.equal(canTransition(from, 'running'), from === 'approved', from);
});

test('terminal states have no way out', () => {
  // Wrong variant caught: unknown -> running (a swept call silently retried).
  for (const s of ['succeeded', 'failed', 'denied', 'blocked', 'unknown'] as const) {
    assert.equal(isTerminalState(s), true, s);
    for (const to of JOURNAL_STATES) assert.equal(canTransition(s, to), false, `${s}->${to}`);
  }
});

test('stricterClass is order independent', () => {
  // Wrong variant caught: "last rule wins" instead of "strictest wins".
  assert.equal(stricterClass('BLOCK', 'SAFE'), 'BLOCK');
  assert.equal(stricterClass('SAFE', 'BLOCK'), 'BLOCK');
  assert.equal(stricterClass('MONITOR', 'ASK'), 'ASK');
  assert.equal(stricterClass('ASK', 'MONITOR'), 'ASK');
});

test('envelope digest covers target, rule version and owner', () => {
  // Wrong variant caught: digest over name + input only (permissions.ts
  // requestDigest): an approval would survive a changed root or owner.
  const base: ToolCallEnvelope = {
    missionId: 'm', ownerUserId: 'u', callId: 'c', tool: 'file_read', version: 1, schemaHash: 'h',
    input: { path: 'a' }, effect: 'read', target: { root: '/r', paths: ['/r/a'], refs: [], pathspecs: [] }, ruleVersion: '1',
  };
  const d = envelopeDigest(base);
  assert.equal(envelopeDigest({ ...base, input: { path: 'a' } }), d);
  assert.notEqual(envelopeDigest({ ...base, target: { ...base.target, root: '/other' } }), d);
  assert.notEqual(envelopeDigest({ ...base, ruleVersion: '2' }), d);
  assert.notEqual(envelopeDigest({ ...base, ownerUserId: 'v' }), d);
  assert.notEqual(envelopeDigest({ ...base, schemaHash: 'h2' }), d);
});
