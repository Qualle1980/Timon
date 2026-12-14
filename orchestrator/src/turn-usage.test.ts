/** Usage per turn: unknown is never zero, and a total is never read as a turn. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'timon-turn-usage-'));
process.env.TIMON_HOME = home;
// No provider CLI on PATH for this file.
process.env.PATH = join(home, 'empty-bin');
writeFileSync(join(home, 'timon.config.json'), JSON.stringify({ agents: {} }));

const { turnUsageOf, initTurnUsage, threadTokenTotalsOf } = await import('./turn-usage.js');
const { resultSuccessEvent, resultErrorEvent } = await import('./backends/codecs/events.js');
const { quotaAnswerKind } = await import('./rate-limit.js');
const { db, dbApi } = await import('./db.js');
const { mapCodexEvent } = await import('../official-providers/provider-codex/lib/events.js');

const TURN = { cost: 'turn', tokens: 'turn' };
const PROCESS = { cost: 'process', tokens: 'turn' };
const result = (cost: number | null, counters: unknown = TURN, extra: Record<string, unknown> = {}) => ({
  type: 'result', subtype: 'success', is_error: false, usage_counters: counters,
  ...(cost !== null ? { total_cost_usd: cost } : {}),
  usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
  ...extra,
});
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

function mission(): string {
  const id = randomUUID();
  dbApi.createMission(id, 'timon.main', 'usage probe');
  return id;
}

/** What `processEvent` does with a `result`. `proc` is the running process. */
function turn(id: string, payload: Record<string, unknown>, proc: { cost?: number | null } = {}, key?: string, backend = 'acme') {
  const usage = turnUsageOf(payload, { processCost: proc.cost, earlierCost: proc.cost === undefined ? dbApi.lastReportedCost(id, backend) : null });
  proc.cost = usage.reported_cost_usd;
  const ev = dbApi.insertEvent(id, 'result', payload);
  const write = { missionId: id, turnKey: key ?? `event:${ev.id}`, eventId: ev.id, ts: ev.timestamp, backend, requestedModel: 'asked', usage, replayed: payload.timon_retry !== undefined };
  dbApi.recordTurnUsage(write);
  return write;
}

const total = (input: number, output: number, cached: number) => ({
  input_tokens: input, output_tokens: output, cached_input_tokens: cached,
});

function codexReport(
  missionId: string, usage: Record<string, unknown>, fresh = false,
  { threadId = 'thread', backend = 'codex', api = dbApi } = {},
) {
  const [event] = mapCodexEvent({ type: 'turn.completed', usage });
  const payload = event!.payload;
  const totals = threadTokenTotalsOf(payload);
  assert.ok(totals);
  const saved = api.insertThreadUsageResult({
    missionId, backend, payload, thread: { id: threadId, fresh }, totals, seen: { earlierCost: null },
  });
  const { input_tokens, output_tokens, cached_read_tokens } = saved.payload.timon_turn_usage;
  return [input_tokens, output_tokens, cached_read_tokens];
}

test('upgrading P10 keeps old usage and a resumed Codex report seeds an unknown turn', () => {
  const id = mission();
  turn(id, { type: 'result', usage: { input_tokens: 10_000, output_tokens: 100 } }, {}, undefined, 'codex');
  db.exec('DROP TABLE thread_token_totals; ALTER TABLE turn_usage DROP COLUMN thread_tokens;');
  initTurnUsage(db);
  initTurnUsage(db);
  assert.equal(dbApi.listTurnUsage(id).length, 1);
  assert.deepEqual(codexReport(id, total(15_000, 150, 2_000)), [null, null, null]);
  assert.equal(dbApi.getMission(id)!.tokens_in, 10_000);
  assert.deepEqual(codexReport(id, total(20_000, 200, 2_500)), [5_000, 50, 500]);
  const row = dbApi.getMission(id)!;
  assert.deepEqual([row.tokens_in, row.tokens_out], [15_000, 150]);
});

test('a lower Codex total is unknown for that field and becomes its new base', () => {
  const id = mission();
  assert.deepEqual(codexReport(id, total(10_000, 100, 2_000), true), [10_000, 100, 2_000]);
  assert.deepEqual(codexReport(id, total(4_000, 110, 1_000)), [null, 10, null]);
  assert.deepEqual(codexReport(id, total(7_000, 140, 1_500)), [3_000, 30, 500]);
  assert.equal(dbApi.getMission(id)!.tokens_in, 13_000);
});

