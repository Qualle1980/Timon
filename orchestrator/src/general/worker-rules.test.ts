/**
 * §9 Nr. 3 (rule table R0-R7), Nr. 4 (review choice), 5g (overrideSource, quotaState) — Kap. 5.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AccountUsage } from '../backends/types.js';
import type { ProducerRun, QuotaReading, QuotaState, ReviewRoute, WorkerChoice } from './types.js';
import {
  RULES,
  checkFinalRoute,
  chooseWorker,
  overrideSource,
  quotaState,
  type ChooseContext,
  type ChooseResult,
  type FinalRouteContext,
} from './worker-rules.js';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const FUTURE = '2026-11-27T18:00:00Z';
const LATER = '2026-11-28T06:00:00Z';
const PAST = '2026-11-27T06:00:00Z';
const MIN = 60_000;

function reading(backend: string, state: QuotaState, resetsAt: string | null = null): QuotaReading {
  return { backend, accountId: null, state, maxUtilization: null, window: null, resetsAt, observedAt: NOW };
}

/** Family by backend name; `mystery` has no known vendor. */
const FAMILY: Record<string, string | null> = { claude: 'anthropic', grok: 'xai', codex: 'openai', chatgpt: 'openai', mystery: null };

/** Stand-in for P15 independentReviewRoute: keeps the planned backend when its family is free. */
function fakeReviewRoute(b: string, m: string | null, producers: readonly ProducerRun[]): ReviewRoute {
  const unknown = producers.filter((p) => (FAMILY[p.backend] ?? null) === null);
  if (unknown.length > 0) return { ok: false, reason: 'builder vendor unknown', builders: unknown[0]!.backend, cause: 'unknown' };
  const taken = new Set(producers.map((p) => FAMILY[p.backend]));
  const own = FAMILY[b] ?? null;
  if (own !== null && !taken.has(own)) return { ok: true, backend: b, model: m, switched: false };
  return { ok: true, backend: 'grok', model: null, switched: true };
}

function ctx(over: Partial<ChooseContext> & { states?: Record<string, QuotaReading> } = {}): ChooseContext {
  const states = over.states ?? {};
  return {
    priority: 2,
    userOverride: null,
    candidates: ['claude', 'grok'],
    quota: (b) => states[b] ?? reading(b, 'open'),
    usable: () => true,
    allowedFor: () => true,
    reviewRoute: fakeReviewRoute,
    incidents: () => 0,
    ...over,
  };
}

function choice(r: ChooseResult): WorkerChoice {
  assert.ok('backend' in r, `expected a worker choice, got ${JSON.stringify(r)}`);
  return r;
}

function waits(r: ChooseResult): { wait: string; until: string | null; rule: string } {
  assert.ok('wait' in r, `expected wait, got ${JSON.stringify(r)}`);
  return r;
}

// --- RULES as data ---

test('RULES lists R0-R7 in order as data', () => {
  // Catches: rules hard-coded without the data table, or rows reordered (first match wins).
  assert.deepEqual(RULES.map((r) => r.id), ['R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7']);
});

// --- R0 ---

test('R0: answer/lookup -> no worker, no task', () => {
  // Catches: a question or count spawning a builder (VISION-005).
  for (const kind of ['answer', 'lookup'] as const) {
    const r = chooseWorker({ kind }, ctx({ userOverride: { backend: 'claude', model: null } }));
    assert.ok('none' in r && r.none === true && r.rule === 'R0');
  }
});

// --- R1 ---

test('R1: person override wins over the rule table', () => {
  // Catches: the rule table overriding the person's explicit choice.
  const r = choice(chooseWorker({ kind: 'code' }, ctx({ userOverride: { backend: 'grok', model: 'grok-4' } })));
  assert.equal(r.backend, 'grok');
  assert.equal(r.model, 'grok-4');
  assert.equal(r.rule, 'R1');
  assert.equal(r.source, 'user');
});

test('R1: override on reserve or unknown keeps the override with a hint, even at priority 2', () => {
  // Catches: the reserve/priority gate dropping a person's choice, or no hint shown.
  for (const st of ['reserve', 'unknown'] as const) {
    const r = choice(
      chooseWorker({ kind: 'code' }, ctx({ userOverride: { backend: 'grok', model: null }, states: { grok: reading('grok', st) } })),
    );
    assert.equal(r.backend, 'grok');
    assert.equal(r.rule, 'R1');
    assert.match(r.reason, new RegExp(st));
  }
});

