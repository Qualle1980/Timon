/**
 * A sidelined backend is re-tested before a spawn is refused (2026-10-18:
 * codex refused for 5 h on an estimate while its usage probe showed the
 * account green).
 */
import '../tests/helpers/all-backends.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-recheck-test-'));
process.env.TIMON_FALLBACK_ENABLED = '1';
process.env.TIMON_FALLBACK_BACKEND = 'claude';
process.env.TIMON_FALLBACK_MODEL = '';

const { dbApi } = await import('./db.js');
const {
  backendStillDry, setUsageProbeForTest, usageVerdict, RECHECK_INTERVAL_MS, sweepQuotaCooldowns, startQuotaRecheckSweep,
} = await import('./backend-recheck.js');
const { redirectIfStillDry, isBackendCoolingDown } = await import('./backend-fallback.js');

const HOUR = 3_600_000;

/** Records an exclusion as if the failure had happened `agoMs` ago. */
function sideline(backend: string, agoMs: number, kind: 'rate_limit' | 'exhausted' | 'unavailable' = 'rate_limit'): void {
  const realNow = Date.now;
  const at = realNow() - agoMs;
  Date.now = () => at;
  try {
    dbApi.setBackendCooldown(backend, at + 5 * HOUR, null, false, kind);
  } finally {
    Date.now = realNow;
  }
}

function countingProbe(answer: Awaited<ReturnType<typeof usageVerdict>>): { calls: () => number } {
  let n = 0;
  setUsageProbeForTest(async () => { n++; return answer; });
  return { calls: () => n };
}

const STALE = RECHECK_INTERVAL_MS + 1_000;

{
  const { mountOfficialProviders, stubCliBinaries, stubCodexSignIn } = await import('../tests/helpers/official-providers.js');
  // A fallback goes only to a CLI that is on this host and signed in: stand-ins, never the machine's own.
  await stubCliBinaries('claude', 'codex');
  await stubCodexSignIn();
  await mountOfficialProviders();
}

test('usageVerdict: a full window with a reset ahead is dry, until its reset', () => {
  const now = Date.parse('2026-10-18T15:30:00Z');
  const v = usageVerdict({
    windows: {
      five_hour: { utilization: 100, resets_at: '2026-10-18T15:40:00Z' },
      seven_day: { utilization: 16, resets_at: '2026-10-22T00:00:00Z' },
    },
    extra: null,
  }, now);
  assert.deepEqual(v, { state: 'dry', resetsAt: Date.parse('2026-10-18T15:40:00Z'), window: 'five_hour' });
});

test('usageVerdict: a full window whose reset has passed is open; no window says nothing', () => {
  const now = Date.parse('2026-10-18T19:00:00Z');
  assert.deepEqual(usageVerdict({
    windows: { five_hour: { utilization: 100, resets_at: '2026-10-18T15:40:00Z' } },
    extra: null,
  }, now), { state: 'open' });
  assert.equal(usageVerdict({ windows: { five_hour: null }, extra: null }, now), null);
});

test('no exclusion recorded: nothing is asked', async () => {
  dbApi.clearBackendCooldown('codex');
  const probe = countingProbe({ state: 'open' });
  assert.equal(await backendStillDry('codex', { claimTrial: true }), false);
  assert.equal(probe.calls(), 0);
});

test('a failure younger than the interval is the freshest evidence: refused without probing', async () => {
  sideline('codex', 10_000);
  const probe = countingProbe({ state: 'open' });
  assert.equal(await backendStillDry('codex', { claimTrial: true }), true);
  assert.equal(probe.calls(), 0);
});

test('the incident: estimated 5 h exclusion, probe shows the quota open → lifted', async () => {
  sideline('codex', STALE);
  const probe = countingProbe({ state: 'open' });
  assert.equal(await backendStillDry('codex', { claimTrial: true }), false);
  assert.equal(probe.calls(), 1);
  assert.equal(dbApi.getBackendCooldown('codex'), undefined, 'exclusion removed');
});