test('missing and invalid Codex fields leave the last valid totals intact', () => {
  const id = mission();
  assert.deepEqual(codexReport(id, { output_tokens: 100, cached_input_tokens: 2_000 }, true), [null, 100, 2_000]);
  assert.deepEqual(codexReport(id, total(10_000, 120, 2_250)), [null, 20, 250]);
  assert.deepEqual(codexReport(id, { output_tokens: -1, cached_input_tokens: 2_500.5 }), [null, null, null]);
  assert.deepEqual(codexReport(id, total(11_000, 125, 2_500)), [1_000, 5, 250]);
});

test('Codex baselines follow the backend instance and thread through mission switches', () => {
  const id = mission();
  codexReport(id, total(10_000, 100, 2_000), true);
  turn(id, result(0.1), {}, undefined, 'pi');
  assert.deepEqual(codexReport(id, total(12_000, 120, 2_100), false, { backend: 'codex@another' }), [null, null, null]);
  assert.deepEqual(codexReport(id, total(1_000, 10, 100), true, { threadId: 'new-thread' }), [1_000, 10, 100]);
  assert.deepEqual(codexReport(id, total(15_000, 150, 2_500)), [5_000, 50, 500]);
  assert.equal(dbApi.getMission(id)!.tokens_in, 16_010);
});

test('Codex resumes from the database after the writer restarts', async () => {
  const id = mission();
  const open = async () => await import(`./db.js?thread-usage=${randomUUID()}`) as typeof import('./db.js');
  const first = await open();
  try {
    assert.deepEqual(codexReport(id, total(10_000, 100, 2_000), true, { api: first.dbApi }), [10_000, 100, 2_000]);
  } finally {
    first.db.close();
  }
  const restarted = await open();
  try {
    assert.deepEqual(codexReport(id, total(15_000, 150, 2_500), false, { api: restarted.dbApi }), [5_000, 50, 500]);
    assert.deepEqual(restarted.dbApi.listTurnUsage(id).map((r) => r.input_tokens), [10_000, 5_000]);
  } finally {
    restarted.db.close();
  }
});

test('codecs: what was not reported is absent or null, a known zero stays 0', () => {
  const bare = resultSuccessEvent().payload as Record<string, unknown>;
  assert.equal('total_cost_usd' in bare, false);
  assert.equal('usage' in bare, false);
  const some = resultSuccessEvent({ usage: { inputTokens: 5 } }).payload as { usage: Record<string, unknown> };
  assert.deepEqual(some.usage, { input_tokens: 5, output_tokens: null, cache_read_input_tokens: null });
  assert.equal('total_cost_usd' in (resultErrorEvent({ error: 'boom' }).payload as object), false);
  assert.equal((resultSuccessEvent({ totalCostUsd: 0 }).payload as { total_cost_usd: number }).total_cost_usd, 0);
});

test('an unreported output is still read as no answer by the quota detector', () => {
  const p = (output: unknown) => ({ result: 'You have hit your usage limit', usage: { input_tokens: 0, output_tokens: output } });
  assert.equal(quotaAnswerKind(p(null)), quotaAnswerKind(p(0)));
  assert.notEqual(quotaAnswerKind(p(0)), null);
  assert.equal(quotaAnswerKind(p(7)), null);
});

test('a turn: figures, cache columns apart, unknown null, zero 0', () => {
  assert.deepEqual(turnUsageOf(result(0.5)), {
    input_tokens: 10, cached_read_tokens: 3, cache_write_tokens: 2, output_tokens: 4, reasoning_tokens: null,
    cost_usd: 0.5, reported_cost_usd: 0.5, reported_input_tokens: 10, reported_output_tokens: 4, used_model: null, status: 'reported',
  });
  assert.equal(turnUsageOf(result(0)).cost_usd, 0);
  assert.equal(turnUsageOf(result(null)).cost_usd, null);
  assert.equal(turnUsageOf(result(null)).status, 'partial');
  const aborted = turnUsageOf({ type: 'result', subtype: 'cancelled', usage_counters: TURN });
  assert.equal(aborted.status, 'missing');
  assert.equal(aborted.input_tokens, null);
});