test('R1: override dry -> redirected through the rule table, no longer a person choice', () => {
  // Catches: a dry override being started anyway, or the redirect still labelled as the person's.
  const r = choice(
    chooseWorker({ kind: 'code' }, ctx({ userOverride: { backend: 'grok', model: null }, states: { grok: reading('grok', 'dry', FUTURE) } })),
  );
  assert.equal(r.backend, 'claude');
  assert.equal(r.source, 'general');
  assert.match(r.reason, /R1/);
});

test('R1: review override of the builder family -> hold for the person, never silently switched', () => {
  // Catches: a person override letting Claude review Claude, or silently moving the review to Grok.
  const r = waits(
    chooseWorker(
      { kind: 'review' },
      ctx({ userOverride: { backend: 'claude', model: null }, candidates: ['claude', 'grok'], producers: [{ backend: 'claude', model: null }] }),
    ),
  );
  assert.equal(r.rule, 'R1');
  assert.match(r.wait, /person's choice not usable/);
});

test('R1: person chose Claude, Claude signed out -> hold with R1, never Grok', () => {
  // Catches: a non-dry unusable override silently redirected to another provider.
  const r = chooseWorker({ kind: 'code' }, ctx({ userOverride: { backend: 'claude', model: null }, usable: (b) => b !== 'claude' }));
  const w = waits(r);
  assert.equal(w.rule, 'R1');
  assert.match(w.wait, /person's choice not usable: .*claude/);
  assert.ok(!('backend' in r));
});

test('R1: person override not allowed for the kind -> hold with R1', () => {
  // Catches: a policy-forbidden override silently replaced by the table.
  const w = waits(
    chooseWorker({ kind: 'code' }, ctx({ userOverride: { backend: 'chatgpt', model: null }, allowedFor: (b) => b !== 'chatgpt' })),
  );
  assert.equal(w.rule, 'R1');
  assert.match(w.wait, /person's choice not usable: .*not allowed/);
});

// --- R2 / Nr. 4 review choice ---

test('R2 / Nr. 4: builder Claude -> review never on the Claude family', () => {
  // Catches: the first candidate (Claude) being picked for its own code.
  const r = choice(chooseWorker({ kind: 'review' }, ctx({ candidates: ['claude', 'grok'], producers: [{ backend: 'claude', model: 'opus' }] })));
  assert.equal(r.backend, 'grok');
  assert.equal(r.rule, 'R2');
  assert.equal(r.independent, true);
});

test('Nr. 4: builder of unknown family -> wait (P15 reason passed through)', () => {
  // Catches: an unprovable review being run on any provider instead of waiting.
  const r = waits(chooseWorker({ kind: 'review' }, ctx({ producers: [{ backend: 'mystery', model: null }] })));
  assert.equal(r.rule, 'R6');
  assert.match(r.wait, /builder vendor unknown/);
});

test('R2: review without producer evidence -> wait (fail closed)', () => {
  // Catches: a research/doc review without listTurnUsage evidence counted as independent.
  const r = waits(chooseWorker({ kind: 'review' }, ctx({ producers: null })));
  assert.equal(r.rule, 'R6');
});

test('R2: research review with empty producer evidence ([]) -> wait, never independent', () => {
  // Catches: producers [] passing as "no builders", so Claude reviews its own research as independent.
  const r = chooseWorker({ kind: 'review' }, ctx({ candidates: ['claude', 'grok'], producers: [] }));
  const w = waits(r);
  assert.equal(w.rule, 'R6');
  assert.match(w.wait, /producer evidence/);
  // Also with a person override: missing evidence wins, nothing runs.
  assert.ok('wait' in chooseWorker({ kind: 'review' }, ctx({ userOverride: { backend: 'claude', model: null }, producers: [] })));
});

test('R2: only same-family candidates left -> wait, never same family', () => {
  // Catches: falling back to the builder family when the independent one is dry.
  const r = waits(
    chooseWorker(
      { kind: 'review' },
      ctx({ producers: [{ backend: 'claude', model: null }], states: { grok: reading('grok', 'dry', FUTURE) } }),
    ),
  );
  assert.equal(r.rule, 'R6');
});

// --- R3 ---

test('R3: code -> first admissible builder by quota order', () => {
  // Catches: candidate order winning over quota (open must beat tight).
  const r = choice(chooseWorker({ kind: 'code' }, ctx({ states: { claude: reading('claude', 'tight'), grok: reading('grok', 'open') } })));
  assert.equal(r.backend, 'grok');
  assert.equal(r.rule, 'R3');
  assert.equal(r.source, 'general');
  assert.equal(r.independent, null);
});

test('R3: code never on a backend not allowed for code (ChatGPT plan)', () => {
  // Catches: allowedFor ignored, so the ChatGPT plan builds code.
  const r = choice(
    chooseWorker(
      { kind: 'code' },
      ctx({ candidates: ['chatgpt', 'claude'], allowedFor: (b, k) => !(b === 'chatgpt' && k === 'code') }),
    ),
  );
  assert.equal(r.backend, 'claude');
});

test('R3: not usable (signed out) candidate drops out', () => {
  // Catches: a signed-out account treated as unknown and kept.
  const r = choice(chooseWorker({ kind: 'code' }, ctx({ usable: (b) => b !== 'claude' })));
  assert.equal(r.backend, 'grok');
});

test('unknown is never treated as open with 0 %: ranks behind tight', () => {
  // Catches: missing gauges read as 0 % utilisation and preferred.
  const r = choice(chooseWorker({ kind: 'code' }, ctx({ states: { claude: reading('claude', 'unknown'), grok: reading('grok', 'tight') } })));
  assert.equal(r.backend, 'grok');
});

test('unknown ranks ahead of reserve (priority 1)', () => {
  // Catches: reserve ranked before unknown, burning the last reserve.
  const r = choice(
    chooseWorker({ kind: 'code' }, ctx({ priority: 1, states: { claude: reading('claude', 'reserve'), grok: reading('grok', 'unknown') } })),
  );
  assert.equal(r.backend, 'grok');
});

test('reserve only for priority 1', () => {
  // Catches: reserve quota being spent on ordinary priority work.
  const states = { claude: reading('claude', 'reserve', FUTURE), grok: reading('grok', 'dry', LATER) };
  waits(chooseWorker({ kind: 'code' }, ctx({ priority: 2, states })));
  const r = choice(chooseWorker({ kind: 'code' }, ctx({ priority: 1, states })));
  assert.equal(r.backend, 'claude');
});

test('all candidates unknown -> the first runs, with a hint', () => {
  // Catches: everything stalling when no gauge exists, or no hint in the plan.
  const r = choice(chooseWorker({ kind: 'code' }, ctx({ states: { claude: reading('claude', 'unknown'), grok: reading('grok', 'unknown') } })));
  assert.equal(r.backend, 'claude');
  assert.match(r.reason, /all candidates unknown/);
});

// --- R4 ---

test('R4: research/doc may use the ChatGPT plan', () => {
  // Catches: the ChatGPT plan excluded from research/doc (decision 6).
  for (const kind of ['research', 'doc'] as const) {
    const r = choice(
      chooseWorker(
        { kind },
        ctx({ candidates: ['chatgpt', 'claude'], allowedFor: (b, k) => !(b === 'chatgpt' && k === 'code') }),
      ),
    );
    assert.equal(r.backend, 'chatgpt');
    assert.equal(r.rule, 'R4');
  }
});

// --- R5 ---

test('R5: chore keeps its normal agent backend', () => {
  // Catches: chores being re-routed by quota order like builders.
  const r = choice(chooseWorker({ kind: 'chore' }, ctx({ states: { claude: reading('claude', 'tight'), grok: reading('grok', 'open') } })));
  assert.equal(r.backend, 'claude');
  assert.equal(r.rule, 'R5');
});

test('R5: chore/merge on dry -> wait instead of another provider', () => {
  // Catches: a merge being moved to another provider when its own is dry.
  for (const kind of ['chore', 'merge'] as const) {
    const r = waits(chooseWorker({ kind }, ctx({ states: { claude: reading('claude', 'dry', FUTURE) } })));
    assert.equal(r.rule, 'R5');
    assert.equal(r.until, FUTURE);
  }
});

// --- R6 ---

test('R6: all candidates dry -> wait with the earliest reset time', () => {
  // Catches: BLOCKED instead of waiting, or a missing/late reset time on the card.
  const r = waits(
    chooseWorker({ kind: 'code' }, ctx({ states: { claude: reading('claude', 'dry', LATER), grok: reading('grok', 'dry', FUTURE) } })),
  );
  assert.equal(r.rule, 'R6');
  assert.equal(r.until, FUTURE);
  assert.match(r.wait, new RegExp(FUTURE));
});

test('R6: no admissible candidate at all -> wait without reset', () => {
  // Catches: an empty candidate list throwing or picking undefined.
  const r = waits(chooseWorker({ kind: 'code' }, ctx({ candidates: [] })));
  assert.equal(r.rule, 'R6');
  assert.equal(r.until, null);
});

// --- R7 ---

test('R7: open GA-1 incident sorts one tier back, not blocked', () => {
  // Catches: incidents ignored (open+incident still first) or the provider blocked outright.
  const states = { claude: reading('claude', 'open'), grok: reading('grok', 'tight') };
  const behind = choice(chooseWorker({ kind: 'code' }, ctx({ states, incidents: (b) => (b === 'claude' ? 1 : 0) })));
  assert.equal(behind.backend, 'grok');
  const only = choice(chooseWorker({ kind: 'code' }, ctx({ candidates: ['claude'], incidents: () => 2 })));
  assert.equal(only.backend, 'claude');
});

test('R7: incident moves only one tier (open+incident still beats unknown)', () => {
  // Catches: an incident pushing the provider to the very end.
  const states = { claude: reading('claude', 'open'), grok: reading('grok', 'unknown') };
  const r = choice(chooseWorker({ kind: 'code' }, ctx({ states, incidents: (b) => (b === 'claude' ? 1 : 0) })));
  assert.equal(r.backend, 'claude');
});

// --- checkFinalRoute (Kap. 5 final check) ---

function finalCtx(over: Partial<FinalRouteContext> = {}): FinalRouteContext {
  return {
    kind: 'code',
    priority: 2,
    source: 'general',
    quota: (b) => reading(b, 'open'),
    usable: () => true,
    allowedFor: () => true,
    accountAllowed: () => true,
    reviewRoute: fakeReviewRoute,
    producers: null,
    agentCwd: 'D:/repo',
    repoPath: 'D:/repo',
    ...over,
  };
}

test('checkFinalRoute: admissible final route passes', () => {
  // Catches: a final check that rejects valid routes.
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx()), { ok: true });
});

test('checkFinalRoute: kind not allowed / account denied / unusable / dry each refuse', () => {
  // Catches: a redirect (quota or P15) landing on a route the policy forbids.
  const f = { backend: 'chatgpt', model: null };
  assert.deepEqual(checkFinalRoute(f, finalCtx({ allowedFor: () => false })), { ok: false, reason: 'kind_not_allowed' });
  assert.deepEqual(checkFinalRoute(f, finalCtx({ accountAllowed: () => false })), { ok: false, reason: 'account_denied' });
  assert.deepEqual(checkFinalRoute(f, finalCtx({ usable: () => false })), { ok: false, reason: 'not_usable' });
  assert.deepEqual(checkFinalRoute(f, finalCtx({ quota: (b) => reading(b, 'dry') })), { ok: false, reason: 'no_quota' });
});

test('checkFinalRoute: reserve refused below priority 1 unless the person chose it', () => {
  // Catches: the final check spending reserve on ordinary work, or overruling a person on reserve.
  const q = (b: string) => reading(b, 'reserve');
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx({ quota: q })), { ok: false, reason: 'reserve_priority_only' });
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx({ quota: q, priority: 1 })), { ok: true });
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx({ quota: q, source: 'user' })), { ok: true });
});