test('probe confirms a full window → refused, and the reset time becomes the provider one', async () => {
  sideline('codex', STALE);
  const resetsAt = Date.now() + 20 * 60_000;
  countingProbe({ state: 'dry', resetsAt, window: 'five_hour' });
  assert.equal(await backendStillDry('codex', { claimTrial: true }), true);
  const row = dbApi.getBackendCooldown('codex');
  assert.equal(row?.until, resetsAt);
  assert.equal(row?.exact, 1);
  assert.equal(row?.quota_window, 'five_hour');
});

test('no probe answer: one trial spawn, then the next waits for its outcome', async () => {
  // Outside the ChatGPT pool (R3 below): claude keeps the trial spawn.
  sideline('claude', STALE);
  countingProbe(null);
  assert.equal(await backendStillDry('claude', { claimTrial: false }), false, 'a router lets it through');
  assert.equal(await backendStillDry('claude', { claimTrial: false }), false, 'without taking the slot');
  assert.equal(await backendStillDry('claude', { claimTrial: true }), false, 'the spawn takes the slot');
  assert.equal(await backendStillDry('claude', { claimTrial: true }), true, 'a second spawn is refused');
  assert.ok(dbApi.getBackendCooldown('claude'), 'only a turn that succeeds lifts the record');
  dbApi.clearBackendCooldown('claude');
});

test('402 and circuit breaker are not settled by a usage window: the spawn is the test', async () => {
  const cases = [['claude', 'exhausted'], ['claude', 'unavailable'], ['codex', 'unavailable']] as const;
  for (const [backend, kind] of cases) {
    sideline(backend, STALE, kind);
    const probe = countingProbe({ state: 'open' });
    assert.equal(await backendStillDry(backend, { claimTrial: true }), false, `${backend} ${kind}`);
    assert.equal(probe.calls(), 0, `${backend} ${kind}: no probe`);
    assert.equal(await backendStillDry(backend, { claimTrial: true }), true, `${backend} ${kind}: one trial at a time`);
    dbApi.clearBackendCooldown(backend);
  }
});