test('figures no codec attributed to a turn are not shown as one, the mission keeps its last report', () => {
  const id = mission();
  turn(id, result(0.1, null));
  turn(id, result(0.4, null));
  const rows = dbApi.listTurnUsage(id);
  assert.deepEqual(rows.map((r) => [r.cost_usd, r.input_tokens, r.reported_cost_usd, r.status]), [[null, null, 0.1, 'missing'], [null, null, 0.4, 'missing']]);
  const m = dbApi.getMission(id)!;
  assert.deepEqual([m.total_cost_usd, m.tokens_in, m.tokens_out], [0.4, 10, 4]);
});

test('per turn: the mission total is the sum', () => {
  const id = mission();
  turn(id, result(0.1));
  turn(id, result(0.2));
  const m = dbApi.getMission(id)!;
  near(m.total_cost_usd, 0.3);
  assert.deepEqual([m.tokens_in, m.tokens_out], [20, 8]);
});

test('per process: the difference within a process, a new process below the last amount starts again', () => {
  const id = mission();
  const first = {};
  turn(id, result(0.1, PROCESS), first);
  turn(id, result(0.3, PROCESS), first);
  const second = {};
  turn(id, result(0.05, PROCESS), second);
  turn(id, result(0.5, PROCESS), second);
  const costs = dbApi.listTurnUsage(id).map((r) => r.cost_usd);
  for (const [i, want] of [0.1, 0.2, 0.05, 0.45].entries()) near(costs[i]!, want);
  near(dbApi.getMission(id)!.total_cost_usd, 0.8);
});

test('per process: a new process at or above the last amount may count on, its first turn is unknown', () => {
  const id = mission();
  turn(id, result(0.1, PROCESS), {});
  const second = {};
  turn(id, result(0.4, PROCESS), second);
  turn(id, result(0.5, PROCESS), second);
  const costs = dbApi.listTurnUsage(id).map((r) => r.cost_usd);
  assert.equal(costs[1], null);
  near(costs[2]!, 0.1);
});

test('the same event twice is one row; a later report of the turn completes it', () => {
  const id = mission();
  const write = turn(id, { type: 'result', subtype: 'cancelled', usage_counters: TURN }, {}, 'turn-1');
  dbApi.recordTurnUsage(write);
  dbApi.recordTurnUsage({ ...write, usage: turnUsageOf(result(9)) });
  assert.deepEqual(dbApi.listTurnUsage(id).map((r) => [r.status, r.cost_usd]), [['missing', null]]);
  turn(id, result(0.2), {}, 'turn-1');
  turn(id, { type: 'result', usage_counters: TURN }, {}, 'turn-1');
  assert.deepEqual(dbApi.listTurnUsage(id).map((r) => [r.status, r.cost_usd, r.input_tokens]), [['reported', 0.2, 10]]);
});

test('requested and used model, backend and account, are kept apart', () => {
  const id = mission();
  turn(id, result(0.1, TURN, { modelUsage: { 'real-model': {} } }), {}, undefined, 'acme@acct12');
  turn(id, result(0.1, TURN, { modelUsage: { a: {}, b: {} } }));
  const [one, two] = dbApi.listTurnUsage(id);
  assert.deepEqual([one!.requested_model, one!.used_model, one!.backend, one!.account], ['asked', 'real-model', 'acme', 'acct12']);
  assert.equal(two!.used_model, null);
});

test('several models in a turn: the one that wrote clearly the most answered (L9-5)', () => {
  const id = mission();
  turn(id, result(0.1, TURN, { modelUsage: { 'small-side': { outputTokens: 40 }, 'big-answer': { outputTokens: 900 } } }));
  turn(id, result(0.1, TURN, { modelUsage: { a: { outputTokens: 50 }, b: { outputTokens: 50 } } }));
  const [one, two] = dbApi.listTurnUsage(id);
  assert.equal(one!.used_model, 'big-answer');
  assert.equal(two!.used_model, null);
});

