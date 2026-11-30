/**
 * P16d-7: the fence mechanism of a mission's current process, read by the git
 * host tools (`host-tools/wiring.ts`), and what a one-shot's record says.
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import {
  forgetMissionFence, missionFenced, missionFenceMechanism, recordMissionFence, recordOneShotProcess, resetMissionFenceState,
} from './mission-fence-state.js';

test('the mechanism is gone once the process is forgotten', () => {
  // Wrong: an old record keeps refusing git to the next, unfenced turn.
  resetMissionFenceState();
  const proc = {};
  recordMissionFence('m-7', proc, true, { mechanism: 'windows-account' });
  assert.equal(missionFenceMechanism('m-7'), 'windows-account');
  forgetMissionFence('m-7', proc);
  assert.equal(missionFenceMechanism('m-7'), null);
});

test('an unfenced process has no mechanism, whatever the caller passed', () => {
  // Wrong: an unfenced turn is refused git as if it ran in a worker account.
  resetMissionFenceState();
  recordMissionFence('m-8', {}, false, { mechanism: 'windows-account' });
  assert.equal(missionFenceMechanism('m-8'), null);
  assert.equal(missionFenceMechanism('unknown'), null);
});

test('a one-shot is recorded as its fence launched it', () => {
  // Wrong: a fenced one-shot is recorded as unfenced ("never fenced"), so the keychain move reads it wrong.
  resetMissionFenceState();
  const fenced = new EventEmitter();
  recordOneShotProcess('summary-aaaa1111', 'claude', fenced, { state: 'fenced', mechanism: 'windows-account', credentialStoreWritable: false });
  assert.equal(missionFenced('summary-aaaa1111'), true);
  assert.equal(missionFenceMechanism('summary-aaaa1111'), 'windows-account');
  fenced.emit('close');
  assert.equal(missionFenced('summary-aaaa1111'), false);

  const unfenced = new EventEmitter();
  recordOneShotProcess('summary-bbbb2222', 'claude', unfenced, { state: 'unfenced' });
  assert.equal(missionFenced('summary-bbbb2222'), false);
  recordOneShotProcess('summary-cccc3333', 'claude', new EventEmitter());
  assert.equal(missionFenced('summary-cccc3333'), false);
});