// R3 (OpenAI terms audit, 2026-11-28): after a usage limit on the ChatGPT pool
// (codex, chatgpt-plan and their accounts), no real model call is made to find
// out whether the limit is over. Only the usage reading (no model call) or a
// person's own gesture releases it; a 429 alone never yields a reset time.
{
  const { runAttendedByPerson } = await import('./mission-autonomy.js');
  const { asBackendName } = await import('./backends/index.js');
  const { mountFakeChatgptPlan } = await import('../tests/helpers/chatgpt-plan-fake.js');
  await mountFakeChatgptPlan();
  assert.equal(asBackendName('chatgpt-plan'), 'chatgpt-plan', 'chatgpt-plan is a backend here');
  const { createBackendAccount, accountInstance } = await import('./backends/accounts.js');
  const pooled = ['codex', 'chatgpt-plan', accountInstance(createBackendAccount({ backend: 'codex', name: 'R3', ownerUserId: null }))];

  test('R3: ChatGPT pool, limit hit and no usage answer: no automatic trial spawn, ever (wrong: one real call every 2 min)', async () => {
    for (const name of pooled) {
      sideline(name, STALE);
      countingProbe(null);
      for (let i = 0; i < 3; i++) {
        assert.equal(await backendStillDry(name, { claimTrial: true }), true, `${name}: spawn ${i} refused`);
        assert.equal(await backendStillDry(name, { claimTrial: false }), true, `${name}: router ${i} told it is dry`);
      }
      assert.ok(dbApi.getBackendCooldown(name), `${name}: the record stays`);
      dbApi.clearBackendCooldown(name);
    }
  });

  test('R3: ChatGPT pool out of credit (402): no trial spawn either', async () => {
    for (const name of pooled) {
      sideline(name, STALE, 'exhausted');
      countingProbe(null);
      assert.equal(await backendStillDry(name, { claimTrial: true }), true, name);
      dbApi.clearBackendCooldown(name);
    }
  });

  test('R3: a person sending again may try the ChatGPT pool once; the next automatic spawn may not', async () => {
    for (const name of pooled) {
      sideline(name, STALE);
      countingProbe(null);
      const byPerson = await runAttendedByPerson('m-r3', () => backendStillDry(name, { claimTrial: true }));
      assert.equal(byPerson, false, `${name}: the person's own send goes ahead`);
      // Long after that send (the trial slot forgotten), an automatic spawn still may not try.
      countingProbe(null);
      assert.equal(await backendStillDry(name, { claimTrial: true }), true, `${name}: no automatic follow-up`);
      dbApi.clearBackendCooldown(name);
    }
  });

  // TICKET 1 (R3 follow-up): on the ChatGPT pool a limit with no reset time
  // from the provider (`exact = 0`) does not end on Timon's own estimate. It
  // stays until the usage reading says the quota is open, or a person sends,
  // or (round 5) the one half-open test request past the estimate succeeds.
  // An exact provider time still ends it, and other providers keep the estimate.
  const PAST_ESTIMATE = 6 * HOUR; // recorded 6 h ago with a 5 h estimate: over by 1 h

  test('TICKET 1: an estimated ChatGPT-pool limit outlives its estimate (wrong: released by the clock)', async () => {
    for (const name of pooled) {
      sideline(name, PAST_ESTIMATE);
      countingProbe(null);
      assert.equal(isBackendCoolingDown(name), true, `${name}: still recorded past the estimate`);
      // Round 5: past the estimate with nothing measured, ONE test request (half-open), not more.
      assert.equal(await backendStillDry(name, { claimTrial: true }), false, `${name}: one test request`);
      assert.equal(await backendStillDry(name, { claimTrial: true }), true, `${name}: a second spawn is refused`);
      assert.equal(await backendStillDry(name, { claimTrial: false }), true, `${name}: a router is told it is dry while it runs`);
      assert.ok(dbApi.getBackendCooldown(name), `${name}: the record is kept, with its estimate for display`);
      // The backend's OWN usage reading (no model call) is what releases it. chatgpt-plan has
      // none: the Codex gauge may read another ChatGPT account, so nothing read releases Plan.
      const gauge = countingProbe({ state: 'open' });
      if (name === 'chatgpt-plan') {
        await backendStillDry(name, { claimTrial: true });
        assert.equal(gauge.calls(), 0, `${name}: no gauge asked`);
        assert.ok(dbApi.getBackendCooldown(name), `${name}: no own gauge, no release: the hold stays`);
        dbApi.clearBackendCooldown(name);
      } else {
        assert.equal(await backendStillDry(name, { claimTrial: true }), false, `${name}: probe open releases`);
        assert.equal(dbApi.getBackendCooldown(name), undefined);
      }
      // So does a person sending again.
      sideline(name, PAST_ESTIMATE);
      countingProbe(null);
      assert.equal(await runAttendedByPerson('m-t1', () => backendStillDry(name, { claimTrial: true })), false, `${name}: a person's send`);
      dbApi.clearBackendCooldown(name);
    }
    // An exact provider reset that has passed still ends it.
    const realNow = Date.now;
    const at = realNow() - PAST_ESTIMATE;
    Date.now = () => at;
    try { dbApi.setBackendCooldown('codex', at + 5 * HOUR, 'five_hour', true, 'rate_limit'); } finally { Date.now = realNow; }
    countingProbe(null);
    assert.equal(await backendStillDry('codex', { claimTrial: true }), false, 'exact reset passed: released');
    assert.equal(dbApi.getBackendCooldown('codex'), undefined);
    // Another provider keeps its estimate.
    sideline('claude', PAST_ESTIMATE);
    assert.equal(isBackendCoolingDown('claude'), false, 'claude: the estimate ends it');
    assert.equal(dbApi.getBackendCooldown('claude'), undefined);
  });

  test('TICKET 1: the sweep keeps reading the usage of a ChatGPT-pool limit past its estimate (wrong: skipped as over)', async () => {
    sideline('codex', PAST_ESTIMATE);
    const asked: string[] = [];
    setUsageProbeForTest(async (name) => { asked.push(name); return { state: 'open' }; });
    await sweepQuotaCooldowns();
    assert.deepEqual(asked, ['codex']);
    assert.equal(dbApi.getBackendCooldown('codex'), undefined, 'released by the usage reading');
  });

  // R3 pool-wide spawn guard: a hold on one ChatGPT-pool member blocks every
  // other member through backendStillDry (spawnTurn start check + live-send).
  test('R3 pool: chatgpt-plan held also dries codex (wrong: codex starts while chatgpt-plan is held)', async () => {
    sideline('chatgpt-plan', STALE);
    countingProbe(null);
    try {
      assert.equal(await backendStillDry('codex', { claimTrial: true }), true);
      assert.equal(await backendStillDry('codex', { claimTrial: false }), true);
      assert.ok(dbApi.getBackendCooldown('chatgpt-plan'), 'the hold stays on chatgpt-plan');
      assert.equal(dbApi.getBackendCooldown('codex'), undefined, 'no separate codex row');
    } finally {
      dbApi.clearBackendCooldown('chatgpt-plan');
      dbApi.clearBackendCooldown('codex');
    }
  });

  test('R3 pool: codex@A held also dries codex@B (wrong: codex@B starts while codex@A is held)', async () => {
    const a = pooled[2]!;
    const b = accountInstance(createBackendAccount({ backend: 'codex', name: 'R3-B', ownerUserId: null }));
    sideline(a, STALE);
    countingProbe(null);
    try {
      assert.equal(await backendStillDry(b, { claimTrial: true }), true);
      assert.ok(dbApi.getBackendCooldown(a));
      assert.equal(dbApi.getBackendCooldown(b), undefined);
    } finally {
      dbApi.clearBackendCooldown(a);
      dbApi.clearBackendCooldown(b);
    }
  });

  test('R3 pool: claude@A held leaves claude@B open (wrong: claude@B refused while only claude@A is held)', async () => {
    const { createBackendAccount: makeClaude, accountInstance: claudeInst } = await import('./backends/accounts.js');
    const a = claudeInst(makeClaude({ backend: 'claude', name: 'Pool-A', ownerUserId: null }));
    const b = claudeInst(makeClaude({ backend: 'claude', name: 'Pool-B', ownerUserId: null }));
    sideline(a, STALE);
    countingProbe(null);
    try {
      assert.equal(await backendStillDry(b, { claimTrial: true }), false);
      assert.ok(dbApi.getBackendCooldown(a));
    } finally {
      dbApi.clearBackendCooldown(a);
      dbApi.clearBackendCooldown(b);
    }
  });
}