test('checkFinalRoute: code task whose agent cwd differs from repoPath -> repo_agent_mismatch', () => {
  // Catches: a worktree built in another repo than the one the plan checked.
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx({ agentCwd: 'D:/other' })), {
    ok: false,
    reason: 'repo_agent_mismatch',
  });
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx({ repoPath: null })), {
    ok: false,
    reason: 'repo_agent_mismatch',
  });
});

test('checkFinalRoute: review on the builder family or without evidence refuses', () => {
  // Catches: a P15 redirect after the choice putting the review back on the builder family.
  const producers = [{ backend: 'claude', model: null }];
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx({ kind: 'review', producers })), {
    ok: false,
    reason: 'review_not_independent',
  });
  assert.deepEqual(checkFinalRoute({ backend: 'grok', model: null }, finalCtx({ kind: 'review', producers })), { ok: true });
  assert.deepEqual(checkFinalRoute({ backend: 'grok', model: null }, finalCtx({ kind: 'review', producers: null })), {
    ok: false,
    reason: 'review_no_producer_evidence',
  });
});

test('checkFinalRoute: review with empty producer evidence ([]) refuses', () => {
  // Catches: [] treated as "no builders" instead of missing evidence (fail open).
  assert.deepEqual(checkFinalRoute({ backend: 'claude', model: null }, finalCtx({ kind: 'review', producers: [] })), {
    ok: false,
    reason: 'review_no_producer_evidence',
  });
});

