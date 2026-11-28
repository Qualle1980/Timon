/**
 * P14 S2: the seed and the boundary rule (`turn-context.ts`). Each test names the wrong variant
 * it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { SessionDriver, SessionSeed } from '../backends/types.js';
import type { Plan } from '../general/types.js';

const { db, dbApi } = await import('../db.js');
const {
  buildSessionSeed, planTransitionInTurn, rebaseDue, renderPlans, renderSeedText, seedOnStart, tailBytes,
} = await import('./turn-context.js');

const due = (over: Partial<Parameters<typeof rebaseDue>[0]> = {}) => rebaseDue({
  ended: { kind: 'person', state: 'answered' }, planTransitionInTurn: false, lastRebasableBytes: 500, lastSeedBytes: null,
  turnsSinceRebase: null, minTurns: 8, budgetBytes: 10_000, thresholdBytes: 100, retryPending: false, ...over,
});

test('rebaseDue: only after a committed turn over the threshold (wrong: on retries, aborts, maintenance acks, or every turn)', () => {
  assert.equal(due(), true, 'answered person turn over the threshold');
  assert.equal(due({ lastRebasableBytes: 100 }), false, 'at the threshold');
  assert.equal(due({ lastRebasableBytes: null }), false, 'no request measured');
  assert.equal(due({ retryPending: true }), false, 'a Timon replay is owed');
  for (const state of ['cancelled', 'failed', 'uncertain', 'merged', 'delivered']) {
    assert.equal(due({ ended: { kind: 'person', state } }), false, state);
  }
  assert.equal(due({ ended: null }), false, 'no turn ended here');
  assert.equal(due({ ended: { kind: 'system', state: 'answered' } }), false, 'a maintenance ack: no plan transition in its turn');
  assert.equal(due({ ended: { kind: 'system', state: 'answered' }, planTransitionInTurn: true }), true, 'a plan transition persisted in that turn');
  assert.equal(due({ ended: { kind: 'system', state: 'cancelled' }, planTransitionInTurn: true }), false, 'plan transition in an aborted turn');
});

test('rebaseDue: hysteresis after a rebase (wrong: the seed alone passes the threshold again and every turn rebases)', () => {
  // Pilot: threshold below seed + one turn, each request after the rebase passed it again.
  assert.equal(due({ thresholdBytes: 100, lastSeedBytes: 90, lastRebasableBytes: 120 }), false, 'grew less than half the threshold beyond the seed');
  assert.equal(due({ thresholdBytes: 100, lastSeedBytes: 90, lastRebasableBytes: 140 }), true, 'grew half the threshold beyond the seed');
  assert.equal(due({ thresholdBytes: 100, lastSeedBytes: 10, lastRebasableBytes: 100 }), false, 'still at the threshold');
});

test('rebaseDue: at least minTurns answered turns on one seed, unless past the hard budget (wrong: a rebase as soon as the size allows, cache lost each time)', () => {
  const after = { lastSeedBytes: 10, lastRebasableBytes: 500 };
  assert.equal(due({ ...after, turnsSinceRebase: 7 }), false, 'seven turns on the seed');
  assert.equal(due({ ...after, turnsSinceRebase: 8 }), true, 'eight turns');
  assert.equal(due({ ...after, turnsSinceRebase: 1, budgetBytes: 400 }), true, 'past the hard budget');
  assert.equal(due({ turnsSinceRebase: null }), true, 'the first rebase of a session waits for no turn count');
});

test('rebaseMinTurns: default 8 (wrong: no gap setting)', async () => {
  const { rebaseMinTurns } = await import('./turn-context.js');
  assert.equal(rebaseMinTurns(), 8);
});

test('rebaseThresholdBytes: a value below the setting minimum reads as the minimum (wrong: env/config bypass min, threshold 1 rebases every turn)', async () => {
  const { resolve, invalidateSettingsCache } = await import('../settings.js');
  const { rebaseThresholdBytes, CONTEXT_THRESHOLD_SETTING } = await import('./turn-context.js');
  const min = resolve(CONTEXT_THRESHOLD_SETTING)!.def.min!;
  assert.ok(min * 4 > 48 * 1024, `the minimum (${min} tokens) lies above the largest seed`);
  process.env[CONTEXT_THRESHOLD_SETTING] = '1';
  invalidateSettingsCache();
  try {
    assert.equal(rebaseThresholdBytes(), min * 4);
  } finally {
    delete process.env[CONTEXT_THRESHOLD_SETTING];
    invalidateSettingsCache();
  }
  assert.equal(rebaseThresholdBytes(), 60_000 * 4, 'the default');
});

test('planTransitionInTurn: only a transition persisted inside the turn counts (wrong: any newer transition, as for a later maintenance ack)', () => {
  const g = `g-${randomUUID()}`;
  const plan = `p-${randomUUID()}`;
  db.prepare(`INSERT INTO general_plans (id, general_id, goal, state, version, scope, scope_digest, created_at, updated_at)
    VALUES (?, ?, 'goal', 'draft', 1, '{}', 'd', 1, 1)`).run(plan, g);
  db.prepare(`INSERT INTO general_plan_transitions (plan_id, plan_version, from_state, to_state, actor_kind, actor_id, reason, at)
    VALUES (?, 1, NULL, 'draft', 'general', NULL, NULL, 1000)`).run(plan);
  assert.equal(planTransitionInTurn(g, 900, 1100), true, 'inside');
  assert.equal(planTransitionInTurn(g, 1001, 5000), false, 'before the turn began');
  assert.equal(planTransitionInTurn(g, 500, 999), false, 'after the turn ended');
  assert.equal(planTransitionInTurn('g-other', 0, 5000), false, 'another General');
});

test('tailBytes keeps the end within the byte budget and never starts in a surrogate pair (wrong: char count, split pair)', () => {
  assert.equal(tailBytes('abc', 10), 'abc');
  const text = `head ${'é'.repeat(50)}😀tail`; // french-ok: multi-byte UTF-8 and emoji for byte-budget tail
  const out = tailBytes(text, 20);
  assert.ok(Buffer.byteLength(out, 'utf8') <= 20);
  assert.ok(text.endsWith(out));
  const pair = tailBytes(`x${'😀'.repeat(10)}`, 9);
  const first = pair.charCodeAt(0);
  assert.equal(first >= 0xdc00 && first <= 0xdfff, false);
});

const plan = (id: string, steps: number): Plan => ({
  id, generalId: 'g', goal: `goal of ${id}`, state: 'approved', version: 2, evidenceSetId: null,
  scope: {} as Plan['scope'], scopeDigest: 'd', blockedReason: null, followsPlanId: null,
  steps: Array.from({ length: steps }, (_, i) => ({
    id: `s${i}`, title: `step ${i}`, kind: 'code', repo: null, repoPath: null, targetBranch: null, baseSha: null, paths: [],
    agentName: null, acceptance: 'acceptance text', dependsOn: [], userOverride: null, taskId: i === 0 ? 'task-1' : null,
  })) as unknown as Plan['steps'],
});

test('renderPlans states goal, state, version and steps, newest first, within its cap (wrong: unbounded, or the newest dropped)', () => {
  const text = renderPlans([plan('p-new', 2), plan('p-old', 2)]);
  assert.match(text, /^- Plan p-new v2 — approved: goal of p-new\n {2}1\. step 0 \[code\] task task-1\n {2}2\. step 1 \[code\] task —/);
  const capped = renderPlans([plan('p-new', 1), plan('p-old', 400)], 300);
  assert.ok(Buffer.byteLength(capped, 'utf8') <= 300);
  assert.match(capped, /p-new/);
});

test('renderPlans caps one multibyte heading in UTF-8 bytes and never splits a pair (wrong: UTF-16 slice, ~3 bytes per unit)', () => {
  const cjk = { ...plan('p-cjk', 0), goal: '漢'.repeat(3_000) };
  const out = renderPlans([cjk]);
  assert.ok(Buffer.byteLength(out, 'utf8') <= 8 * 1024, String(Buffer.byteLength(out, 'utf8')));
  const emoji = renderPlans([{ ...plan('p-emo', 0), goal: '😀'.repeat(100) }], 41);
  assert.ok(Buffer.byteLength(emoji, 'utf8') <= 41);
  const last = emoji.charCodeAt(emoji.length - 1);
  assert.equal(last >= 0xd800 && last <= 0xdbff, false, 'no lone high surrogate at the end');
});

test('renderSeedText is deterministic and names the cutoff (wrong: a date or counter in the seed)', () => {
  const a = renderSeedText({ throughEventId: 9, plans: 'P', recent: 'R' });
  assert.equal(a, renderSeedText({ throughEventId: 9, plans: 'P', recent: 'R' }));
  assert.match(a, /through event 9\./);
  assert.match(a, /## Plans[^\n]*\nP\n\n## Recent conversation \(latest part\)\nR$/);
  assert.doesNotMatch(renderSeedText({ throughEventId: 1, plans: '', recent: '' }), /## /);
});

test('buildSessionSeed stops at the cutoff: the input after it is not in the seed (wrong: the new message twice)', async () => {
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'seed-tester', 'seed test');
  dbApi.insertEvent(missionId, 'user', { type: 'user', message: { role: 'user', content: 'committed question' } });
  const answer = dbApi.insertEvent(missionId, 'assistant', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'committed answer' }] } });
  dbApi.insertEvent(missionId, 'user', { type: 'user', message: { role: 'user', content: 'the next message' } });
  const { seed, text } = await buildSessionSeed(missionId, answer.id);
  assert.equal(seed.throughEventId, answer.id);
  assert.deepEqual(seed.items, [{ role: 'user', content: text }]);
  assert.match(text, /committed question[\s\S]*committed answer/);
  assert.doesNotMatch(text, /the next message/);
});

function fakeDriver(rebase?: (seed: SessionSeed) => Promise<boolean>) {
  const prompts: string[] = [];
  const driver: SessionDriver = {
    info: null,
    async start() { return { sessionId: 's', capabilities: { loadSession: false, resume: false, mcp: false, image: false }, resumed: false }; },
    async prompt(text) { prompts.push(text); return { stopReason: 'end_turn' }; },
    async cancel() {},
    close() {},
    ...(rebase ? { rebase } : {}),
  };
  return { driver, prompts };
}
const SEED: SessionSeed = { items: [{ role: 'user', content: 'seed' }], throughEventId: 3 };

test('seedOnStart rebases after the handshake, then sends the message; without rebase the fallback once (wrong: seed lost, or sent twice)', async () => {
  const seen: SessionSeed[] = [];
  const withRebase = fakeDriver(async (s) => { seen.push(s); return true; });
  const a = seedOnStart(withRebase.driver, SEED, 'FALLBACK');
  await a.start();
  await a.prompt('msg');
  assert.deepEqual([seen, withRebase.prompts], [[SEED], ['msg']]);
  assert.equal(typeof a.rebase, 'function');

  const without = fakeDriver();
  const b = seedOnStart(without.driver, SEED, 'FALLBACK');
  await b.start();
  await b.prompt('msg');
  await b.prompt('later');
  assert.deepEqual(without.prompts, ['FALLBACK', 'later']);
  assert.equal(b.rebase, undefined);

  const refusing = seedOnStart(fakeDriver(async () => false).driver, SEED, 'FALLBACK');
  await assert.rejects(refusing.start(), /could not take the context/);
});
