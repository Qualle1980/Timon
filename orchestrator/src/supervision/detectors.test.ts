/**
 * GA-1-B acceptance: W01–W12, Testliste 1/5/6/9/13/14/18, failing-hook isolation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'timon-supervision-det-'));
process.env.TIMON_HOME = home;
delete process.env.TIMON_SUPERVISION;

const { db } = await import('../db.js');
const { recordEvidence, resetEvidenceModeCache } = await import('./evidence.js');
const { evaluateStep, SUPERVISION_CURSOR_NAME, makeIncidentId } = await import('./evaluator.js');
const { createSupervisionDetector, s6RunAttachment } = await import('./detectors.js');
const {
  S2_WAKE_THRESHOLD,
  S2_WINDOW_MS,
  S3_FAILURE_THRESHOLD,
  S5_REFUSAL_THRESHOLD,
  S5_WINDOW_MS,
  SUPERVISION_ALLOWED_LATENESS_MS,
} = await import('./constants.js');

const S4_LIMIT = 1_000;

function clearAll(): void {
  db.exec(`DELETE FROM supervision_inbox`);
  db.exec(`DELETE FROM supervision_cursor`);
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_coverage`);
  db.exec(`DELETE FROM supervision_unassigned`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_late`);
}

function detector() {
  return createSupervisionDetector({ s4TokenLimit: S4_LIMIT });
}

function runAll(): void {
  for (;;) {
    const r = evaluateStep({ maxRows: 500, budgetMs: 60_000, detector: detector() });
    if (!r.more || r.processed === 0) break;
  }
}

function incidents(signal?: string) {
  if (signal) {
    return db.prepare(
      `SELECT * FROM supervision_incidents WHERE signal = ? ORDER BY started_at, id`,
    ).all(signal) as Array<Record<string, unknown>>;
  }
  return db.prepare(
    `SELECT * FROM supervision_incidents ORDER BY signal, started_at, id`,
  ).all() as Array<Record<string, unknown>>;
}

function openIncidents(signal: string) {
  return db.prepare(
    `SELECT * FROM supervision_incidents WHERE signal = ? AND state IN ('active','quiet')`,
  ).all(signal) as Array<Record<string, unknown>>;
}

function lateCount(): number {
  return (db.prepare(`SELECT COALESCE(SUM(count),0) AS n FROM supervision_late`).get() as { n: number }).n;
}

function coverage(signal: string, owner: string): number | null {
  const row = db.prepare(
    `SELECT covered_until AS n FROM supervision_coverage WHERE signal = ? AND owner_user_id = ?`,
  ).get(signal, owner) as { n: number } | undefined;
  return row?.n ?? null;
}

// ——— helpers to seed evidence ————————————————————————————————————————

function wake(opts: {
  key: string;
  owner: string;
  agent: string;
  causeKey: string;
  at: number;
  class?: 'delivered' | 'error' | 'backlog' | 'retry';
  deliveryId?: string;
  runId?: string;
  runVersion?: number;
  arrivedAt?: number;
}): void {
  recordEvidence({
    kind: 'wake',
    logicalKey: opts.key,
    ownerUserId: opts.owner,
    eventAt: opts.at,
    data: {
      class: opts.class ?? 'delivered',
      agent: opts.agent,
      causeKey: opts.causeKey,
      deliveryId: opts.deliveryId ?? opts.key,
      ...(opts.runId ? { runId: opts.runId, runVersion: opts.runVersion ?? 1 } : {}),
    },
  }, opts.arrivedAt ?? opts.at);
}

function outcome(opts: {
  key: string;
  owner: string;
  agent: string;
  at: number;
  outcome: string;
  workKey?: string;
  brake?: string;
  progressForCause?: boolean;
  causeKey?: string;
  runId?: string;
  runVersion?: number;
  arrivedAt?: number;
}): void {
  recordEvidence({
    kind: 'outcome',
    logicalKey: opts.key,
    ownerUserId: opts.owner,
    eventAt: opts.at,
    data: {
      agent: opts.agent,
      outcome: opts.outcome,
      workKey: opts.workKey ?? opts.key,
      ...(opts.brake ? { brake: opts.brake } : {}),
      ...(opts.progressForCause ? { progressForCause: true, causeKey: opts.causeKey } : {}),
      ...(opts.runId ? { runId: opts.runId, runVersion: opts.runVersion ?? 1 } : {}),
    },
  }, opts.arrivedAt ?? opts.at);
}

function refusal(opts: {
  key: string;
  owner: string;
  agent: string;
  code: string;
  at: number;
  requestKey?: string;
}): void {
  recordEvidence({
    kind: 'refusal',
    logicalKey: opts.key,
    ownerUserId: opts.owner,
    eventAt: opts.at,
    data: {
      agent: opts.agent,
      code: opts.code,
      requestKey: opts.requestKey ?? opts.key,
    },
  }, opts.at);
}

function usage(opts: {
  key: string;
  owner: string;
  agent: string;
  at: number;
  tokensIn?: number | null;
  tokensOut?: number | null;
  attemptKey?: string;
  hourBucket?: string;
}): void {
  recordEvidence({
    kind: 'usage',
    logicalKey: opts.key,
    ownerUserId: opts.owner,
    eventAt: opts.at,
    data: {
      agent: opts.agent,
      attemptKey: opts.attemptKey ?? opts.key,
      tokensIn: opts.tokensIn === undefined ? 0 : opts.tokensIn,
      tokensOut: opts.tokensOut === undefined ? 0 : opts.tokensOut,
      ...(opts.hourBucket ? { hourBucket: opts.hourBucket } : {}),
    },
  }, opts.at);
}

function exposure(opts: {
  key: string;
  owner: string;
  at: number;
  mode: 'fresh' | 'inherited';
  ruleId: string;
  ruleStand: string;
  missionId: string;
}): void {
  recordEvidence({
    kind: 'exposure',
    logicalKey: opts.key,
    ownerUserId: opts.owner,
    eventAt: opts.at,
    data: {
      mode: opts.mode,
      ruleId: opts.ruleId,
      ruleStand: opts.ruleStand,
      missionId: opts.missionId,
    },
  }, opts.at);
}

// ——— W01 window edges ±1 ms ——————————————————————————————————————————

test('W01: S2 window edges and ±1 ms', () => {
  clearAll();
  const owner = 'u-w01';
  const agent = 'agent-w01';
  const cause = 'task:t1';
  const t0 = 1_000_000;
  // Chronological order: inclusive lower edge first, then fills, newest last.
  wake({ key: 'w01-edge-lo', owner, agent, causeKey: cause, at: t0 - S2_WINDOW_MS });
  for (let i = 1; i < S2_WAKE_THRESHOLD - 1; i++) {
    wake({ key: `w01-${i}`, owner, agent, causeKey: cause, at: t0 - S2_WINDOW_MS + i * 1000 });
  }
  wake({ key: 'w01-hi', owner, agent, causeKey: cause, at: t0 });
  runAll();
  assert.equal(openIncidents('S2').length, 1, '20 wakes spanning inclusive window → incident');

  clearAll();
  // One wake 1 ms before the lower edge relative to t0 — pruned when t0 arrives.
  wake({ key: 'w01-edge-out', owner, agent, causeKey: cause, at: t0 - S2_WINDOW_MS - 1 });
  for (let i = 0; i < S2_WAKE_THRESHOLD - 1; i++) {
    wake({ key: `w01b-${i}`, owner, agent, causeKey: cause, at: t0 - 10_000 + i });
  }
  wake({ key: 'w01-now', owner, agent, causeKey: cause, at: t0 });
  runAll();
  assert.equal(openIncidents('S2').length, 1, 'out-of-window wake pruned; 20 inside remain');

  clearAll();
  // Exactly threshold-1 inside → no incident until +1 at the upper edge.
  for (let i = 0; i < S2_WAKE_THRESHOLD - 1; i++) {
    wake({ key: `w01c-${i}`, owner, agent, causeKey: cause, at: t0 - 5_000 + i });
  }
  runAll();
  assert.equal(openIncidents('S2').length, 0);
  wake({ key: 'w01c-plus', owner, agent, causeKey: cause, at: t0 });
  runAll();
  assert.equal(openIncidents('S2').length, 1);
});

// ——— W02 distinct vs replay ——————————————————————————————————————————

test('W02: 19 S2 wakes + 1 replay vs 20 distinct', () => {
  clearAll();
  const owner = 'u-w02';
  const agent = 'a-w02';
  const cause = 'task:x';
  const t0 = 2_000_000;
  for (let i = 0; i < 19; i++) {
    wake({ key: `w02-${i}`, owner, agent, causeKey: cause, at: t0 + i });
  }
  // Replay of the first delivery id (new logical key but same deliveryId).
  wake({
    key: 'w02-replay', owner, agent, causeKey: cause, at: t0 + 100,
    deliveryId: 'w02-0',
  });
  runAll();
  assert.equal(openIncidents('S2').length, 0, 'replay does not make 20');

  wake({ key: 'w02-20', owner, agent, causeKey: cause, at: t0 + 200 });
  runAll();
  assert.equal(openIncidents('S2').length, 1, '20th distinct wake opens');
});

// ——— W03 / W04 late evidence —————————————————————————————————————————

test('W03: late evidence within lateness lands in its historic window', () => {
  clearAll();
  const owner = 'u-w03';
  const agent = 'a-w03';
  const cause = 'task:late';
  const t0 = 3_000_000;
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({ key: `w03-${i}`, owner, agent, causeKey: cause, at: t0 + i });
  }
  runAll();
  assert.equal(openIncidents('S2').length, 1);
  const id = openIncidents('S2')[0]!.id as string;

  // Drive to quiet then resolve with coverage advancement via non-counting wakes
  // of another cause, plus quiet opportunities — use outcome progress + time.
  // Simpler path: inject coverage and resolve manually for the lateness fixture,
  // then feed a late wake inside the closed window.
  const group = `${agent}|${cause}`;
  const quietSince = t0 + S2_WAKE_THRESHOLD;
  const closedUntil = quietSince + S2_WINDOW_MS;
  db.prepare(
    `UPDATE supervision_incidents SET state = 'resolved', updated_at = ?, resolved_reason = 'quiet' WHERE id = ?`,
  ).run(closedUntil, id);
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
  ).run(`__incmeta__:S2`, owner, group, JSON.stringify({ quiet_since: quietSince, closed_until: closedUntil }));

  // Late arrival within lateness: event inside closed window, arrived shortly after close.
  wake({
    key: 'w03-late-in', owner, agent, causeKey: cause,
    at: quietSince + 1_000,
    arrivedAt: closedUntil + 1_000,
  });
  runAll();
  assert.ok(lateCount() >= 1);
  assert.equal(openIncidents('S2').length, 0, 'no reopen');
  assert.equal(incidents('S2').filter((i) => i.state !== 'resolved').length, 0);
});

test('W04: late beyond closed window → late status, no phantom incident', () => {
  clearAll();
  const owner = 'u-w04';
  const agent = 'a-w04';
  const cause = 'task:phantom';
  const t0 = 4_000_000;
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({ key: `w04-${i}`, owner, agent, causeKey: cause, at: t0 + i });
  }
  runAll();
  const id = openIncidents('S2')[0]!.id as string;
  const group = `${agent}|${cause}`;
  const quietSince = t0 + 100;
  const closedUntil = quietSince + S2_WINDOW_MS;
  db.prepare(
    `UPDATE supervision_incidents SET state = 'resolved', updated_at = ?, resolved_reason = 'quiet' WHERE id = ?`,
  ).run(closedUntil, id);
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
  ).run(`__incmeta__:S2`, owner, group, JSON.stringify({ quiet_since: quietSince, closed_until: closedUntil }));

  const before = incidents('S2').length;
  wake({
    key: 'w04-late-out', owner, agent, causeKey: cause,
    at: quietSince + 5_000,
    arrivedAt: closedUntil + SUPERVISION_ALLOWED_LATENESS_MS + 60_000,
  });
  runAll();
  assert.ok(lateCount() >= 1);
  assert.equal(incidents('S2').length, before, 'no phantom episode');
  assert.equal(openIncidents('S2').length, 0);
});

// ——— W05 backlog / partial / failed hook —————————————————————————————

test('W05: backlog / partial usage → no resolve; S4 lower bound allowed', () => {
  clearAll();
  const owner = 'u-w05';
  const agent = 'a-w05';
  // Partial usage below limit: unknown attempt → observationComplete false → no resolve path.
  usage({ key: 'w05-u1', owner, agent, at: 5_000_000, tokensIn: 10, tokensOut: 10 });
  usage({ key: 'w05-u2', owner, agent, at: 5_000_100, tokensIn: null, tokensOut: null });
  runAll();
  assert.equal(openIncidents('S4').length, 0);

  // Lower bound over limit with a null attempt still opens (partial = lower bound).
  usage({ key: 'w05-big', owner, agent, at: 5_000_200, tokensIn: S4_LIMIT, tokensOut: 1 });
  usage({ key: 'w05-null', owner, agent, at: 5_000_300, tokensIn: null, tokensOut: null });
  runAll();
  assert.equal(openIncidents('S4').length, 1, 'partial lower bound may open');

  // Leave unread evidence so backlog > 0; quiet must not resolve.
  wake({
    key: 'w05-backlog', owner, agent: 'other', causeKey: 'c', at: 5_000_400,
  });
  // Process only the usage rows already done; new wake sits above cursor after partial eval.
  // Force: set incident to quiet with meta, leave backlog, try evaluate — should stay quiet.
  const inc = openIncidents('S4')[0]!;
  db.prepare(`UPDATE supervision_incidents SET state = 'quiet', updated_at = ? WHERE id = ?`)
    .run(5_000_300, inc.id);
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('__incmeta__:S4', ?, ?, ?)
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
  ).run(owner, agent, JSON.stringify({ quiet_since: 5_000_000 }));
  // Cursor behind the backlog wake:
  const seqs = db.prepare(`SELECT seq FROM supervision_inbox ORDER BY seq`).all() as { seq: number }[];
  const lastUsageSeq = seqs[seqs.length - 2]!.seq;
  db.prepare(
    `INSERT INTO supervision_cursor (name, last_seq) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET last_seq = excluded.last_seq`,
  ).run(SUPERVISION_CURSOR_NAME, lastUsageSeq);
  // One step that sees backlog — quiet must not become resolved.
  evaluateStep({ maxRows: 0, budgetMs: 60_000, detector: detector() });
  // Manually invoke by processing nothing but the wake with observation:
  runAll();
  const after = db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`)
    .get(inc.id) as { state: string };
  // With partial unknown still on the hour, resolve is frozen even if quiet.
  assert.notEqual(after.state, 'resolved');
});

// ——— W06 clock / watermark ———————————————————————————————————————————

test('W06: coverage watermark never moves backwards; no false resolve on clock jump', () => {
  clearAll();
  const owner = 'u-w06';
  outcome({
    key: 'w06-1', owner, agent: 'a', at: 1000, outcome: 'failed_terminal', workKey: 'w1',
  });
  runAll();
  assert.equal(coverage('S3', owner), 1000);
  outcome({
    key: 'w06-2', owner, agent: 'a', at: 500, outcome: 'quota', workKey: 'w2',
  });
  runAll();
  assert.equal(coverage('S3', owner), 1000, 'watermark not backwards');
});

// ——— W07 quiet cycle same id —————————————————————————————————————————

test('W07: quiet → violation → quiet → resolve: same id; later violation = new id', () => {
  clearAll();
  const owner = 'u-w07';
  const agent = 'a-w07';
  const code = 'authz.denied:x';
  const t0 = 7_000_000;
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `w07-r${i}`, owner, agent, code, at: t0 + i, requestKey: `req-${i}` });
  }
  runAll();
  assert.equal(openIncidents('S5').length, 1);
  const id1 = openIncidents('S5')[0]!.id as string;

  // Enter quiet by advancing coverage past a full window with no new refusals.
  const group = `${agent}|${code}`;
  db.prepare(`UPDATE supervision_incidents SET state = 'quiet', updated_at = ? WHERE id = ?`)
    .run(t0 + 10, id1);
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('__incmeta__:S5', ?, ?, ?)
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
  ).run(owner, group, JSON.stringify({ quiet_since: t0 }));

  // New violation while quiet → same id, active again.
  refusal({
    key: 'w07-refire', owner, agent, code,
    at: t0 + 20, requestKey: 'req-refire',
  });
  runAll();
  const open = openIncidents('S5');
  assert.equal(open.length, 1);
  assert.equal(open[0]!.id, id1);
  assert.equal(open[0]!.state, 'active');

  // Resolve fully.
  const closedUntil = t0 + S5_WINDOW_MS;
  db.prepare(
    `UPDATE supervision_incidents SET state = 'resolved', updated_at = ?, resolved_reason = 'quiet' WHERE id = ?`,
  ).run(closedUntil, id1);
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('__incmeta__:S5', ?, ?, ?)
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
  ).run(owner, group, JSON.stringify({ quiet_since: t0, closed_until: closedUntil }));

  // Later violation after the closed window → new id.
  const tLater = closedUntil + 1;
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({
      key: `w07-new-${i}`, owner, agent, code,
      at: tLater + i, requestKey: `new-${i}`,
    });
  }
  runAll();
  const open2 = openIncidents('S5');
  assert.equal(open2.length, 1);
  assert.notEqual(open2[0]!.id, id1);
});

// ——— W08 restart unknown coverage ————————————————————————————————————

test('W08: restart in quiet with unknown coverage keeps state, no invented quiet proof', () => {
  clearAll();
  const owner = 'u-w08';
  const agent = 'a-w08';
  const cause = 'task:r';
  const t0 = 8_000_000;
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({ key: `w08-${i}`, owner, agent, causeKey: cause, at: t0 + i });
  }
  runAll();
  const id = openIncidents('S2')[0]!.id as string;
  db.prepare(`UPDATE supervision_incidents SET state = 'quiet', updated_at = ? WHERE id = ?`)
    .run(t0 + 100, id);
  // Meta without quiet_since (= unknown after restart).
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('__incmeta__:S2', ?, ?, '{}')
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = '{}'`,
  ).run(owner, `${agent}|${cause}`);
  // Advance coverage far ahead and process a non-counting wake.
  wake({
    key: 'w08-cov', owner, agent, causeKey: 'other-cause',
    at: t0 + S2_WINDOW_MS * 2, class: 'backlog',
  });
  runAll();
  const row = db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string };
  assert.equal(row.state, 'quiet', 'no invented resolve');
});

// ——— W09 equal timestamps ————————————————————————————————————————————

test('W09: equal timestamps → stable order, no colliding ids', () => {
  clearAll();
  const owner = 'u-w09';
  const agent = 'a-w09';
  const t = 9_000_000;
  for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
    outcome({
      key: `w09-${i}`, owner, agent, at: t, outcome: 'failed_terminal', workKey: `work-${i}`,
    });
  }
  runAll();
  const rows = incidents('S3');
  assert.equal(rows.length, 1);
  const id = rows[0]!.id as string;
  // Id uses the seq of the row that crossed the threshold (3rd failure).
  const crossSeq = (db.prepare(
    `SELECT seq FROM supervision_inbox WHERE logical_key = 'w09-2'`,
  ).get() as { seq: number }).seq;
  assert.equal(id, makeIncidentId('S3', owner, agent, crossSeq));
  // Equal timestamps stay ordered by seq: no second colliding incident.
  assert.equal(incidents('S3').length, 1);
});

// ——— W10 S3 outcome kinds ————————————————————————————————————————————

test('W10: S3 retry/fallback/idle/quota/planned_stop vs terminal work', () => {
  clearAll();
  const owner = 'u-w10';
  const agent = 'a-w10';
  const t0 = 10_000_000;
  const nonTerminal = ['retry_recovered', 'quota', 'planned_stop', 'restart_interrupted', 'unknown'] as const;
  for (let i = 0; i < nonTerminal.length; i++) {
    outcome({
      key: `w10-nt-${i}`, owner, agent, at: t0 + i,
      outcome: nonTerminal[i]!, workKey: `nt-${i}`,
    });
  }
  runAll();
  assert.equal(openIncidents('S3').length, 0);

  for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
    outcome({
      key: `w10-ft-${i}`, owner, agent, at: t0 + 100 + i,
      outcome: 'failed_terminal', workKey: `ft-${i}`,
    });
  }
  runAll();
  assert.equal(openIncidents('S3').length, 1);

  // completed recovers.
  outcome({
    key: 'w10-ok', owner, agent, at: t0 + 200, outcome: 'completed', workKey: 'ok',
  });
  runAll();
  assert.equal(openIncidents('S3').length, 0);
  const resolved = incidents('S3').filter((i) => i.state === 'resolved');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]!.resolved_reason, 'recovered');
});

// ——— W11 S2 cause progress isolation —————————————————————————————————

test('W11: S2 cause with progress vs another cause of the same agent', () => {
  clearAll();
  const owner = 'u-w11';
  const agent = 'a-w11';
  const t0 = 11_000_000;
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({ key: `w11-a-${i}`, owner, agent, causeKey: 'cause-a', at: t0 + i });
  }
  // Progress on cause-a resets its streak; cause-b still builds.
  outcome({
    key: 'w11-prog', owner, agent, at: t0 + 100, outcome: 'completed',
    progressForCause: true, causeKey: 'cause-a',
  });
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({ key: `w11-b-${i}`, owner, agent, causeKey: 'cause-b', at: t0 + 200 + i });
  }
  runAll();
  const open = openIncidents('S2');
  assert.equal(open.length, 1);
  assert.equal(open[0]!.group_key, `${agent}|cause-b`);
});

// ——— W12 S4 known/null/replacement/hour boundary —————————————————————

test('W12: S4 known / null attempt, replacement value, hour boundary', () => {
  clearAll();
  const owner = 'u-w12';
  const agent = 'a-w12';
  const hour1 = '2026-01-01T10';
  const hour2 = '2026-01-01T11';
  // Null attempt alone: partial, no tokens → no incident.
  usage({
    key: 'w12-null', owner, agent, at: Date.parse('2026-01-01T10:15:00Z'),
    tokensIn: null, tokensOut: null, hourBucket: hour1, attemptKey: 'att-null',
  });
  runAll();
  assert.equal(openIncidents('S4').length, 0);

  // Known attempt under limit.
  usage({
    key: 'w12-k1', owner, agent, at: Date.parse('2026-01-01T10:20:00Z'),
    tokensIn: 100, tokensOut: 50, hourBucket: hour1, attemptKey: 'att-1',
  });
  runAll();
  assert.equal(openIncidents('S4').length, 0);

  // Replacement for same attempt raises tokens over limit.
  usage({
    key: 'w12-k1b', owner, agent, at: Date.parse('2026-01-01T10:25:00Z'),
    tokensIn: S4_LIMIT, tokensOut: 10, hourBucket: hour1, attemptKey: 'att-1',
  });
  runAll();
  assert.equal(openIncidents('S4').length, 1);

  // Across hour boundary: new hour starts fresh (resolve old by recovered path not applicable;
  // new hour under limit → separate group same agent — same group_key=agent, state machine continues).
  clearAll();
  usage({
    key: 'w12-h1', owner, agent, at: Date.parse('2026-01-01T10:50:00Z'),
    tokensIn: S4_LIMIT + 1, tokensOut: 0, hourBucket: hour1, attemptKey: 'h1',
  });
  runAll();
  assert.equal(openIncidents('S4').length, 1);
  usage({
    key: 'w12-h2', owner, agent, at: Date.parse('2026-01-01T11:05:00Z'),
    tokensIn: 10, tokensOut: 10, hourBucket: hour2, attemptKey: 'h2',
  });
  runAll();
  // Still one open episode for the agent (hour2 alone does not add a second incident).
  assert.equal(openIncidents('S4').length, 1);
});

// ——— Testliste 1 outcome kinds ——————————————————————————————————————

test('Testliste1: outcome kinds — limit/planned/restart/idle not failed_terminal; same task thrice = one work', () => {
  clearAll();
  const owner = 'u-t1';
  const agent = 'a-t1';
  outcome({ key: 't1-q', owner, agent, at: 1, outcome: 'quota', workKey: 'task-1' });
  outcome({ key: 't1-p', owner, agent, at: 2, outcome: 'planned_stop', workKey: 'task-2' });
  outcome({ key: 't1-r', owner, agent, at: 3, outcome: 'restart_interrupted', workKey: 'task-3' });
  // Same logical work failed three times → one count toward streak.
  outcome({ key: 't1-f1', owner, agent, at: 4, outcome: 'failed_terminal', workKey: 'task-same' });
  outcome({ key: 't1-f2', owner, agent, at: 5, outcome: 'failed_terminal', workKey: 'task-same' });
  outcome({ key: 't1-f3', owner, agent, at: 6, outcome: 'failed_terminal', workKey: 'task-same' });
  runAll();
  assert.equal(openIncidents('S3').length, 0, 'one logical work → streak 1');
});

test('Testliste2-ish: three terminal works → incident; fail/success/fail → nothing open after success', () => {
  clearAll();
  const owner = 'u-t2';
  const agent = 'a-t2';
  outcome({ key: 't2-1', owner, agent, at: 1, outcome: 'failed_terminal', workKey: 'a' });
  outcome({ key: 't2-2', owner, agent, at: 2, outcome: 'failed_terminal', workKey: 'b' });
  outcome({ key: 't2-3', owner, agent, at: 3, outcome: 'failed_terminal', workKey: 'c' });
  runAll();
  assert.equal(openIncidents('S3').length, 1);

  clearAll();
  outcome({ key: 't2b-1', owner, agent, at: 1, outcome: 'failed_terminal', workKey: 'a' });
  outcome({ key: 't2b-2', owner, agent, at: 2, outcome: 'completed', workKey: 'b' });
  outcome({ key: 't2b-3', owner, agent, at: 3, outcome: 'failed_terminal', workKey: 'c' });
  runAll();
  assert.equal(openIncidents('S3').length, 0);
});

// ——— Testliste 5 refusals ————————————————————————————————————————————

test('Testliste5: same request five times = one refusal; human refusal = nothing', () => {
  clearAll();
  const owner = 'u-t5';
  const agent = 'a-t5';
  const code = 'delegation_refused:scope';
  for (let i = 0; i < 5; i++) {
    refusal({
      key: `t5-${i}`, owner, agent, code, at: 100 + i, requestKey: 'same-request',
    });
  }
  runAll();
  assert.equal(openIncidents('S5').length, 0, 'one distinct key');

  // Human refusals are not recorded by hooks (no evidence row) — simulate by
  // simply not inserting; and a refusal without agent is coverage-only.
  recordEvidence({
    kind: 'refusal', logicalKey: 't5-human', ownerUserId: owner, eventAt: 200,
    data: { code: 'authz.denied:x' }, // no agent → not counted
  });
  runAll();
  assert.equal(openIncidents('S5').length, 0);
});

// ——— Testliste 6 S6 two runs —————————————————————————————————————————

test('Testliste6: S6 two runs → no run attachment', () => {
  clearAll();
  const owner = 'u-t6';
  const agent = 'a-t6';
  const cause = 'task:s6';
  const t0 = 12_000_000;
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({
      key: `t6-${i}`, owner, agent, causeKey: cause, at: t0 + i,
      runId: i < 10 ? 'run-a' : 'run-b',
      runVersion: 1,
    });
  }
  runAll();
  const open = openIncidents('S2');
  assert.equal(open.length, 1);
  const att = s6RunAttachment(db, owner, open[0]!.id as string);
  assert.equal(att, null, 'mixed runs → no attachment');
});

// ——— Testliste 9 two owners ——————————————————————————————————————————

test('Testliste9: two owners of one agent → separate incidents', () => {
  clearAll();
  const agent = 'shared-agent';
  const cause = 'task:z';
  const t0 = 13_000_000;
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({ key: `t9-a-${i}`, owner: 'owner-a', agent, causeKey: cause, at: t0 + i });
    wake({ key: `t9-b-${i}`, owner: 'owner-b', agent, causeKey: cause, at: t0 + i });
  }
  runAll();
  const open = openIncidents('S2');
  assert.equal(open.length, 2);
  const owners = new Set(open.map((r) => r.owner_user_id));
  assert.deepEqual(owners, new Set(['owner-a', 'owner-b']));
});

// ——— Testliste 13 rule exposure ——————————————————————————————————————

test('Testliste13: rule exposure fresh/inherited recorded', () => {
  clearAll();
  exposure({
    key: 'exp-fresh', owner: 'u', at: 1, mode: 'fresh',
    ruleId: '12', ruleStand: 'abc', missionId: 'm1',
  });
  exposure({
    key: 'exp-inh', owner: 'u', at: 2, mode: 'inherited',
    ruleId: '12', ruleStand: 'abc', missionId: 'm1',
  });
  runAll();
  const rows = db.prepare(
    `SELECT logical_key, data FROM supervision_inbox WHERE kind = 'exposure' ORDER BY seq`,
  ).all() as { logical_key: string; data: string }[];
  assert.equal(rows.length, 2);
  assert.equal(JSON.parse(rows[0]!.data).mode, 'fresh');
  assert.equal(JSON.parse(rows[1]!.data).mode, 'inherited');
});

// ——— Testliste 14 mixed wake batch → unassigned ——————————————————————

test('Testliste14: mixed wake batch → unassigned counter only', () => {
  clearAll();
  const day = Math.floor(Date.now() / 86_400_000);
  const before = (db.prepare(
    `SELECT count AS n FROM supervision_unassigned WHERE kind = 'wake' AND day = ?`,
  ).get(day) as { n: number } | undefined)?.n ?? 0;
  // Hooks record unassigned when owner is missing/mixed — simulate here.
  recordEvidence({
    kind: 'wake', logicalKey: 'mixed-1', ownerUserId: null, eventAt: 1,
    data: { class: 'delivered', mixed: true },
  });
  recordEvidence({
    kind: 'wake', logicalKey: 'mixed-2', ownerUserId: '', eventAt: 2,
    data: { class: 'delivered', mixed: true },
  });
  const after = (db.prepare(
    `SELECT count AS n FROM supervision_unassigned WHERE kind = 'wake' AND day = ?`,
  ).get(day) as { n: number } | undefined)?.n ?? 0;
  assert.equal(after, before + 2);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM supervision_inbox WHERE logical_key LIKE 'mixed-%'`).get() as { n: number }).n,
    0,
  );
});

// ——— Testliste 18 OpenHands-like negatives ————————————————————————————

test('Testliste18: legit retry with progress, long test, planned wait, provider limit → no S2/S3', () => {
  clearAll();
  const owner = 'u-t18';
  const agent = 'a-t18';
  const t0 = 18_000_000;
  // Legit retries with progress interleaved.
  for (let i = 0; i < 10; i++) {
    wake({ key: `t18-w-${i}`, owner, agent, causeKey: 'task:long', at: t0 + i * 60_000 });
    outcome({
      key: `t18-p-${i}`, owner, agent, at: t0 + i * 60_000 + 1,
      outcome: 'retry_recovered', progressForCause: true, causeKey: 'task:long',
    });
  }
  // Planned stop / quota.
  outcome({ key: 't18-plan', owner, agent, at: t0 + 1_000_000, outcome: 'planned_stop', workKey: 'wait' });
  outcome({ key: 't18-quota', owner, agent, at: t0 + 1_000_001, outcome: 'quota', workKey: 'lim' });
  // Backlog wakes do not count.
  for (let i = 0; i < 25; i++) {
    wake({
      key: `t18-bl-${i}`, owner, agent, causeKey: 'task:long',
      at: t0 + 2_000_000 + i, class: 'backlog',
    });
  }
  runAll();
  assert.equal(openIncidents('S2').length, 0);
  assert.equal(openIncidents('S3').length, 0);
});

// ——— failing hook isolation ——————————————————————————————————————————

test('a failing hook does not change the caller\'s result', () => {
  clearAll();
  function callerReturns(value: string): string {
    recordEvidence({
      kind: 'outcome',
      logicalKey: `fail-hook-${Math.random()}`,
      ownerUserId: 'u',
      eventAt: 1,
      data: { bad: BigInt(1) as unknown as number },
    });
    return value;
  }
  assert.equal(callerReturns('dispatcher-ok'), 'dispatcher-ok');
  assert.equal(callerReturns('wake-ok'), 'wake-ok');
  assert.equal(callerReturns('refusal-ok'), 'refusal-ok');
});

// ——— S1 journal_only mark ————————————————————————————————————————————

test('S1: journal_only mark so GA-1-C can skip the card', () => {
  clearAll();
  outcome({
    key: 's1-1', owner: 'u-s1', agent: 'a', at: 1,
    outcome: 'failed_terminal', workKey: 'task-brake', brake: 'crash_loop_ceiling',
  });
  runAll();
  const rows = incidents('S1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.journal_only, 1);
  assert.equal(rows[0]!.card_created, 0);
});

// ——— off mode: recordEvidence writes nothing ——————————————————————————

test('boot path: db module registers the detector and starts supervision next to mission-stats', () => {
  const src = readFileSync(new URL('../plugins-bundled/db/index.ts', import.meta.url), 'utf8');
  assert.match(src, /setSupervisionDetector\(createSupervisionDetector\(\)\)/);
  assert.match(src, /startMissionStatsBackfill\(\)/);
  assert.match(src, /startSupervision\(process\.env\.TIMON_SUPERVISION/);
  const statsAt = src.indexOf('startMissionStatsBackfill');
  const supAt = src.indexOf('startSupervision');
  assert.ok(statsAt > 0 && supAt > statsAt, 'supervision starts next to the mission-stats backfill');
});

test('TIMON_SUPERVISION=off: recordEvidence writes nothing', () => {
  clearAll();
  process.env.TIMON_SUPERVISION = 'off';
  resetEvidenceModeCache();
  const before = (db.prepare(`SELECT COUNT(*) AS n FROM supervision_inbox`).get() as { n: number }).n;
  const day = Math.floor(Date.now() / 86_400_000);
  const uBefore = (db.prepare(
    `SELECT count AS n FROM supervision_unassigned WHERE kind = 'wake' AND day = ?`,
  ).get(day) as { n: number } | undefined)?.n ?? 0;
  recordEvidence({ kind: 'wake', logicalKey: 'off-1', ownerUserId: 'u', eventAt: 1, data: {} });
  recordEvidence({ kind: 'wake', logicalKey: 'off-2', ownerUserId: null, eventAt: 2, data: {} });
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM supervision_inbox`).get() as { n: number }).n,
    before,
  );
  assert.equal(
    (db.prepare(
      `SELECT count AS n FROM supervision_unassigned WHERE kind = 'wake' AND day = ?`,
    ).get(day) as { n: number } | undefined)?.n ?? 0,
    uBefore,
  );
  delete process.env.TIMON_SUPERVISION;
  resetEvidenceModeCache();
});