test('a record changed while the probe ran wins over the probe answer', async () => {
  sideline('codex', STALE);
  setUsageProbeForTest(async () => {
    dbApi.setBackendCooldown('codex', Date.now() + HOUR, null, false, 'rate_limit');
    return { state: 'open' };
  });
  assert.equal(await backendStillDry('codex', { claimTrial: true }), true);
  assert.ok(dbApi.getBackendCooldown('codex'));
});

test('redirectIfStillDry: an exclusion the probe disproves redirects nowhere', async () => {
  sideline('codex', STALE);
  countingProbe({ state: 'open' });
  assert.equal(await redirectIfStillDry('codex'), null);

  sideline('codex', 10_000);
  assert.ok(await redirectIfStillDry('codex'), 'a fresh failure still redirects');
  setUsageProbeForTest(null);
  dbApi.clearBackendCooldown('codex');
});

// TIM-0122 — an account nobody spawns on is re-tested by the background sweep.
{
  const { createBackendAccount, accountInstance, getBackendAccount } = await import('./backends/accounts.js');
  const { accountState } = await import('./plugins-bundled/backends/account-routes.js');

  const account = createBackendAccount({ backend: 'codex', name: 'Main', ownerUserId: null });
  const instance = accountInstance(account);
  const state = (): string => accountState(getBackendAccount(account.id)!);

  function recordingProbe(answer: Awaited<ReturnType<typeof usageVerdict>>): string[] {
    const asked: string[] = [];
    setUsageProbeForTest(async (name) => { asked.push(name); return answer; });
    return asked;
  }

  test('sweep: an account out of quota with no traffic is freed once its probe shows the quota open', async () => {
    sideline(instance, STALE);
    const asked = recordingProbe({ state: 'open' });
    assert.equal(state(), 'cooldown');
    await sweepQuotaCooldowns();
    assert.deepEqual(asked, [instance], 'the account itself is probed, not the bare backend');
    assert.equal(state(), 'active');
  });

  test('sweep: a probe that confirms the window full keeps the account sidelined until the provider reset', async () => {
    sideline(instance, STALE);
    const resetsAt = Date.now() + 40 * 60_000;
    recordingProbe({ state: 'dry', resetsAt, window: 'five_hour' });
    await sweepQuotaCooldowns();
    assert.equal(state(), 'cooldown');
    assert.equal(dbApi.getBackendCooldown(instance)?.until, resetsAt);
    dbApi.clearBackendCooldown(instance);
  });

  test('sweep: no probe twice — overlapping sweeps, a spawn at the same moment, a sweep right after', async () => {
    sideline(instance, STALE);
    let calls = 0;
    let release: (v: null) => void = () => {};
    setUsageProbeForTest(() => { calls++; return new Promise((resolve) => { release = resolve; }); });
    const first = sweepQuotaCooldowns();
    const second = sweepQuotaCooldowns();
    const spawn = backendStillDry(instance, { claimTrial: true });
    await new Promise((resolve) => setImmediate(resolve));
    release(null);
    await Promise.all([first, second, spawn]);
    assert.equal(calls, 1, 'one request shared by both sweeps and the spawn');
    await sweepQuotaCooldowns();
    assert.equal(calls, 1, 'an unanswered probe is not asked again before the interval');
    assert.ok(dbApi.getBackendCooldown(instance), 'no answer lifts nothing');
    dbApi.clearBackendCooldown(instance);
  });

  test('sweep: sign-in and breaker exclusions are never settled by a usage probe', async () => {
    for (const kind of ['exhausted', 'unavailable'] as const) {
      sideline(instance, STALE, kind);
      const asked = recordingProbe({ state: 'open' });
      await sweepQuotaCooldowns();
      assert.deepEqual(asked, [], kind);
      assert.equal(dbApi.getBackendCooldown(instance)?.kind, kind);
    }
    dbApi.clearBackendCooldown(instance);
  });

  test('sweep: the timer frees the account on its own, and stops when asked', async () => {
    sideline(instance, STALE);
    const asked = recordingProbe({ state: 'open' });
    const stop = startQuotaRecheckSweep(20);
    try {
      for (let i = 0; i < 100 && state() !== 'active'; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      stop();
    }
    assert.equal(state(), 'active');
    assert.equal(asked.length, 1);
    setUsageProbeForTest(null);
  });
}

// PR A round 3: a hold recorded on another member Y of the ChatGPT pool only
// ever blocks X; only a probe of Y's own account may clear or update Y's row.
{
  const { createBackendAccount, accountInstance } = await import('./backends/accounts.js');
  const A = accountInstance(createBackendAccount({ backend: 'codex', name: 'Round3-A', ownerUserId: null }));
  const B = accountInstance(createBackendAccount({ backend: 'codex', name: 'Round3-B', ownerUserId: null }));
  const snapshot = (name: string) => {
    const row = dbApi.getBackendCooldown(name);
    return row ? { until: row.until, noted_at: row.noted_at, kind: row.kind, exact: row.exact } : undefined;
  };
  const clean = () => { for (const n of [A, B, 'codex', 'chatgpt-plan']) dbApi.clearBackendCooldown(n); };

  test('pool hold on codex@A: an OPEN probe answer for codex@B neither clears A nor admits B (wrong: B healthy erases A)', async () => {
    sideline(A, STALE);
    const before = snapshot(A);
    const asked: string[] = [];
    setUsageProbeForTest(async (name) => { asked.push(name); return { state: 'open' }; });
    try {
      assert.equal(await backendStillDry(B, { claimTrial: true }), true);
      assert.deepEqual(snapshot(A), before, 'A unchanged');
      assert.ok(!asked.includes(A), 'B never probes for A');
    } finally { clean(); }
  });

  test('pool hold on codex@A: a DRY probe answer for codex@B does not move A\'s reset (wrong: B\'s reset releases A early)', async () => {
    sideline(A, STALE);
    const before = snapshot(A);
    setUsageProbeForTest(async () => ({ state: 'dry', resetsAt: Date.now() + 60_000, window: 'five_hour' }));
    try {
      assert.equal(await backendStillDry(B, { claimTrial: true }), true);
      assert.deepEqual(snapshot(A), before);
      assert.equal(dbApi.getBackendCooldown(B), undefined, 'no row invented on B');
    } finally { clean(); }
  });

  test('two holds: releasing codex\'s own limit leaves the chatgpt-plan hold blocking (wrong: latest-until row only)', async () => {
    sideline('codex', STALE);
    sideline('chatgpt-plan', STALE);
    const plan = snapshot('chatgpt-plan');
    setUsageProbeForTest(async () => ({ state: 'open' }));
    try {
      assert.equal(await backendStillDry('codex', { claimTrial: true }), true, 'still held by chatgpt-plan');
      assert.equal(dbApi.getBackendCooldown('codex'), undefined, 'codex\'s own probe released codex');
      assert.deepEqual(snapshot('chatgpt-plan'), plan);
    } finally { clean(); }
  });

  test('two holds: an own breaker stays even when a pool usage row is the latest one (wrong: the breaker is hidden)', async () => {
    sideline('codex', STALE, 'unavailable');
    const realNow = Date.now;
    const at = realNow() - STALE;
    Date.now = () => at;
    try { dbApi.setBackendCooldown('chatgpt-plan', at + 50 * HOUR, null, false, 'rate_limit'); } finally { Date.now = realNow; }
    setUsageProbeForTest(async () => ({ state: 'open' }));
    try {
      assert.equal(await backendStillDry('codex', { claimTrial: true }), true);
      assert.equal(dbApi.getBackendCooldown('codex')?.kind, 'unavailable');
      assert.ok(dbApi.getBackendCooldown('chatgpt-plan'));
    } finally { clean(); }
  });

  test('a row replaced in the same millisecond while the probe ran is not cleared by the old probe (wrong: noted_at alone as key)', async () => {
    sideline('codex', STALE);
    const old = dbApi.getBackendCooldown('codex')!;
    setUsageProbeForTest(async () => {
      const realNow = Date.now;
      Date.now = () => old.noted_at;
      try { dbApi.setBackendCooldown('codex', old.until + HOUR, 'balance exhausted', false, 'exhausted'); } finally { Date.now = realNow; }
      return { state: 'open' };
    });
    try {
      assert.equal(await backendStillDry('codex', { claimTrial: true }), true);
      assert.equal(dbApi.getBackendCooldown('codex')?.kind, 'exhausted', 'the replacement stays');
    } finally { clean(); }
  });

  test('a chatgpt-plan hold is never released by another sign-in\'s gauge (wrong: an open Codex reading of account B lifts the Plan hold of account A)', async () => {
    // ChatGPT Plan runs on Timon's own OAuth session, the Codex gauge on the CLI sign-in:
    // they can be different ChatGPT accounts, so the Codex reading says nothing about Plan.
    sideline('chatgpt-plan', 6 * HOUR);
    const asked: string[] = [];
    setUsageProbeForTest(async (name) => { asked.push(name); return { state: 'open' }; });
    try {
      await sweepQuotaCooldowns();
      assert.deepEqual(asked, [], 'no gauge is asked for chatgpt-plan');
      assert.ok(dbApi.getBackendCooldown('chatgpt-plan'), 'the Plan hold stays');
      // Its estimate has passed: the one start let through is the half-open test
      // request (round 5), never a release by the gauge.
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), false, 'one test request');
      assert.ok(dbApi.getBackendCooldown('chatgpt-plan'), 'the gauge released nothing');
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), true, 'and a second start is still refused');
      assert.deepEqual(asked, [], 'the start check asks no foreign gauge either');
    } finally { clean(); setUsageProbeForTest(null); }
  });

  test('half-open: a lapsed Plan estimate lets exactly ONE unattended request through, never two at once (wrong: blocked forever, or every start goes out)', async () => {
    const { endHalfOpenProbe, HALF_OPEN_LEASE_MS } = await import('./backend-recheck.js');
    setUsageProbeForTest(async () => null);
    const realNow = Date.now;
    try {
      // Estimate still ahead: no request at all.
      sideline('chatgpt-plan', STALE);
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), true, 'estimate running: refused');
      clean();
      // Estimate passed, nothing measured: half-open.
      sideline('chatgpt-plan', 6 * HOUR);
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: false }), false, 'a router is told the spawn may test it');
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), false, 'the spawn takes the test slot');
      const parallel = await Promise.all([
        backendStillDry('chatgpt-plan', { claimTrial: true }),
        backendStillDry('chatgpt-plan', { claimTrial: true }),
      ]);
      assert.deepEqual(parallel, [true, true], 'no second test request while the first runs');
      // The test turn ended without proof (the hold stays, cf. agent.ts): the slot is
      // free again, but the next test still waits the re-check interval.
      endHalfOpenProbe('chatgpt-plan');
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), true, 'not right after the last test');
      const later = realNow() + RECHECK_INTERVAL_MS + 1_000;
      Date.now = () => later;
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), false, 'the next test after the interval');
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), true, 'and again only one');
      // A test turn that never reports back frees its slot after the lease.
      const leaseOver = later + HALF_OPEN_LEASE_MS + 1_000;
      Date.now = () => leaseOver;
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), false, 'after the lease');
      // Another pool member's hold still refuses the test.
      endHalfOpenProbe('chatgpt-plan');
      Date.now = () => leaseOver + RECHECK_INTERVAL_MS + 1_000;
      dbApi.setBackendCooldown('codex', Date.now() + HOUR, null, false, 'rate_limit');
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), true, 'a codex hold refuses it');
    } finally { Date.now = realNow; clean(); setUsageProbeForTest(null); }
  });

  test('half-open: a new 429 on the test request records the hold again with twice the estimate, at most 24 h (wrong: the same estimate, or the lapsed row ignores it)', async () => {
    const { noteBackendRateLimit, clearBackendCooldown } = await import('./backend-fallback.js');
    const { cooldownHeld } = await import('./backends/quota-pool.js');
    const limit = { kind: 'rate_limit', pending: false, resetsAt: null, window: null, source: 'status' } as const;
    const realNow = Date.now;
    try {
      // A 5 h estimate, passed an hour ago.
      sideline('chatgpt-plan', 6 * HOUR);
      noteBackendRateLimit('chatgpt-plan', limit);
      let row = dbApi.getBackendCooldown('chatgpt-plan')!;
      assert.ok(cooldownHeld(row) && row.until > Date.now(), 'held again, its end ahead');
      assert.ok(Math.abs((row.until - row.noted_at) - 10 * HOUR) < 60_000, `doubled to 10 h (got ${(row.until - row.noted_at) / HOUR} h)`);
      // A 20 h estimate passed: capped at 24 h.
      clean();
      const at = realNow() - 21 * HOUR;
      Date.now = () => at;
      try { dbApi.setBackendCooldown('chatgpt-plan', at + 20 * HOUR, null, false, 'rate_limit'); } finally { Date.now = realNow; }
      noteBackendRateLimit('chatgpt-plan', limit);
      row = dbApi.getBackendCooldown('chatgpt-plan')!;
      assert.ok(Math.abs((row.until - row.noted_at) - 24 * HOUR) < 60_000, 'capped at 24 h');
      // A lapsed 402 hold answered by a 429: recorded again, not discarded.
      clean();
      sideline('chatgpt-plan', 6 * HOUR, 'exhausted');
      noteBackendRateLimit('chatgpt-plan', limit);
      assert.ok(dbApi.getBackendCooldown('chatgpt-plan')!.until > Date.now(), 'the 429 of the test request records a hold ahead');
      // A hold whose estimate is still running is not doubled by a further 429.
      clean();
      sideline('chatgpt-plan', HOUR);
      noteBackendRateLimit('chatgpt-plan', limit);
      row = dbApi.getBackendCooldown('chatgpt-plan')!;
      assert.ok(row.until - Date.now() <= 5 * HOUR + 60_000, 'base estimate only');
      // The test request succeeded: the hold is gone (agent.ts clears it on a turn that succeeded).
      clearBackendCooldown('chatgpt-plan');
      assert.equal(dbApi.getBackendCooldown('chatgpt-plan'), undefined);
    } finally { Date.now = realNow; clean(); }
  });

  test('round 6: two lapsed estimates on Plan and Codex leave ONE test request for the pool, and its success lifts both (wrong: each hold refuses the other\'s test forever)', async () => {
    const { endHalfOpenProbe } = await import('./backend-recheck.js');
    const { clearBackendCooldown } = await import('./backend-fallback.js');
    // Concurrent reset-less 429s, the Codex gauge has no answer.
    setUsageProbeForTest(async () => null);
    try {
      sideline('chatgpt-plan', 6 * HOUR);
      sideline('codex', 6 * HOUR);
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), false, 'one test request for the pool');
      assert.equal(await backendStillDry('codex', { claimTrial: true }), true, 'no second one on the other member');
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), true, 'nor on the same one');
      // The test turn succeeded: agent.ts clears its own row, the slot clears the other estimate it tested.
      clearBackendCooldown('chatgpt-plan');
      endHalfOpenProbe('chatgpt-plan', { succeeded: true });
      assert.equal(dbApi.getBackendCooldown('codex'), undefined, 'the codex estimate goes with it');
      assert.equal(await backendStillDry('codex', { claimTrial: true }), false, 'the pool is open again');
    } finally { clean(); setUsageProbeForTest(null); }
  });

  test('round 6: the owner sending again is always the pool\'s test, even against another member\'s hold (wrong: the foreign hold refuses a person\'s explicit resend)', async () => {
    const { runAttendedByPerson } = await import('./mission-autonomy.js');
    setUsageProbeForTest(async () => null);
    try {
      // Both estimates still running: unattended, nothing goes out.
      sideline('chatgpt-plan', STALE);
      sideline('codex', STALE);
      assert.equal(await backendStillDry('chatgpt-plan', { claimTrial: true }), true, 'unattended: refused');
      assert.equal(await runAttendedByPerson('m-r6', () => backendStillDry('chatgpt-plan', { claimTrial: true })), false, 'a person\'s send goes out');
      // A 429 a second old is not asked again, not even by a person.
      clean();
      sideline('codex', 1_000);
      assert.equal(await runAttendedByPerson('m-r6b', () => backendStillDry('chatgpt-plan', { claimTrial: true })), true, 'a fresh limit still refuses it');
    } finally { clean(); setUsageProbeForTest(null); }
  });
}