test('month: sums of the known, count of the unknown, only what the viewer sees', () => {
  const id = mission();
  const other = mission();
  db.prepare(`UPDATE missions SET owner_user_id = ? WHERE id = ?`).run('u-own', id);
  db.prepare(`UPDATE missions SET owner_user_id = ? WHERE id = ?`).run('u-other', other);
  turn(id, result(0.5), {}, undefined, 'monthly');
  turn(id, { type: 'result' }, {}, undefined, 'monthly');
  turn(other, { type: 'result' }, {}, undefined, 'monthly');
  const month = new Date().toISOString().slice(0, 7);
  const all = dbApi.monthlyTurnUsage({ month, backend: 'monthly' });
  assert.deepEqual(all, [{ month, backend: 'monthly', turns: 3, cost_usd: 0.5, tokens_in: 10, tokens_out: 4, unknown_cost_turns: 2, unknown_token_turns: 2 }]);
  const seen = (id: string) => dbApi.monthlyTurnUsage({ month, backend: 'monthly', viewer: { id, isSuperadmin: false } });
  assert.equal(seen('u-own')[0]!.turns, 2);
  assert.deepEqual([seen('u-other')[0]!.turns, seen('u-other')[0]!.cost_usd], [1, null]);
  assert.deepEqual(seen('u-none'), []);
});

test('cost since a moment: known costs summed, unknown counted, only what the viewer sees', () => {
  const since = Date.now() - 1000;
  const before = dbApi.turnCostSince({ since });
  const id = mission();
  const other = mission();
  db.prepare(`UPDATE missions SET owner_user_id = ? WHERE id = ?`).run('u-since', id);
  db.prepare(`UPDATE missions SET owner_user_id = ? WHERE id = ?`).run('u-since-other', other);
  turn(id, result(0.25), {}, undefined, 'since');
  turn(id, { type: 'result' }, {}, undefined, 'since');
  turn(other, result(1), {}, undefined, 'since');
  const all = dbApi.turnCostSince({ since });
  assert.equal(all.turns - before.turns, 3);
  assert.equal(all.unknown_cost_turns - before.unknown_cost_turns, 1);
  assert.ok(Math.abs((all.cost_usd ?? 0) - (before.cost_usd ?? 0) - 1.25) < 1e-9);
  const own = dbApi.turnCostSince({ since, viewer: { id: 'u-since', isSuperadmin: false } });
  assert.deepEqual(own, { turns: 2, cost_usd: 0.25, unknown_cost_turns: 1 });
  assert.deepEqual(dbApi.turnCostSince({ since, viewer: { id: 'u-none', isSuperadmin: false } }), { turns: 0, cost_usd: null, unknown_cost_turns: 0 });
  assert.equal(dbApi.turnCostSince({ since: Date.now() + 60_000 }).turns, 0);
});

test('a mission from before the table keeps its totals when its next turn is counted', () => {
  const id = mission();
  dbApi.updateMissionUsage(id, 5, 100, 50);
  db.exec('DROP TABLE turn_usage; DROP TABLE IF EXISTS turn_usage_base;');
  initTurnUsage(db);
  initTurnUsage(db); // the second start seeds nothing again
  turn(id, result(0.2));
  const m = dbApi.getMission(id)!;
  near(m.total_cost_usd, 5.2);
  assert.deepEqual([m.tokens_in, m.tokens_out], [110, 54]);
  const later = mission();
  dbApi.updateMissionUsage(later, 7, 1, 1);
  initTurnUsage(db);
  turn(later, result(0.2));
  near(dbApi.getMission(later)!.total_cost_usd, 0.2);
});

test('a report no codec attributed does not push the total below what was counted before', () => {
  const id = mission();
  turn(id, result(0.5));
  dbApi.clearTurnUsage(id);
  turn(id, result(0.1, null));
  const m = dbApi.getMission(id)!;
  near(m.total_cost_usd, 0.5);
  assert.deepEqual([m.tokens_in, m.tokens_out], [10, 4]);
  turn(id, result(0.9, null));
  near(dbApi.getMission(id)!.total_cost_usd, 0.9);
});

test('what no codec attributed stays in the total when the next turn is counted', () => {
  const id = mission();
  turn(id, result(0.2, null), {}, undefined, 'other');
  turn(id, result(0.4, null), {}, undefined, 'other');
  turn(id, result(0.1));
  turn(id, result(0.1));
  const m = dbApi.getMission(id)!;
  near(m.total_cost_usd, 0.6);
  assert.deepEqual([m.tokens_in, m.tokens_out], [30, 12]);
  // The same turn, completed by its second report, is not two turns.
  const again = mission();
  turn(again, result(0.2, null), {}, 'turn-1');
  turn(again, result(0.2), {}, 'turn-1');
  near(dbApi.getMission(again)!.total_cost_usd, 0.2);
  assert.equal(dbApi.getMission(again)!.tokens_in, 10);
});

