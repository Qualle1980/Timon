/**
 * Worker slots given back (hard test 2026-12-01): with three Windows worker slots, a General and a
 * finished Claude worker (persistent CLI, idle) left no slot for the Codex review, and the
 * delegation failed with a 500 until the General retried by hand. Each test names the wrong
 * variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';

const TMP_HOME = mkdtempSync(join(tmpdir(), 'timon-slot-release-'));
process.env.TIMON_HOME = TMP_HOME;
removeHomeOnExit(TMP_HOME);

const { holdsWorkerSlot, reapIdleLimits } = await import('./agent.js');
const { waitForStartSlot } = await import('./mission-delegation.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');

const slotted = { fence: { state: 'fenced', mechanism: 'windows-account', slot: 'w1' } } as never;
const slottedLegacy = { fence: { state: 'fenced', mechanism: 'windows-account' } } as never;
const generalSlot = { fence: { state: 'fenced', mechanism: 'windows-account', slot: 'wg' } } as never;
const landlock = { fence: { state: 'fenced', mechanism: 'landlock' } } as never;
const unfenced = { fence: { state: 'unfenced', warning: null, tampered: false } } as never;

test('a CLI in a Windows worker slot is reaped after the short slot idle times (wrong: a finished worker keeps its slot 10 min, a chat 1 h; 2026-12-01 Kreislauf 3: seconds, once the work is done)', () => {
  assert.equal(holdsWorkerSlot(slotted), true);
  assert.equal(holdsWorkerSlot(slottedLegacy), true, 'a windows-account fence without slot still means a worker (test stubs)');
  assert.equal(holdsWorkerSlot(landlock), false);
  assert.equal(holdsWorkerSlot(unfenced), false);
  assert.equal(holdsWorkerSlot({ fence: null } as never), false);
  assert.deepEqual(reapIdleLimits(slotted), { autonomous: 5_000, chat: 5_000 });
  assert.deepEqual(reapIdleLimits(slottedLegacy), { autonomous: 5_000, chat: 5_000 });
});

test('a CLI outside a worker slot keeps the usual idle times (wrong: every mission on Linux or macOS is reaped after a minute)', () => {
  assert.deepEqual(reapIdleLimits(landlock), { autonomous: 600_000, chat: 3_600_000 });
  assert.deepEqual(reapIdleLimits(unfenced), { autonomous: 600_000, chat: 3_600_000 });
});

test('the General\'s own slot wg keeps the usual idle times (wrong: Jarvis in wg is reaped after 5 s like a worker; live 2026-12-02: idle 7 s → SIGTERM, every next message a cold start)', () => {
  assert.equal(holdsWorkerSlot(generalSlot), false);
  assert.deepEqual(reapIdleLimits(generalSlot), { autonomous: 600_000, chat: 3_600_000 });
  for (const slot of ['w1', 'w2', 'w3'] as const) {
    const worker = { fence: { state: 'fenced', mechanism: 'windows-account', slot } } as never;
    assert.equal(holdsWorkerSlot(worker), true, slot);
    assert.deepEqual(reapIdleLimits(worker), { autonomous: 5_000, chat: 5_000 }, slot);
  }
});

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}
const busy = () => new LaunchRefusedError('slot_busy', 'All 3 Windows worker slot(s) are taken.', 'Wait.');

test('a delegation waits for a slot and releases idle ones meanwhile (wrong: it fails at once with a 500)', async () => {
  const c = clock();
  let checks = 0, evictions = 0;
  const held = await waitForStartSlot({
    ...c, waitMs: 90_000, evict: () => { evictions++; },
    check: () => { checks++; if (checks < 4) throw busy(); },
  });
  assert.equal(held, null);
  assert.equal(checks, 4);
  assert.equal(evictions, 3, 'each busy round first releases an idle mission');
});

test('past the wait the refusal is answered, and other refusals are never waited out (wrong: a fence refusal waits 90 s, or busy waits forever)', async () => {
  const c = clock();
  const held = await waitForStartSlot({ ...c, waitMs: 10_000, evict: () => {}, check: () => { throw busy(); } });
  assert.ok(held instanceof LaunchRefusedError);
  assert.equal(held.code, 'slot_busy');
  assert.equal(c.now(), 10_000);

  const c2 = clock();
  const stale = new LaunchRefusedError('fence_stale', 'The binding is stale.', 'Accept again.');
  const refused = await waitForStartSlot({ ...c2, waitMs: 90_000, evict: () => assert.fail('no eviction'), check: () => { throw stale; } });
  assert.equal(refused, stale);
  assert.equal(c2.now(), 0);

  const zero = await waitForStartSlot({ ...clock(), waitMs: 0, evict: () => assert.fail('no eviction'), check: () => { throw busy(); } });
  assert.equal(zero?.code, 'slot_busy', '0 answers at once');
});