// --- 5g overrideSource ---

test('5g overrideSource: override equal to the recording -> user', () => {
  // Catches: a recorded person choice not winning (R1 lost).
  assert.equal(overrideSource({ backend: 'grok', model: 'grok-4' }, { backend: 'grok', model: 'grok-4' }), 'user');
});

test('5g overrideSource: overload-set override without recording -> general (system), not user', () => {
  // Catches: the daemon's own setTaskLlm fallback being treated as a person choice.
  assert.equal(overrideSource({ backend: 'grok', model: null }, null), 'general');
  assert.equal(overrideSource({ backend: 'grok', model: null }, { backend: 'claude', model: null }), 'general');
  assert.equal(overrideSource({ backend: 'grok', model: 'a' }, { backend: 'grok', model: 'b' }), 'general');
  assert.equal(overrideSource(null, null), 'general');
});

// --- 5g / Nr. 3 quotaState ---

function usage(windows: AccountUsage['windows']): AccountUsage {
  return { windows, extra: null };
}

test('5g quotaState: signed out -> not usable (not unknown)', () => {
  // Catches: a signed-out account kept as admissible unknown.
  const q = quotaState(usage({ five_hour: { utilization: 10, resets_at: FUTURE } }), NOW, NOW, false, false);
  assert.equal(q.usable, false);
});