test('deleting the history of a mission keeps its totals', () => {
  const id = mission();
  turn(id, result(0.5));
  turn(id, result(0.25));
  dbApi.clearTurnUsage(id);
  assert.deepEqual(dbApi.listTurnUsage(id), []);
  turn(id, result(0.1));
  const m = dbApi.getMission(id)!;
  near(m.total_cost_usd, 0.85);
  assert.deepEqual([m.tokens_in, m.tokens_out], [30, 12]);
});

test('a first process amount after another backend, or after a total nobody attributed, is unknown', () => {
  const id = mission();
  turn(id, result(0.2, TURN), {}, undefined, 'pi');
  const claude = {};
  turn(id, result(0.05, PROCESS), claude, undefined, 'claude');
  turn(id, result(0.15, PROCESS), claude, undefined, 'claude');
  const costs = dbApi.listTurnUsage(id).map((r) => r.cost_usd);
  assert.equal(costs[1], null);
  near(costs[2]!, 0.1);
  const old = mission();
  dbApi.updateMissionUsage(old, 5, null, null);
  turn(old, result(0.05, PROCESS));
  assert.equal(dbApi.listTurnUsage(old)[0]!.cost_usd, null);
});

test('per process: after a turn without an amount, the next amount may cover both', () => {
  const id = mission();
  const proc = {};
  for (const cost of [0.1, null, 0.4, 0.5]) turn(id, result(cost, PROCESS), proc);
  const costs = dbApi.listTurnUsage(id).map((r) => r.cost_usd);
  assert.deepEqual(costs.slice(1, 3), [null, null]);
  near(costs[3]!, 0.1);
});

test('back on a provider after one that reports no amount: its first one is unknown', () => {
  const id = mission();
  turn(id, result(0.4, PROCESS), {}, undefined, 'claude');
  turn(id, { type: 'result', subtype: 'success' }, {}, undefined, 'codex');
  turn(id, result(0.1, PROCESS), {}, undefined, 'claude');
  assert.equal(dbApi.listTurnUsage(id)[2]!.cost_usd, null);
});

test('month: a turn Timon replayed is one turn, what its failure cost is kept', () => {
  const id = mission();
  turn(id, result(0.1, TURN, { subtype: 'error', is_error: true, timon_retry: { attempt: 1 } }), {}, undefined, 'replayed');
  turn(id, { type: 'result', subtype: 'error', is_error: true, timon_retry: { attempt: 2 } }, {}, undefined, 'replayed');
  turn(id, result(0.2), {}, undefined, 'replayed');
  const [bucket] = dbApi.monthlyTurnUsage({ backend: 'replayed' });
  assert.deepEqual([bucket!.turns, bucket!.unknown_cost_turns, bucket!.unknown_token_turns], [1, 1, 1], 'an attempt of that turn reported nothing');
  turn(id, result(0.2), {}, undefined, 'replayed');
  const after = dbApi.monthlyTurnUsage({ backend: 'replayed' })[0]!;
  assert.deepEqual([after.turns, after.unknown_cost_turns, after.unknown_token_turns], [2, 1, 1], 'the next turn is whole');
  near(bucket!.cost_usd, 0.3);

});

test('the total does not depend on which backend came first', () => {
  const big = { type: 'result', usage: { input_tokens: 1000, output_tokens: 10 } };
  const small = result(0.1, TURN, { usage: { input_tokens: 100, output_tokens: 1 } });
  const a = mission();
  turn(a, big, {}, undefined, 'codex');
  turn(a, small, {}, undefined, 'pi');
  const b = mission();
  turn(b, small, {}, undefined, 'pi');
  turn(b, big, {}, undefined, 'codex');
  for (const id of [a, b]) assert.deepEqual([dbApi.getMission(id)!.tokens_in, dbApi.getMission(id)!.tokens_out], [1100, 11]);
});