test('only a ChatGPT-pool backend reads the other rows (wrong: a healthy claude send lists the whole cooldown table)', async () => {
  for (const b of ['claude', 'codex', 'chatgpt-plan']) dbApi.clearBackendCooldown(b);
  setUsageProbeForTest(async () => null);
  const real = dbApi.listBackendCooldowns;
  let lists = 0;
  dbApi.listBackendCooldowns = ((...args: []) => { lists++; return real.apply(dbApi, args); }) as typeof real;
  try {
    assert.equal(await backendStillDry('claude', { claimTrial: true }), false);
    sideline('claude', 1_000);
    assert.equal(await backendStillDry('claude', { claimTrial: true }), true, 'its own row still refuses it');
    assert.equal(lists, 0, 'claude asks for its own row only');
    assert.equal(await backendStillDry('codex', { claimTrial: true }), false);
    assert.ok(lists > 0, 'codex still looks at its pool');
    sideline('chatgpt-plan', 1_000);
    assert.equal(await backendStillDry('codex', { claimTrial: true }), true, 'and a pool member\'s hold still refuses it');
  } finally {
    dbApi.listBackendCooldowns = real;
    for (const b of ['claude', 'codex', 'chatgpt-plan']) dbApi.clearBackendCooldown(b);
    setUsageProbeForTest(null);
  }
});