test('5g quotaState: signed in without gauge -> unknown, usable', () => {
  // Catches: a missing gauge read as 0 % / open, or as unusable.
  const q = quotaState(null, NOW, NOW, false, true);
  assert.ok(q.usable);
  assert.equal(q.state, 'unknown');
});

test('quotaState thresholds 70/90/100 on the fullest future window', () => {
  // Catches: off-by-one at the 70/90/100 boundaries or reading only one named window.
  const at = (u: number) => {
    const q = quotaState(usage({ a: { utilization: 5, resets_at: FUTURE }, weekly_x: { utilization: u, resets_at: LATER } }), NOW, NOW, false, true);
    assert.ok(q.usable);
    return q.state;
  };
  assert.equal(at(69.9), 'open');
  assert.equal(at(70), 'tight');
  assert.equal(at(89.9), 'tight');
  assert.equal(at(90), 'reserve');
  assert.equal(at(99.9), 'reserve');
  assert.equal(at(100), 'dry');
  const q = quotaState(usage({ a: { utilization: 5, resets_at: FUTURE }, weekly_x: { utilization: 95, resets_at: LATER } }), NOW, NOW, false, true);
  assert.ok(q.usable);
  assert.equal(q.window, 'weekly_x');
  assert.equal(q.maxUtilization, 95);
  assert.equal(q.resetsAt, LATER);
});

test('quotaState: window with reset in the past is ignored', () => {
  // Catches: a 100 % window that already reset keeping the account dry.
  const q = quotaState(usage({ a: { utilization: 100, resets_at: PAST }, b: { utilization: 20, resets_at: FUTURE } }), NOW, NOW, false, true);
  assert.ok(q.usable);
  assert.equal(q.state, 'open');
});

test('quotaState: cooldown active -> dry', () => {
  // Catches: isBackendCoolingDown ignored when the gauge looks fine.
  const q = quotaState(usage({ a: { utilization: 10, resets_at: FUTURE } }), NOW, NOW, true, true);
  assert.ok(q.usable);
  assert.equal(q.state, 'dry');
});

test('quotaState: no observedAt or older than 15 min -> unknown', () => {
  // Catches: a stale or untimed reading trusted as current.
  const u = usage({ a: { utilization: 10, resets_at: FUTURE } });
  const none = quotaState(u, null, NOW, false, true);
  assert.ok(none.usable);
  assert.equal(none.state, 'unknown');
  const old = quotaState(u, NOW - 15 * MIN - 1, NOW, false, true);
  assert.ok(old.usable);
  assert.equal(old.state, 'unknown');
  const edge = quotaState(u, NOW - 15 * MIN, NOW, false, true);
  assert.ok(edge.usable);
  assert.equal(edge.state, 'open');
});

test('quotaState: missing windows (empty, all null, all past) -> unknown', () => {
  // Catches: no window being read as 0 % utilisation.
  for (const w of [{}, { a: null }, { a: { utilization: 50, resets_at: PAST } }] as AccountUsage['windows'][]) {
    const q = quotaState(usage(w), NOW, NOW, false, true);
    assert.ok(q.usable);
    assert.equal(q.state, 'unknown');
    assert.equal(q.maxUtilization, null);
  }
});