test('an upgrade does not keep a zero nobody reported', () => {
  const id = mission();
  dbApi.updateMissionUsage(id, 0, 0, 50);
  db.exec('DROP TABLE turn_usage; DROP TABLE IF EXISTS turn_usage_base;');
  initTurnUsage(db);
  const m = dbApi.getMission(id)!;
  assert.deepEqual([m.total_cost_usd, m.tokens_in, m.tokens_out], [null, null, 50]);
});

test('codecs: usage counts for a turn when the caller says so', () => {
  const said = resultSuccessEvent({ usage: { inputTokens: 5, outputTokens: 2 }, totalCostUsd: 0.1, counters: { cost: 'turn', tokens: 'turn' } });
  assert.deepEqual([turnUsageOf(said.payload).input_tokens, turnUsageOf(said.payload).cost_usd], [5, 0.1]);
  assert.equal(turnUsageOf(resultSuccessEvent({ usage: { inputTokens: 5 } }).payload).input_tokens, null);
});

test('the table is added twice without harm and goes with its mission', () => {
  initTurnUsage(db);
  const id = mission();
  turn(id, result(0.1));
  db.prepare(`DELETE FROM events WHERE mission_id = ?`).run(id);
  db.prepare(`DELETE FROM missions WHERE id = ?`).run(id);
  assert.deepEqual(dbApi.listTurnUsage(id), []);
});

test('pi: a call without a figure makes the figure of the whole turn unknown', async () => {
  const { PiEventMapper } = await import('../official-providers/provider-pi/lib/events.js');
  const m = new PiEventMapper({ events: {} } as never);
  const call = (usage?: Record<string, unknown>) => m.onMessageEnd({ role: 'assistant', stopReason: 'stop', content: [], ...(usage ? { usage } : {}) });
  const end = () => turnUsageOf(m.finish()[0]!.payload);
  m.beginTurn();
  call({ input: 10, output: 1, cost: { total: 0.12 } });
  call({ input: 5, output: 2 });
  const part = end();
  assert.deepEqual([part.input_tokens, part.output_tokens, part.cost_usd, part.reported_cost_usd], [15, 3, null, 0.12]);
  const id = mission();
  m.beginTurn();
  call({ input: 10, output: 1, cost: { total: 0.12 } });
  call();
  turn(id, m.finish()[0]!.payload, {}, undefined, 'pi');
  const row = dbApi.getMission(id)!;
  assert.deepEqual([row.total_cost_usd, row.tokens_in, row.tokens_out], [0.12, 10, 1], 'what is known stays a floor');
  m.beginTurn();
  call({ input: 10, output: 1, cost: { total: 0 } });
  call();
  const none = end();
  assert.deepEqual([none.input_tokens, none.cost_usd, none.reported_cost_usd], [null, null, null]);
  m.beginTurn();
  call({ input: 1, output: 1, cost: { total: 0.1 } });
  call({ input: 1, output: 1, cost: { total: 0.1 } });
  near(end().cost_usd, 0.2);
  m.beginTurn();
  call({ input: 1, output: 0, cacheRead: 0, cost: { total: 0 } });
  call({ input: 1, output: 0, cacheRead: 0, cost: { total: 0 } });
  const free = end();
  assert.deepEqual([free.output_tokens, free.cached_read_tokens, free.cost_usd], [0, 0, 0], 'a reported zero stays one');
  m.beginTurn();
  call({ input: 1, output: 1, cacheRead: 4 });
  call({ input: 1, output: 1 });
  assert.equal(end().cached_read_tokens, null);
});

test('pi: the model Pi named is the one the turn used, its own answer first', async () => {
  const { PiEventMapper } = await import('../official-providers/provider-pi/lib/events.js');
  const m = new PiEventMapper({ events: {} } as never);
  const used = (model?: string) => {
    m.beginTurn();
    m.onMessageEnd({ role: 'assistant', stopReason: 'stop', content: [], ...(model ? { model } : {}) });
    return turnUsageOf(m.finish()[0]!.payload).used_model;
  };
  assert.equal(used(), null);
  m.setModel({ id: 'picked', contextWindow: 1000 });
  assert.equal(used(), 'picked');
  assert.equal(used('answered'), 'answered');
  assert.equal(used(), 'picked');
  m.beginTurn();
  assert.equal(turnUsageOf(m.finish()[0]!.payload).used_model, null, 'a turn without a model call used none');
});

test('month: a replay given up ends its turn, and is no part of the next one', () => {
  const id = mission();
  const failed = { type: 'result', subtype: 'error', is_error: true, timon_retry: { attempt: 1 } };
  turn(id, failed, {}, undefined, 'given-up');
  dbApi.endReplayedTurn(id);
  dbApi.endReplayedTurn(id);
  turn(id, result(0.2), {}, undefined, 'given-up');
  const bucket = dbApi.monthlyTurnUsage({ backend: 'given-up' })[0]!;
  assert.deepEqual([bucket.turns, bucket.unknown_cost_turns, bucket.unknown_token_turns], [2, 1, 1]);
});

test('a zero beside an unknown figure is no total', async () => {
  const { sumKnown } = await import('./turn-usage.js');
  assert.deepEqual([sumKnown([0, null]), sumKnown([2, null]), sumKnown([0, 0]), sumKnown([])], [null, 2, 0, null]);
});

test('a mission and a month with a free turn and an unknown one have no total', () => {
  const id = mission();
  const free = { type: 'result', usage_counters: TURN, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } };
  turn(id, free, {}, undefined, 'zero-mix');
  let m = dbApi.getMission(id)!;
  assert.deepEqual([m.total_cost_usd, m.tokens_in, m.tokens_out], [0, 0, 0]);
  turn(id, { type: 'result', usage_counters: TURN, usage: { input_tokens: 0 } }, {}, undefined, 'zero-mix');
  m = dbApi.getMission(id)!;
  assert.deepEqual([m.total_cost_usd, m.tokens_in, m.tokens_out], [null, 0, null]);
  const bucket = dbApi.monthlyTurnUsage({ backend: 'zero-mix' })[0]!;
  assert.deepEqual([bucket.cost_usd, bucket.tokens_in, bucket.tokens_out], [null, 0, null]);
  turn(id, result(0.2), {}, undefined, 'zero-mix');
  near(dbApi.getMission(id)!.total_cost_usd, 0.2);
  near(dbApi.monthlyTurnUsage({ backend: 'zero-mix' })[0]!.cost_usd, 0.2);
});

test('a zero nobody declared may stand for an unknown figure (grok): it makes no total', () => {
  const id = mission();
  turn(id, { type: 'result', subtype: 'success', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } }, {}, undefined, 'grok');
  let m = dbApi.getMission(id)!;
  assert.deepEqual([m.total_cost_usd, m.tokens_in, m.tokens_out], [null, null, null]);
  turn(id, { type: 'result', subtype: 'success', total_cost_usd: 0.4, usage: { input_tokens: 9, output_tokens: 2 } }, {}, undefined, 'grok');
  m = dbApi.getMission(id)!;
  assert.deepEqual([m.total_cost_usd, m.tokens_in, m.tokens_out], [0.4, 9, 2]);
});

test('a workflow run does not keep a zero once its total is unknown', () => {
  const wf = randomUUID();
  const run = randomUUID();
  dbApi.insertWorkflow({
    id: wf, slug: wf, name: 'w', description: null, project: null, owner_user_id: null, draft: '{}',
    published_version: null, enabled: 1, created_at: 1, updated_at: 1, agent_name: null,
  } as never);
  dbApi.insertWorkflowRun({
    id: run, workflow_id: wf, version: 1, status: 'running', trigger: 'manual', input: null, context: '{}', error: null,
    started_at: 1, ended_at: null, owner_user_id: null, tokens_in: 0, tokens_out: 0, cost_usd: 0,
  } as never);
  dbApi.updateWorkflowRun(run, { status: 'waiting' });
  assert.equal(dbApi.getWorkflowRun(run)!.cost_usd, 0);
  dbApi.updateWorkflowRun(run, { tokens_in: null, tokens_out: 7, cost_usd: null });
  let r = dbApi.getWorkflowRun(run)!;
  assert.deepEqual([r.tokens_in, r.tokens_out, r.cost_usd], [null, 7, null]);
  dbApi.updateWorkflowRun(run, { tokens_out: null, cost_usd: 0.5 });
  dbApi.updateWorkflowRun(run, { cost_usd: null });
  r = dbApi.getWorkflowRun(run)!;
  assert.deepEqual([r.tokens_out, r.cost_usd], [7, 0.5], 'a known amount stays');
});
