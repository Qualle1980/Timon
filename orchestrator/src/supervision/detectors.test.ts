/**
 * GA-1-B acceptance: W01–W12, B1–B5 detector fixes, Testliste 1/5/6/9/13/14/18.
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
const {
  evaluateStep, SUPERVISION_CURSOR_NAME, makeIncidentId, startSupervision,
} = await import('./evaluator.js');
const { createSupervisionDetector, s6RunAttachment } = await import('./detectors.js');
const { hookOutcome, hookWake, hookUsage, observe } = await import('./hooks.js');
const {
  markSupervisionStarted, recordObservationGap, readObservation, resetObservationMemory,
  quietBlockedByObservation,
} = await import('./observation.js');
const {
  S2_WAKE_THRESHOLD,
  S2_WINDOW_MS,
  S3_FAILURE_THRESHOLD,
  S5_REFUSAL_THRESHOLD,
  S5_WINDOW_MS,
  SUPERVISION_ALLOWED_LATENESS_MS,
  QUIET_WINDOWS_REQUIRED,
} = await import('./constants.js');

const S4_LIMIT = 1_000;
/** Short windows so quiet/resolve tests finish without real wall waits. */
const SHORT_S5_MS = 5_000;
const SHORT_S2_MS = 5_000;

function clearAll(): void {
  db.exec(`DELETE FROM supervision_inbox`);
  db.exec(`DELETE FROM supervision_cursor`);
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_coverage`);
  db.exec(`DELETE FROM supervision_unassigned`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_late`);
  resetObservationMemory();
}

function detector(extra: Parameters<typeof createSupervisionDetector>[0] = {}) {
  return createSupervisionDetector({ s4TokenLimit: S4_LIMIT, ...extra });
}

function runAll(extra: Parameters<typeof createSupervisionDetector>[0] = {}, now?: number): void {
  for (;;) {
    // When the caller omits `now`, age quiet from the newest inbox event_at so
    // synthetic fixtures are not pruned by Date.now() on a backlog-draining tick.
    // Production evaluateStep() still defaults to wall clock when `now` is omitted.
    let tickNow = now;
    if (tickNow === undefined) {
      const tip = (db.prepare(`SELECT MAX(event_at) AS n FROM supervision_inbox`).get() as { n: number | null }).n;
      if (tip != null) tickNow = tip;
    }
    const r = evaluateStep({
      maxRows: 500, budgetMs: 60_000, detector: detector(extra), now: tickNow,
    });
    if (!r.more || r.processed === 0) break;
  }
}

/** One idle quiet tick at `now` (inbox must already be drained). */
function tickQuiet(now: number, extra: Parameters<typeof createSupervisionDetector>[0] = {}): void {
  evaluateStep({ maxRows: 500, budgetMs: 60_000, detector: detector(extra), now });
}

/**
 * Age an S5 incident: first tick prunes keys below threshold → quiet;
 * second tick after another window → resolved.
 */
function ageS5To(
  target: 'quiet' | 'resolved',
  t0: number,
  windowMs: number,
  extra: Parameters<typeof createSupervisionDetector>[0] = {},
): void {
  // Caller must already have drained the inbox (runAll). These ticks are idle-only.
  // quiet_since is the first quiet tick (not the coverage tip).
  const quietAt = t0 + windowMs + 100;
  tickQuiet(quietAt, extra);
  if (target === 'quiet') return;
  tickQuiet(quietAt + windowMs + 100, extra);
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
  turnKey?: string;
  turnEndAt?: number;
  hourBucket?: string;
  runId?: string;
  runVersion?: number;
}): void {
  recordEvidence({
    kind: 'usage',
    logicalKey: opts.key,
    ownerUserId: opts.owner,
    eventAt: opts.at,
    data: {
      agent: opts.agent,
      attemptKey: opts.attemptKey ?? opts.key,
      turnKey: opts.turnKey ?? opts.attemptKey ?? opts.key,
      tokensIn: opts.tokensIn === undefined ? 0 : opts.tokensIn,
      tokensOut: opts.tokensOut === undefined ? 0 : opts.tokensOut,
      turnEndAt: opts.turnEndAt ?? opts.at,
      ...(opts.hourBucket ? { hourBucket: opts.hourBucket } : {}),
      ...(opts.runId ? { runId: opts.runId, runVersion: opts.runVersion ?? 1 } : {}),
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

test('W01: S2 window edges — 19 inside + 1 outside = no incident; 20 inside = one', () => {
  clearAll();
  const owner = 'u-w01';
  const agent = 'agent-w01';
  const cause = 'task:t1';
  const t0 = 1_000_000;

  // Exactly 19 in-window + one just outside → no incident.
  wake({ key: 'w01-edge-out', owner, agent, causeKey: cause, at: t0 - S2_WINDOW_MS - 1 });
  for (let i = 0; i < S2_WAKE_THRESHOLD - 2; i++) {
    wake({ key: `w01b-${i}`, owner, agent, causeKey: cause, at: t0 - 10_000 + i });
  }
  wake({ key: 'w01-now', owner, agent, causeKey: cause, at: t0 });
  runAll();
  assert.equal(openIncidents('S2').length, 0, '19 inside + 1 outside → no incident');

  clearAll();
  // Inclusive lower edge + fills + upper → threshold.
  wake({ key: 'w01-edge-lo', owner, agent, causeKey: cause, at: t0 - S2_WINDOW_MS });
  for (let i = 1; i < S2_WAKE_THRESHOLD - 1; i++) {
    wake({ key: `w01-${i}`, owner, agent, causeKey: cause, at: t0 - S2_WINDOW_MS + i * 1000 });
  }
  wake({ key: 'w01-hi', owner, agent, causeKey: cause, at: t0 });
  runAll();
  assert.equal(openIncidents('S2').length, 1, '20 wakes spanning inclusive window → incident');

  clearAll();
  for (let i = 0; i < S2_WAKE_THRESHOLD - 1; i++) {
    wake({ key: `w01c-${i}`, owner, agent, causeKey: cause, at: t0 - 5_000 + i });
  }
  runAll();
  assert.equal(openIncidents('S2').length, 0);
  wake({ key: 'w01c-plus', owner, agent, causeKey: cause, at: t0 });
  runAll();
  assert.equal(openIncidents('S2').length, 1);
});

// ——— W02 distinct vs replay through the evaluator ————————————————————

test('W02: 19 S2 wakes + 1 replay through evaluator vs 20 distinct', () => {
  clearAll();
  const owner = 'u-w02';
  const agent = 'a-w02';
  const cause = 'task:x';
  const t0 = 2_000_000;
  for (let i = 0; i < 19; i++) {
    wake({ key: `w02-${i}`, owner, agent, causeKey: cause, at: t0 + i });
  }
  wake({
    key: 'w02-replay', owner, agent, causeKey: cause, at: t0 + 100,
    deliveryId: 'w02-0',
  });
  // Evaluate in small chunks so replay is not a pure in-memory detector call.
  for (;;) {
    const r = evaluateStep({ maxRows: 3, budgetMs: 60_000, detector: detector() });
    if (!r.more || r.processed === 0) break;
  }
  assert.equal(openIncidents('S2').length, 0, 'replay does not make 20');

  wake({ key: 'w02-20', owner, agent, causeKey: cause, at: t0 + 200 });
  runAll();
  assert.equal(openIncidents('S2').length, 1, '20th distinct wake opens');
});

// ——— W03 / W04 late evidence via real quiet/resolve ——————————————————

test('W03: late evidence within lateness lands in its historic window', () => {
  // Wrong variant: merged late condition that only bumps the global counter
  // (no late_within meta) — same observable as W04's beyond branch.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-w03';
  const agent = 'a-w03';
  const code = 'authz.denied:late';
  const t0 = 3_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS, s5Threshold: S5_REFUSAL_THRESHOLD };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `w03-r${i}`, owner, agent, code, at: t0 + i, requestKey: `req-${i}` });
  }
  runAll(opts);
  assert.equal(openIncidents('S5').length, 1);
  const id = openIncidents('S5')[0]!.id as string;

  ageS5To('resolved', t0, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
  const metaRow = () => db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const closed = (JSON.parse(metaRow().state) as { closed_until: number }).closed_until;

  // Hits the within-lateness branch: arrivedAt > closedUntil but <= closedUntil + ALLOWED.
  const arrived = closed + Math.min(1_000, SUPERVISION_ALLOWED_LATENESS_MS - 1);
  assert.ok(arrived <= closed + SUPERVISION_ALLOWED_LATENESS_MS, 'fixture must stay within lateness');
  refusal({
    key: 'w03-late-ref', owner, agent, code,
    at: closed - 500,
    requestKey: 'late-in-window',
  });
  db.prepare(
    `UPDATE supervision_inbox SET arrived_at = ?, event_at = ? WHERE logical_key = 'w03-late-ref'`,
  ).run(arrived, closed - 500);
  const lateBefore = lateCount();
  runAll(opts);
  assert.ok(lateCount() > lateBefore, 'within-lateness branch must bump late');
  const after = JSON.parse(metaRow().state) as { late_within?: number; late_beyond?: number };
  assert.ok((after.late_within ?? 0) >= 1, 'within branch must set late_within');
  assert.equal(after.late_beyond ?? 0, 0, 'within branch must not set late_beyond');
  assert.equal(openIncidents('S5').length, 0, 'no reopen');
});

test('W04: late beyond closed window → late status, no phantom incident', () => {
  // Wrong variant: merged late condition that only bumps the global counter
  // (no late_beyond meta) — same observable as W03's within branch.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-w04';
  const agent = 'a-w04';
  const code = 'authz.denied:phantom';
  const t0 = 4_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `w04-r${i}`, owner, agent, code, at: t0 + i, requestKey: `req-${i}` });
  }
  runAll(opts);
  const id = openIncidents('S5')[0]!.id as string;
  ageS5To('resolved', t0, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
  const metaRow = () => db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const closed = (JSON.parse(metaRow().state) as { closed_until: number }).closed_until;
  const before = incidents('S5').length;

  // Hits the beyond-ALLOWED branch only.
  const arrived = closed + SUPERVISION_ALLOWED_LATENESS_MS + 60_000;
  assert.ok(arrived > closed + SUPERVISION_ALLOWED_LATENESS_MS, 'fixture must be beyond allowed lateness');
  refusal({
    key: 'w04-late-out', owner, agent, code,
    at: closed - 1_000,
    requestKey: 'phantom',
  });
  db.prepare(
    `UPDATE supervision_inbox SET arrived_at = ?, event_at = ? WHERE logical_key = 'w04-late-out'`,
  ).run(arrived, closed - 1_000);
  const lateBefore = lateCount();
  runAll(opts);
  assert.ok(lateCount() > lateBefore, 'beyond-lateness branch must bump late');
  const after = JSON.parse(metaRow().state) as { late_within?: number; late_beyond?: number };
  assert.ok((after.late_beyond ?? 0) >= 1, 'beyond branch must set late_beyond');
  assert.equal(after.late_within ?? 0, 0, 'beyond branch must not set late_within');
  assert.equal(incidents('S5').length, before, 'no phantom episode');
  assert.equal(openIncidents('S5').length, 0);
});

// ——— W05 backlog while quiet ————————————————————————————————————————

test('W05: backlog while quiet freezes resolve; S4 partial lower bound opens', () => {
  // Wrong variant: omit the backlog guard. The processed row's event_at is past
  // the original over-limit hour, so tickQuiet would resolve without backlog.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-w05';
  const agent = 'a-w05';
  const overAt = Date.parse('2026-01-01T10:15:00Z');
  // Known-only over-limit hour (no unknown/partial blocker).
  usage({
    key: 'w05-big', owner, agent, at: overAt,
    tokensIn: S4_LIMIT, tokensOut: 1, turnKey: 't', attemptKey: 'a',
    turnEndAt: overAt,
  });
  runAll();
  assert.equal(openIncidents('S4').length, 1, 'known over-limit opens');
  const inc = openIncidents('S4')[0]!;

  db.prepare(`UPDATE supervision_incidents SET state = 'quiet', updated_at = ? WHERE id = ?`)
    .run(overAt, inc.id);
  // quiet_since far enough in the past that a resolve would succeed without backlog.
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('__incmeta__:S4', ?, ?, ?)
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
  ).run(owner, agent, JSON.stringify({ quiet_since: 1_000 }));

  // Tick time via processed row: past the over-limit hour so prune clears it.
  const pastHour = overAt + 3_600_000 + 60_000;
  usage({
    key: 'w05-other', owner, agent: 'other-agent', at: pastHour,
    tokensIn: 1, tokensOut: 1, turnKey: 'o', attemptKey: 'o',
    turnEndAt: pastHour,
  });
  wake({ key: 'w05-backlog', owner, agent: 'other', causeKey: 'c', at: pastHour + 50 });
  const seqs = db.prepare(`SELECT seq, logical_key FROM supervision_inbox ORDER BY seq`).all() as Array<{ seq: number; logical_key: string }>;
  const afterBig = seqs.find((s) => s.logical_key === 'w05-big')!.seq;
  db.prepare(
    `INSERT INTO supervision_cursor (name, last_seq) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET last_seq = excluded.last_seq`,
  ).run(SUPERVISION_CURSOR_NAME, afterBig);

  // Process only the other-agent usage; wake remains as backlog.
  // newestEventAt (= pastHour) drives tickQuiet — past the over-limit hour.
  evaluateStep({
    maxRows: 1, budgetMs: 60_000, detector: detector(),
  });
  const wakeLeft = (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_inbox i
       WHERE i.logical_key = 'w05-backlog'
         AND i.seq > (SELECT last_seq FROM supervision_cursor WHERE name = ?)`,
  ).get(SUPERVISION_CURSOR_NAME) as { n: number }).n;
  assert.ok(wakeLeft > 0, 'must assert before consuming the backlog row');
  const during = db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`)
    .get(inc.id) as { state: string };
  assert.equal(during.state, 'quiet', 'backlog alone must freeze resolve');
});

// ——— W06 clock jump with an open incident ————————————————————————————

test('W06: coverage watermark never moves backwards; clock jump with open incident', () => {
  // Wrong variant that fails this test: never advancing the idle clock (only
  // the watermark assertion), so an open incident is never aged by ticks.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-w06';
  const agent = 'a-w06';
  const code = 'authz.denied:w06';
  const t0 = 6_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `w06-r${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  assert.equal(openIncidents('S5').length, 1);
  assert.equal(coverage('S5', owner), t0 + S5_REFUSAL_THRESHOLD - 1);

  // Older event after open incident: watermark must not move backwards.
  refusal({
    key: 'w06-old', owner, agent, code, at: t0 - 10_000, requestKey: 'old',
  });
  runAll(opts);
  assert.equal(coverage('S5', owner), t0 + S5_REFUSAL_THRESHOLD - 1, 'watermark not backwards');
  assert.equal(openIncidents('S5').length, 1, 'open incident survives clock-order jump');

  // Advance the idle clock: open incident ages to quiet then resolved.
  const id = openIncidents('S5')[0]!.id as string;
  ageS5To('resolved', t0, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
});

// ——— W07 quiet cycle via real ticks ——————————————————————————————————

test('W07: quiet → violation → quiet → resolve via ticks: same id; later = new id', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-w07';
  const agent = 'a-w07';
  const code = 'authz.denied:x';
  const t0 = 7_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `w07-r${i}`, owner, agent, code, at: t0 + i, requestKey: `req-${i}` });
  }
  runAll(opts);
  assert.equal(openIncidents('S5').length, 1);
  const id1 = openIncidents('S5')[0]!.id as string;

  ageS5To('quiet', t0, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id1) as { state: string }).state,
    'quiet',
  );

  // New threshold crossing while quiet → same id, active again.
  const refireAt = t0 + SHORT_S5_MS + 200;
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({
      key: `w07-refire-${i}`, owner, agent, code,
      at: refireAt + i, requestKey: `req-refire-${i}`,
    });
  }
  runAll(opts);
  const open = openIncidents('S5');
  assert.equal(open.length, 1);
  assert.equal(open[0]!.id, id1);
  assert.equal(open[0]!.state, 'active');

  // Quiet + resolve via ticks again.
  ageS5To('resolved', refireAt, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id1) as { state: string }).state,
    'resolved',
  );
  const meta = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const closedUntil = (JSON.parse(meta.state) as { closed_until: number }).closed_until;

  const tLater = closedUntil + 1;
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({
      key: `w07-new-${i}`, owner, agent, code,
      at: tLater + i, requestKey: `new-${i}`,
    });
  }
  runAll(opts);
  const open2 = openIncidents('S5');
  assert.equal(open2.length, 1);
  assert.notEqual(open2[0]!.id, id1);
});

// ——— W08 restart (start marker) inside quiet ——————————————————————————

test('W08: restart inside quiet window keeps incident open (start marker)', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-w08';
  const agent = 'a-w08';
  const code = 'authz.denied:r';
  const t0 = 8_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `w08-r${i}`, owner, agent, code, at: t0 + i, requestKey: `req-${i}` });
  }
  runAll(opts);
  const id = openIncidents('S5')[0]!.id as string;
  ageS5To('quiet', t0, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
  );

  // Restart evaluator → new start marker after quiet_since → resolve frozen.
  const stop = startSupervision('observe', {
    intervalMs: 60_000,
    evaluate: () => ({ more: false, backlog: 0, processed: 0 }),
  });
  stop();
  const obs = readObservation({ prepare: (sql: string) => db.prepare(sql) } as never);
  assert.ok(obs.startedAt !== undefined && obs.startedAt > 0);

  tickQuiet(t0 + SHORT_S5_MS + 100 + SHORT_S5_MS + 100, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
    'restart start marker freezes resolve',
  );
});

// ——— W09 several threshold crossings at equal timestamps ————————————

test('W09: several equal-timestamp threshold crossings → stable distinct ids', () => {
  clearAll();
  const owner = 'u-w09';
  const t = 9_000_000;
  // Three agents each cross S3 at the same timestamp.
  for (const agent of ['a', 'b', 'c']) {
    for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
      outcome({
        key: `w09-${agent}-${i}`, owner, agent, at: t,
        outcome: 'failed_terminal', workKey: `work-${agent}-${i}`,
      });
    }
  }
  runAll();
  const rows = incidents('S3');
  assert.equal(rows.length, 3);
  const ids = new Set(rows.map((r) => r.id));
  assert.equal(ids.size, 3, 'no colliding ids');
  for (const agent of ['a', 'b', 'c']) {
    const crossSeq = (db.prepare(
      `SELECT seq FROM supervision_inbox WHERE logical_key = ?`,
    ).get(`w09-${agent}-2`) as { seq: number }).seq;
    assert.ok(ids.has(makeIncidentId('S3', owner, agent, crossSeq)));
  }
});

// ——— W10 S3 via real hooks ————————————————————————————————————————————

test('W10: S3 outcome kinds via hookOutcome', () => {
  clearAll();
  const owner = 'u-w10';
  const agent = 'a-w10';
  const t0 = 10_000_000;
  const nonTerminal = ['retry_recovered', 'quota', 'planned_stop', 'restart_interrupted', 'unknown'] as const;
  for (let i = 0; i < nonTerminal.length; i++) {
    hookOutcome({
      ownerUserId: owner, agent, workKey: `nt-${i}`,
      outcome: nonTerminal[i]!, eventAt: t0 + i,
    });
  }
  runAll();
  assert.equal(openIncidents('S3').length, 0);

  for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
    hookOutcome({
      ownerUserId: owner, agent, workKey: `ft-${i}`,
      outcome: 'failed_terminal', eventAt: t0 + 100 + i,
    });
  }
  runAll();
  assert.equal(openIncidents('S3').length, 1);

  hookOutcome({
    ownerUserId: owner, agent, workKey: 'ok',
    outcome: 'completed', eventAt: t0 + 200,
  });
  runAll();
  assert.equal(openIncidents('S3').length, 0);
  const resolved = incidents('S3').filter((i) => i.state === 'resolved');
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]!.resolved_reason, 'recovered');
});

// ——— W11 S2 progress via real hooks (pilot/worker) ————————————————————

test('W11: S2 cause progress via hooks resets pilot streak when worker completes', () => {
  clearAll();
  const owner = 'u-w11';
  const pilot = 'pilot-w11';
  const worker = 'worker-w11';
  const cause = 'task:shared';
  const t0 = 11_000_000;
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    hookWake({
      deliveryId: `w11-a-${i}`, ownerUserId: owner, agent: pilot,
      causeKey: cause, class: 'delivered', eventAt: t0 + i,
    });
  }
  // Worker completes the same cause → pilot streak resets.
  hookOutcome({
    ownerUserId: owner, agent: worker, workKey: cause,
    outcome: 'completed', eventAt: t0 + 100,
    progressForCause: true, causeKey: cause,
  });
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    hookWake({
      deliveryId: `w11-b-${i}`, ownerUserId: owner, agent: pilot,
      causeKey: 'cause-b', class: 'delivered', eventAt: t0 + 200 + i,
    });
  }
  runAll();
  const open = openIncidents('S2');
  assert.equal(open.length, 1);
  assert.equal(open[0]!.group_key, `${pilot}|cause-b`);
});

// ——— W12 S4 replacement and hour boundary ————————————————————————————

test('W12: S4 replacement would exceed only if added; hour boundary does not merge', () => {
  clearAll();
  const owner = 'u-w12';
  const agent = 'a-w12';
  // Replacement: first 600, replace with 500 → total 500 (under limit). Adding
  // would be 1100 and would open; replacement must not.
  usage({
    key: 'w12-a1', owner, agent, at: Date.parse('2026-01-01T10:20:00Z'),
    tokensIn: 600, tokensOut: 0, turnKey: 'turn-1', attemptKey: 'att-1a',
    turnEndAt: Date.parse('2026-01-01T10:20:00Z'),
  });
  usage({
    key: 'w12-a1b', owner, agent, at: Date.parse('2026-01-01T10:25:00Z'),
    tokensIn: 500, tokensOut: 0, turnKey: 'turn-1', attemptKey: 'att-1b',
    turnEndAt: Date.parse('2026-01-01T10:25:00Z'),
  });
  runAll();
  assert.equal(openIncidents('S4').length, 0, 'replacement must not sum as add');

  // Null then known for same turn → no unknown left; under limit.
  clearAll();
  usage({
    key: 'w12-null', owner, agent, at: Date.parse('2026-01-01T10:15:00Z'),
    tokensIn: null, tokensOut: null, turnKey: 'turn-n', attemptKey: 'n1',
  });
  usage({
    key: 'w12-known', owner, agent, at: Date.parse('2026-01-01T10:16:00Z'),
    tokensIn: 100, tokensOut: 50, turnKey: 'turn-n', attemptKey: 'n2',
  });
  runAll();
  assert.equal(openIncidents('S4').length, 0);

  // Attempts at 10:59 and 11:01 of one turn ending 11:01 land in 11:00 hour.
  clearAll();
  const end = Date.parse('2026-01-01T11:01:00Z');
  usage({
    key: 'w12-span-a', owner, agent, at: Date.parse('2026-01-01T10:59:00Z'),
    tokensIn: S4_LIMIT - 10, tokensOut: 0, turnKey: 'turn-span', attemptKey: 's1',
    turnEndAt: end,
  });
  usage({
    key: 'w12-span-b', owner, agent, at: Date.parse('2026-01-01T11:01:00Z'),
    tokensIn: 20, tokensOut: 0, turnKey: 'turn-span', attemptKey: 's2',
    turnEndAt: end,
  });
  runAll();
  // Same turn replaced → 20 tokens in 11:00 bucket, under limit.
  assert.equal(openIncidents('S4').length, 0);

  // Cross-hour event_at vs turnEndAt with NO clearAll between the two inputs.
  // Wrong variant: bucket by event_at → both land in 10:00 and sum over limit.
  // turnEndAt bucketing: first in 11:00, second in 12:00, each under → no open.
  clearAll();
  usage({
    key: 'w12-cross', owner, agent,
    at: Date.parse('2026-01-01T10:30:00Z'),
    tokensIn: S4_LIMIT - 20, tokensOut: 0, turnKey: 'cross-a', attemptKey: 'c1',
    turnEndAt: Date.parse('2026-01-01T11:15:00Z'),
  });
  usage({
    key: 'w12-cross2', owner, agent,
    at: Date.parse('2026-01-01T10:45:00Z'),
    tokensIn: 30, tokensOut: 0, turnKey: 'cross-b', attemptKey: 'c2',
    turnEndAt: Date.parse('2026-01-01T12:15:00Z'),
  });
  runAll();
  assert.equal(
    openIncidents('S4').length, 0,
    'no clearAll between cross-hour inputs; turnEndAt buckets stay under limit',
  );

  // Hour-boundary case that fails if buckets merge: each hour just under limit.
  clearAll();
  usage({
    key: 'w12-h1', owner, agent, at: Date.parse('2026-01-01T10:50:00Z'),
    tokensIn: S4_LIMIT - 1, tokensOut: 0, turnKey: 'h1', attemptKey: 'h1',
    turnEndAt: Date.parse('2026-01-01T10:50:00Z'),
  });
  usage({
    key: 'w12-h2', owner, agent, at: Date.parse('2026-01-01T11:05:00Z'),
    tokensIn: S4_LIMIT - 1, tokensOut: 0, turnKey: 'h2', attemptKey: 'h2',
    turnEndAt: Date.parse('2026-01-01T11:05:00Z'),
  });
  runAll();
  assert.equal(openIncidents('S4').length, 0, 'separate hours must not merge over limit');
});

// ——— B1: quiet/resolve, gaps, last-row of burst ——————————————————————

test('B1: active → quiet → resolved by empty-inbox ticks', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-b1';
  const agent = 'a-b1';
  const code = 'authz.denied:b1';
  const t0 = 20_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `b1-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  const id = openIncidents('S5')[0]!.id as string;
  ageS5To('quiet', t0, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
  );
  ageS5To('resolved', t0, SHORT_S5_MS, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
});

test('B1: hook failure gap inside quiet window keeps incident open', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-b1g';
  const agent = 'a-b1g';
  const code = 'authz.denied:gap';
  const t0 = 21_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `b1g-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  const id = openIncidents('S5')[0]!.id as string;
  const quietAt = t0 + SHORT_S5_MS + 100;
  ageS5To('quiet', t0, SHORT_S5_MS, opts);
  // Gap inside the quiet window (after quiet_since = first quiet tick).
  recordObservationGap(quietAt + 50);
  tickQuiet(quietAt + SHORT_S5_MS + 100, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
    'gap after quiet_since blocks that resolution (window restarts)',
  );
});

test('B1: last row of a burst can enter quiet (backlog = rows after current)', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-b1b';
  const agent = 'a-b1b';
  const code = 'authz.denied:burst';
  const t0 = 22_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `b1b-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  // One more refusal well after the window so the window drops below threshold
  // on that last row — backlog-after-current must be 0 so quiet can enter.
  refusal({
    key: 'b1b-later', owner, agent, code,
    at: t0 + SHORT_S5_MS + 100, requestKey: 'r-later',
  });
  runAll(opts);
  const row = openIncidents('S5')[0];
  // After processing the late refusal, only 1 key remains → below threshold → quiet.
  assert.ok(row);
  assert.equal(row.state, 'quiet', 'last row of burst may enter quiet');
});

test('B1: observe failure records a gap and never throws', () => {
  clearAll();
  observe('test.gap', () => { throw new Error('boom'); });
  const obs = readObservation({ prepare: (sql: string) => db.prepare(sql) } as never);
  assert.ok(obs.gaps.length >= 1);
});

// ——— F1: old persisted detector state ————————————————————————————————

test('F1: old S3 state without countingRuns still processes; cursor advances', () => {
  clearAll();
  const owner = 'u-f1';
  const agent = 'a-f1';
  // Persist the pre-B2 S3 shape (streak + lastWorkKey only).
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('S3', ?, ?, ?)`,
  ).run(owner, agent, JSON.stringify({ streak: 2, lastWorkKey: 'old-w' }));
  outcome({
    key: 'f1-new', owner, agent, at: 100, outcome: 'failed_terminal', workKey: 'new-w',
    runId: 'run-f1', runVersion: 1,
  });
  // Later evidence that must still be evaluated after the upgrade path.
  outcome({
    key: 'f1-later', owner, agent, at: 200, outcome: 'completed', workKey: 'later-ok',
  });
  assert.doesNotThrow(() => runAll());
  const tip = (db.prepare(
    `SELECT last_seq AS n FROM supervision_cursor WHERE name = ?`,
  ).get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0;
  const maxSeq = (db.prepare(`SELECT MAX(seq) AS n FROM supervision_inbox`).get() as { n: number | null }).n ?? 0;
  assert.equal(tip, maxSeq, 'cursor advances past the upgraded failure');
  // Streak hit threshold on the new failure, then completed recovered it.
  assert.equal(openIncidents('S3').length, 0);
  assert.ok(incidents('S3').some((i) => i.state === 'resolved'));
});

test('F1: old S3 streak without run history does not invent S6 attribution', () => {
  // Wrong variant: empty countingRuns + streak 2, then run A failure → S6 = A.
  // Migration pads unknown (null) entries for the pre-migration failures.
  clearAll();
  const owner = 'u-f1attr';
  const agent = 'a-f1attr';
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('S3', ?, ?, ?)`,
  ).run(owner, agent, JSON.stringify({ streak: 2, lastWorkKey: 'old-w' }));
  outcome({
    key: 'f1attr-3', owner, agent, at: 100, outcome: 'failed_terminal', workKey: 'new-w',
    runId: 'run-a', runVersion: 1,
  });
  runAll();
  assert.equal(openIncidents('S3').length, 1);
  const id = openIncidents('S3')[0]!.id as string;
  assert.equal(
    s6RunAttachment(db as never, owner, id),
    null,
    'pre-migration unknown failures must block attribution to the next run',
  );
});

test('F1: malformed detector state for a key is reset, never thrown', () => {
  // Wrong variant on base: invalid JSON throws and stalls the evaluator.
  clearAll();
  const owner = 'u-f1m';
  const agent = 'a-f1m';
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('S3', ?, ?, ?)`,
  ).run(owner, agent, 'not-json{{{');
  outcome({
    key: 'f1m-1', owner, agent, at: 1, outcome: 'failed_terminal', workKey: 'w1',
  });
  assert.doesNotThrow(() => runAll());
  assert.equal(openIncidents('S3').length, 0, 'streak starts fresh from fallback');
});

test('F1: nested wakes [null] / non-numeric at are dropped; cursor advances', () => {
  // Wrong variant: wakes: [null] passes Array.isArray then throws on w.at.
  clearAll();
  const owner = 'u-f1nest';
  const agent = 'a-f1nest';
  const cause = 'task:nest';
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('S2', ?, ?, ?)`,
  ).run(owner, `${agent}|${cause}`, JSON.stringify({
    wakes: [null, { id: 'bad', at: 'nope' }, { id: 'ok', at: 1_000 }],
    newestAt: 1_000,
  }));
  wake({ key: 'f1nest-2', owner, agent, causeKey: cause, at: 1_001 });
  assert.doesNotThrow(() => runAll());
  const tip = (db.prepare(
    `SELECT last_seq AS n FROM supervision_cursor WHERE name = ?`,
  ).get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0;
  const maxSeq = (db.prepare(`SELECT MAX(seq) AS n FROM supervision_inbox`).get() as { n: number | null }).n ?? 0;
  assert.equal(tip, maxSeq, 'cursor advances past nested-malformed state');
});

test('F1: incident meta JSON null is empty; S5 refusal still advances cursor', () => {
  // Wrong variant: JSON.parse('null') cast to IncidentMeta → markLateIfClosed
  // throws on meta.closed_until and the evaluator rolls back the cursor.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f1null';
  const agent = 'a-f1null';
  const code = 'authz.denied:null-meta';
  const group = `${agent}|${code}`;
  const t0 = 54_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `f1n-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  ageS5To('resolved', t0, SHORT_S5_MS, opts);
  assert.equal(openIncidents('S5').length, 0);
  db.prepare(
    `UPDATE supervision_detector_state SET state = ?
      WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).run('null', `__incmeta__:S5`, owner, group);
  const closedAt = t0 + SHORT_S5_MS + 100 + SHORT_S5_MS + 100;
  refusal({
    key: 'f1n-late', owner, agent, code,
    at: closedAt - 1_000,
    requestKey: 'late-after-null-meta',
  });
  db.prepare(
    `UPDATE supervision_inbox SET arrived_at = ?, event_at = ? WHERE logical_key = 'f1n-late'`,
  ).run(closedAt + SUPERVISION_ALLOWED_LATENESS_MS + 60_000, closedAt - 1_000);
  assert.doesNotThrow(() => runAll(opts));
  const tip = (db.prepare(
    `SELECT last_seq AS n FROM supervision_cursor WHERE name = ?`,
  ).get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0;
  const maxSeq = (db.prepare(`SELECT MAX(seq) AS n FROM supervision_inbox`).get() as { n: number | null }).n ?? 0;
  assert.equal(tip, maxSeq, 'cursor advances past null incident meta');
});

test('F1: corrupt S3 streak is capped to threshold; migrate does not pad huge arrays', () => {
  // Wrong variant: while (countingRuns.length < streak) with streak 1e9 OOMs /
  // hangs the evaluator on the next outcome.
  clearAll();
  const owner = 'u-f1streak';
  const agent = 'a-f1streak';
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('S3', ?, ?, ?)`,
  ).run(owner, agent, JSON.stringify({ streak: 1_000_000_000, lastWorkKey: 'old-w' }));
  outcome({
    key: 'f1s-new', owner, agent, at: 100, outcome: 'failed_terminal', workKey: 'new-w',
    runId: 'run-f1s', runVersion: 1,
  });
  assert.doesNotThrow(() => runAll());
  const tip = (db.prepare(
    `SELECT last_seq AS n FROM supervision_cursor WHERE name = ?`,
  ).get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0;
  const maxSeq = (db.prepare(`SELECT MAX(seq) AS n FROM supervision_inbox`).get() as { n: number | null }).n ?? 0;
  assert.equal(tip, maxSeq, 'cursor advances after capped streak migrate');
  const st = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = 'S3' AND owner_user_id = ? AND group_key = ?`,
  ).get(owner, agent) as { state: string };
  const parsed = JSON.parse(st.state) as { streak: number; countingRuns: unknown[] };
  assert.ok(parsed.streak <= S3_FAILURE_THRESHOLD + 1, 'streak must stay near threshold after one new failure');
  assert.ok(parsed.countingRuns.length <= S3_FAILURE_THRESHOLD + 1, 'countingRuns must not explode');
});

test('F1: a valid streak past the threshold keeps its mixed-run evidence', () => {
  // Wrong variant: migration truncates countingRuns to the first `threshold`
  // entries on every load — after A x threshold, B, A the B failure is gone
  // and S6 attributes the still-open streak to run A alone.
  clearAll();
  const owner = 'u-f1mix';
  const agent = 'a-f1mix';
  const t = 11_000_000;
  for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
    outcome({
      key: `f1m-a-${i}`, owner, agent, at: t + i, outcome: 'failed_terminal',
      workKey: `f1m-wa-${i}`, runId: 'run-a', runVersion: 1,
    });
  }
  outcome({
    key: 'f1m-b', owner, agent, at: t + 100, outcome: 'failed_terminal',
    workKey: 'f1m-wb', runId: 'run-b', runVersion: 1,
  });
  runAll();
  const id = openIncidents('S3')[0]!.id as string;
  assert.equal(s6RunAttachment(db as never, owner, id), null, 'A then B is mixed');
  outcome({
    key: 'f1m-a-last', owner, agent, at: t + 200, outcome: 'failed_terminal',
    workKey: 'f1m-wa-last', runId: 'run-a', runVersion: 1,
  });
  runAll();
  assert.equal(s6RunAttachment(db as never, owner, id), null, 'a later A failure must not erase B');
  const st = JSON.parse((db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = 'S3' AND owner_user_id = ? AND group_key = ?`,
  ).get(owner, agent) as { state: string }).state) as { streak: number; countingRuns: unknown[] };
  assert.equal(st.streak, S3_FAILURE_THRESHOLD + 2);
  assert.equal(st.countingRuns.length, S3_FAILURE_THRESHOLD + 2);
});

test('F1: a quiet incident whose meta is JSON null starts a new quiet window and resolves', () => {
  // Wrong variant: quiet + missing quiet_since returns forever — the incident
  // never resolves although every later tick observes it quiet.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f1nq';
  const agent = 'a-f1nq';
  const code = 'authz.denied:null-quiet';
  const t0 = 56_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `f1nq-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  ageS5To('quiet', t0, SHORT_S5_MS, opts);
  const id = openIncidents('S5')[0]!.id as string;
  db.prepare(
    `UPDATE supervision_detector_state SET state = 'null'
      WHERE signal = '__incmeta__:S5' AND owner_user_id = ? AND group_key = ?`,
  ).run(owner, `${agent}|${code}`);
  const t1 = t0 + 3 * SHORT_S5_MS;
  tickQuiet(t1, opts);
  const state = () => (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state;
  assert.equal(state(), 'quiet', 'the first tick only starts the window, it proves nothing yet');
  tickQuiet(t1 + QUIET_WINDOWS_REQUIRED * SHORT_S5_MS + 100, opts);
  assert.equal(state(), 'resolved', 'a full observed window after the restart resolves');
});

// ——— F2: S4 idle prunes stale over-limit buckets ——————————————————————

test('F2: S4 over-limit at 10:00; idle next day → quiet → resolved', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f2';
  const agent = 'a-f2';
  const at = Date.parse('2026-01-01T10:15:00Z');
  usage({
    key: 'f2-big', owner, agent, at,
    tokensIn: S4_LIMIT, tokensOut: 1, turnKey: 't', attemptKey: 'a',
    turnEndAt: at,
  });
  runAll();
  assert.equal(openIncidents('S4').length, 1);
  const id = openIncidents('S4')[0]!.id as string;
  // No further evidence; idle the next day must prune the 10:00 bucket and age.
  const nextDay = Date.parse('2026-01-02T12:00:00Z');
  tickQuiet(nextDay);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
  );
  tickQuiet(nextDay + 3_600_000 + 100);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
});

// ——— F3: quiet window continuity ————————————————————————————————————

test('F3: quiet_since is the tick that first observed quiet, not an earlier tip', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f3qs';
  const agent = 'a-f3qs';
  const code = 'authz.denied:qs';
  const t0 = 50_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `f3qs-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  const quietAt = t0 + SHORT_S5_MS + 100;
  tickQuiet(quietAt, opts);
  const meta = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const qs = (JSON.parse(meta.state) as { quiet_since: number }).quiet_since;
  assert.equal(qs, quietAt, 'quiet_since must be the quiet tick, not coverage tip');
  assert.ok(qs > t0 + S5_REFUSAL_THRESHOLD, 'must not be backdated to the last refusal');
});

test('F3: restart inside window then a full clean window resolves', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f3r';
  const agent = 'a-f3r';
  const code = 'authz.denied:restart';
  const t0 = 51_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `f3r-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  const id = openIncidents('S5')[0]!.id as string;
  const quietAt = t0 + SHORT_S5_MS + 100;
  tickQuiet(quietAt, opts);
  // Restart after quiet entry: blocks that resolution, restarts the window.
  markSupervisionStarted(quietAt + 50);
  const blockedAt = quietAt + SHORT_S5_MS + 100;
  tickQuiet(blockedAt, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
    'gap/start inside window blocks that resolve',
  );
  const meta = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const qs = (JSON.parse(meta.state) as { quiet_since: number }).quiet_since;
  assert.ok(qs >= quietAt + 50, 'quiet_since restarts after the start marker');
  // A full clean window after the restart resolves.
  tickQuiet(qs + SHORT_S5_MS + 100, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
});

test('F3: gap after quiet window but before resolve tick keeps incident open', () => {
  // Wrong variant: quietRestartAt only scans through quiet_since + windowMs.
  // Example: quiet 10:00, window 5 min, gap 10:06, tick 10:07 must stay quiet.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f3gap';
  const agent = 'a-f3gap';
  const code = 'authz.denied:after-window';
  const t0 = 52_000_000;
  const opts = { s5WindowMs: SHORT_S5_MS };
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `f3g-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts);
  const id = openIncidents('S5')[0]!.id as string;
  const quietAt = t0 + SHORT_S5_MS + 100; // ~10:00 analogue
  tickQuiet(quietAt, opts);
  // Gap after the quiet window end, before the resolve tick.
  const gapAt = quietAt + SHORT_S5_MS + 1_000; // 10:06 analogue
  recordObservationGap(gapAt);
  const resolveTick = gapAt + 1_000; // 10:07 analogue
  tickQuiet(resolveTick, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
    'gap before resolution tick must block that resolve',
  );
  const meta = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const qs = (JSON.parse(meta.state) as { quiet_since: number }).quiet_since;
  assert.ok(qs > gapAt, 'quiet_since restarts after the post-window gap');
  tickQuiet(qs + SHORT_S5_MS + 100, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
});

test('F3: backlog-draining tick ages quiet by wall time so a post-row gap stays open', () => {
  // Wrong variant: after draining, tickQuiet(newestEventAt) — cutoff is the
  // drained row's event_at (10:05:30), so a gap at 10:06 is invisible and the
  // quiet window resolves. Must drive evaluateStep with a non-empty inbox
  // (not an empty-inbox tickQuiet that already uses wallNow).
  // Production observe stamps gaps with Date.now(), so the quiet timeline is
  // anchored to wall clock: quiet ~10:00, window end ~10:05, write-fail ~10:06,
  // drained row ~10:05:30, evaluate now ~10:07.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f3drain';
  const agent = 'a-f3drain';
  const code = 'authz.denied:drain-cutoff';
  const opts = { s5WindowMs: SHORT_S5_MS };
  const wallAt = Date.now();
  const quietAt = wallAt - SHORT_S5_MS - 2_000; // ~10:00
  const t0 = quietAt - SHORT_S5_MS - 100;
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `f3d-${i}`, owner, agent, code, at: t0 + i, requestKey: `r-${i}` });
  }
  runAll(opts, t0 + S5_REFUSAL_THRESHOLD);
  const id = openIncidents('S5')[0]!.id as string;
  tickQuiet(quietAt, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
  );
  // Inbox-write failure (~10:06): production observe → recordObservationGap(Date.now()).
  observe('f3.drain_gap', () => {
    db.exec(`ALTER TABLE supervision_inbox RENAME TO supervision_inbox_f3drain`);
    try {
      hookUsage({
        missionId: 'm-f3d',
        turnKey: 't-f3d',
        attemptKey: `f3d-gap-${wallAt}`,
        ownerUserId: owner,
        agent: 'gap-agent',
        tokensIn: 1,
        tokensOut: 1,
        turnEndAt: wallAt,
        eventAt: wallAt,
      });
    } finally {
      db.exec(`ALTER TABLE supervision_inbox_f3drain RENAME TO supervision_inbox`);
    }
  });
  const afterGap = Date.now();
  // Unrelated row stamped ~10:05:30 (after quiet window end, before the gap).
  const drainedAt = quietAt + SHORT_S5_MS + 500;
  assert.ok(drainedAt < afterGap, 'drained row must sit before the write-fail gap');
  usage({
    key: 'f3d-unrelated', owner, agent: 'other-agent', at: drainedAt,
    tokensIn: 1, tokensOut: 1, turnKey: 't-u', attemptKey: 'a-u', turnEndAt: drainedAt,
  });
  const resolveNow = afterGap + 1_000; // ~10:07
  const r = evaluateStep({
    maxRows: 500, budgetMs: 60_000, detector: detector(opts), now: resolveNow,
  });
  assert.ok(r.processed >= 1, 'tick must drain the unrelated row (non-empty inbox)');
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
    'wall-time cutoff must see the 10:06 gap; row event_at cutoff would resolve',
  );
});

test('F3: a final same-group row before a known gap does not resolve across that gap', () => {
  // Wrong variant: the row-driven quiet check scans gaps only through the
  // row's event_at (10:05:30). A single refusal of the same S5 group stays
  // below threshold, calls noteQuietOpportunity with the row time, the gap at
  // 10:06 is invisible and the incident resolves before the wall-time tick.
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f3same';
  const agent = 'a-f3same';
  const code = 'authz.denied:same-group-cutoff';
  const opts = { s5WindowMs: SHORT_S5_MS };
  const wallAt = Date.now();
  const quietAt = wallAt - SHORT_S5_MS - 2_000; // ~10:00
  const t0 = quietAt - SHORT_S5_MS - 100;
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `f3s-${i}`, owner, agent, code, at: t0 + i, requestKey: `rs-${i}` });
  }
  runAll(opts, t0 + S5_REFUSAL_THRESHOLD);
  const id = openIncidents('S5')[0]!.id as string;
  tickQuiet(quietAt, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
  );
  // Inbox-write failure (~10:06) through production observe -> recordObservationGap(Date.now()).
  observe('f3.same_group_gap', () => {
    db.exec(`ALTER TABLE supervision_inbox RENAME TO supervision_inbox_f3same`);
    try {
      hookUsage({
        missionId: 'm-f3s', turnKey: 't-f3s', attemptKey: `f3s-gap-${wallAt}`, ownerUserId: owner,
        agent: 'gap-agent', tokensIn: 1, tokensOut: 1, turnEndAt: wallAt, eventAt: wallAt,
      });
    } finally {
      db.exec(`ALTER TABLE supervision_inbox_f3same RENAME TO supervision_inbox`);
    }
  });
  const afterGap = Date.now();
  // One refusal of the same group stamped ~10:05:30: after the quiet end, before the gap.
  const drainedAt = quietAt + SHORT_S5_MS + 500;
  assert.ok(drainedAt < afterGap, 'drained row must sit before the write-fail gap');
  refusal({ key: 'f3s-last', owner, agent, code, at: drainedAt, requestKey: 'rs-last' });
  const r = evaluateStep({
    maxRows: 500, budgetMs: 60_000, detector: detector(opts), now: afterGap + 1_000,
  });
  assert.ok(r.processed >= 1, 'tick must drain the same-group row');
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
    'a gap recorded before the evaluation blocks the row-time resolve',
  );
});

test('F3: failing inbox write via observe records a gap', () => {
  // Wrong variant: test-side `if (!ok) throw` after recordEvidence — that would
  // still record a gap even when production hooks omit requireEvidence.
  // Assert via production hookUsage → requireEvidence inside observe.
  clearAll();
  resetObservationMemory();
  observe('f3.evidence_gap', () => {
    db.exec(`ALTER TABLE supervision_inbox RENAME TO supervision_inbox_f3bak`);
    try {
      hookUsage({
        missionId: 'm-f3',
        turnKey: 't-f3',
        attemptKey: `f3-gap-${Date.now()}`,
        ownerUserId: 'u-f3',
        agent: 'a-f3',
        tokensIn: 1,
        tokensOut: 1,
        turnEndAt: 1,
        eventAt: 1,
      });
    } finally {
      db.exec(`ALTER TABLE supervision_inbox_f3bak RENAME TO supervision_inbox`);
    }
  });
  const handle = { prepare: (sql: string) => db.prepare(sql) } as never;
  const now = Date.now();
  assert.equal(
    quietBlockedByObservation(handle, now - 60_000, now + 60_000),
    true,
    'production requireEvidence failure must record a gap that blocks quiet',
  );
});

// ——— F6: quiet pass must not starve later signals ————————————————————

test('F6: 64 S1 waiting + one S2 still goes quiet', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f6';
  // 64 S1 journal episodes waiting for explicit recovery (oldest).
  for (let i = 0; i < 64; i++) {
    outcome({
      key: `f6-s1-${i}`, owner, agent: 'a', at: 1000 + i,
      outcome: 'failed_terminal', workKey: `wk-${i}`, brake: 'crash_loop_ceiling',
    });
  }
  // One S2 incident that can go quiet once its window ages.
  const t0 = Date.parse('2026-01-01T10:00:00Z');
  for (let i = 0; i < S2_WAKE_THRESHOLD; i++) {
    wake({
      key: `f6-s2-${i}`, owner, agent: 'pilot', causeKey: 'cause-f6', at: t0 + i,
    });
  }
  runAll({ s2WindowMs: SHORT_S2_MS });
  assert.equal(openIncidents('S1').length, 64);
  assert.equal(openIncidents('S2').length, 1);
  const s2id = openIncidents('S2')[0]!.id as string;
  tickQuiet(t0 + SHORT_S2_MS + 100, { s2WindowMs: SHORT_S2_MS });
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(s2id) as { state: string }).state,
    'quiet',
    'S2 must age even when 64 S1 episodes fill a global oldest-64 list',
  );
});

test('F6: S1 recovery matches work key literally and case-sensitively', () => {
  // Wrong variant: unescaped LIKE / case-insensitive match resolves task:abc|… from task:ABC.
  clearAll();
  const owner = 'u-f6s1';
  outcome({
    key: 'f6-abc', owner, agent: 'a', at: 1, outcome: 'failed_terminal',
    workKey: 'task:abc', brake: 'verification_cap',
  });
  runAll();
  assert.equal(openIncidents('S1').length, 1);
  const id = openIncidents('S1')[0]!.id as string;
  // Completing a differently-cased work key must not recover the episode.
  outcome({
    key: 'f6-ABC-ok', owner, agent: 'a', at: 2, outcome: 'completed', workKey: 'task:ABC',
  });
  runAll();
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'active',
    'task:ABC must not resolve task:abc|verification_cap',
  );
  outcome({
    key: 'f6-abc-ok', owner, agent: 'a', at: 3, outcome: 'completed', workKey: 'task:abc',
  });
  runAll();
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'resolved',
  );
});

test('F6: 64 sustained S5 + idle 65th still ages', () => {
  // Wrong variant: only the oldest 64 of a signal are examined; the 65th never quiets
  // even across repeated ticks (no persisted round-robin cursor past the cap).
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f6page';
  const opts = { s5WindowMs: SHORT_S5_MS };
  const t0 = 53_000_000;
  for (let g = 0; g < 65; g++) {
    const agent = `a-f6p-${g}`;
    const code = `authz.denied:p${g}`;
    for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
      refusal({
        key: `f6p-${g}-${i}`, owner, agent, code, at: t0 + g * 100 + i, requestKey: `r-${g}-${i}`,
      });
    }
  }
  runAll(opts);
  assert.equal(openIncidents('S5').length, 65);
  const lastGroup = `a-f6p-64|authz.denied:p64`;
  const lastId = (db.prepare(
    `SELECT id FROM supervision_incidents WHERE signal = 'S5' AND group_key = ?`,
  ).get(lastGroup) as { id: string }).id;
  // With short window and tick far ahead, every group's keys prune below threshold.
  // Cap is 64/tick; a second tick must continue the cursor to reach the 65th.
  const tickAt = t0 + SHORT_S5_MS + 10_000;
  tickQuiet(tickAt, opts);
  tickQuiet(tickAt, opts);
  const lastState = (db.prepare(
    `SELECT state FROM supervision_incidents WHERE id = ?`,
  ).get(lastId) as { state: string }).state;
  assert.notEqual(lastState, 'active', 'round-robin must age the 65th S5 incident too');
  const stillActive = (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_incidents
      WHERE signal = 'S5' AND state = 'active' AND owner_user_id = ?`,
  ).get(owner) as { n: number }).n;
  assert.equal(stillActive, 0, 'all 65 S5 incidents must leave active via capped idle aging');
});

test('F6: 2000 open S5 — one idle tick touches at most QUIET_TICK_LIMIT (writes)', async () => {
  // Wrong variant: listOpenIncidentsBySignalPaged materializes every open S2/S4/S5
  // and saveState/noteQuiet rewrites all of them inside one IMMEDIATE transaction.
  const { QUIET_TICK_LIMIT } = await import('./incidents.js');
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f6cap';
  const opts = { s5Threshold: 1, s5WindowMs: SHORT_S5_MS };
  const t0 = 60_000_000;
  const N = 2000;
  for (let g = 0; g < N; g++) {
    refusal({
      key: `f6cap-${g}`, owner, agent: `a-cap-${g}`, code: `c${g}`, at: t0 + g, requestKey: `r-cap-${g}`,
    });
  }
  runAll(opts);
  assert.equal(openIncidents('S5').length, N);

  const totalChanges = (): number =>
    (db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n;
  const tickAt = t0 + SHORT_S5_MS + 10_000;
  const before = totalChanges();
  tickQuiet(tickAt, opts);
  const writes = totalChanges() - before;
  // Each aged incident: saveState + setQuiet + meta (≥1 write each). Cursor ≤ a few more.
  // Unbounded paging of 2000 would land well above QUIET_TICK_LIMIT * 8.
  assert.ok(
    writes <= QUIET_TICK_LIMIT * 8 + 16,
    `one tick must not rewrite all open incidents (writes=${writes})`,
  );
  const quieted = (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_incidents
      WHERE signal = 'S5' AND state = 'quiet' AND owner_user_id = ?`,
  ).get(owner) as { n: number }).n;
  assert.ok(quieted <= QUIET_TICK_LIMIT, `quieted=${quieted} must be ≤ cap ${QUIET_TICK_LIMIT}`);
  assert.ok(quieted > 0, 'at least one incident must age');
  const stillActive = (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_incidents
      WHERE signal = 'S5' AND state = 'active' AND owner_user_id = ?`,
  ).get(owner) as { n: number }).n;
  assert.equal(stillActive, N - quieted, 'untouched incidents stay active');
});

test('F6: every ordered open-episode batch reads from an index, never a scan and temp sort', async () => {
  // Wrong variant: only the (signal, owner, group) open index exists — each
  // tick scans and sorts every open episode to find the next 64 by
  // (started_at, id) inside the immediate transaction.
  const { OPEN_BATCH_SQL } = await import('./incidents.js');
  const params: Record<string, unknown[]> = {
    listOpen: [64],
    listOpenBySignal: ['S3', 64],
    listOpenBySignalAfter: ['S3', 1, 'x', 64],
  };
  for (const [name, sql] of Object.entries(OPEN_BATCH_SQL)) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params[name]!) as Array<{ detail: string }>)
      .map((r) => r.detail).join(' | ');
    assert.match(plan, /USING INDEX idx_supervision_incidents_open_(signal_)?order/, `${name}: ${plan}`);
    assert.doesNotMatch(plan, /TEMP B-TREE/, `${name} must not sort: ${plan}`);
  }
  // ga1bcodex6 F6. Wrong variant: `started_at > ? OR (started_at = ? AND id > ?)`
  // — the index serves `signal = ?` only and SQLite walks the whole prefix
  // before the cursor. The cursor must be a range seek inside the index.
  const after = (db.prepare(`EXPLAIN QUERY PLAN ${OPEN_BATCH_SQL.listOpenBySignalAfter}`)
    .all(...params.listOpenBySignalAfter!) as Array<{ detail: string }>).map((r) => r.detail).join(' | ');
  assert.match(after, /signal=\? AND \(started_at,id\)>\(\?,\?\)/, `cursor must seek: ${after}`);
});

test('F6: repeated capped idle ticks reach every open S5 (round-robin cursor)', async () => {
  // Wrong variant: each tick restarts from the oldest 64 only; incidents past the
  // cap never age no matter how many idle ticks run.
  const { QUIET_TICK_LIMIT } = await import('./incidents.js');
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-f6rr';
  const opts = { s5Threshold: 1, s5WindowMs: SHORT_S5_MS };
  const t0 = 61_000_000;
  const N = 2000;
  for (let g = 0; g < N; g++) {
    refusal({
      key: `f6rr-${g}`, owner, agent: `a-rr-${g}`, code: `c${g}`, at: t0 + g, requestKey: `r-rr-${g}`,
    });
  }
  runAll(opts);
  assert.equal(openIncidents('S5').length, N);
  const tickAt = t0 + SHORT_S5_MS + 10_000;
  // First tick must leave a remainder (unbounded full scan would quiet all N).
  tickQuiet(tickAt, opts);
  const afterOne = (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_incidents
      WHERE signal = 'S5' AND state = 'active' AND owner_user_id = ?`,
  ).get(owner) as { n: number }).n;
  assert.equal(afterOne, N - QUIET_TICK_LIMIT, 'first tick ages exactly the cap, not the whole backlog');
  const roundsLeft = Math.ceil(afterOne / QUIET_TICK_LIMIT);
  for (let i = 0; i < roundsLeft; i++) {
    tickQuiet(tickAt, opts);
  }
  const stillActive = (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_incidents
      WHERE signal = 'S5' AND state = 'active' AND owner_user_id = ?`,
  ).get(owner) as { n: number }).n;
  assert.equal(stillActive, 0, 'further capped ticks with a persisted cursor must age every open S5');
  const lastGroup = `a-rr-${N - 1}|c${N - 1}`;
  const lastState = (db.prepare(
    `SELECT state FROM supervision_incidents WHERE signal = 'S5' AND group_key = ?`,
  ).get(lastGroup) as { state: string }).state;
  assert.notEqual(lastState, 'active', 'newest (past first-cap) incident must age via cursor wrap');
});

// ——— F7: S6 for S1, S4, S5 ——————————————————————————————————————————

test('F7: S6 attaches for S1 when counting row shares one run', () => {
  clearAll();
  const owner = 'u-f7s1';
  outcome({
    key: 'f7s1', owner, agent: 'a', at: 1, outcome: 'failed_terminal',
    workKey: 'w', brake: 'verification_cap', runId: 'run-s1', runVersion: 2,
  });
  runAll();
  const id = openIncidents('S1')[0]!.id as string;
  assert.deepEqual(s6RunAttachment(db as never, owner, id), { runId: 'run-s1', runVersion: 2 });
});

test('F7: S6 attaches for S4 when counting turns share one run', () => {
  clearAll();
  const owner = 'u-f7s4';
  const agent = 'a-f7s4';
  usage({
    key: 'f7s4', owner, agent, at: 1,
    tokensIn: S4_LIMIT, tokensOut: 1, turnKey: 't', attemptKey: 'a',
    runId: 'run-s4', runVersion: 3,
  });
  runAll();
  const id = openIncidents('S4')[0]!.id as string;
  assert.deepEqual(s6RunAttachment(db as never, owner, id), { runId: 'run-s4', runVersion: 3 });
});

test('F7: S6 attaches for S5 when counting refusals share one run', () => {
  clearAll();
  const owner = 'u-f7s5';
  const agent = 'a-f7s5';
  const code = 'authz.denied:f7';
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    recordEvidence({
      kind: 'refusal',
      logicalKey: `f7s5-${i}`,
      ownerUserId: owner,
      eventAt: 100 + i,
      data: {
        agent, code, requestKey: `req-${i}`,
        runId: 'run-s5', runVersion: 1,
      },
    });
  }
  runAll();
  const id = openIncidents('S5')[0]!.id as string;
  assert.deepEqual(s6RunAttachment(db as never, owner, id), { runId: 'run-s5', runVersion: 1 });
});

test('F7: S4 unknown-usage turn does not clear run attribution', () => {
  // Wrong variant: including unknown turns in S6 runKeys clears attachment to A.
  clearAll();
  const owner = 'u-f7mix';
  const agent = 'a-f7mix';
  const at = Date.parse('2026-01-01T10:15:00Z');
  usage({
    key: 'f7mix-a', owner, agent, at,
    tokensIn: S4_LIMIT, tokensOut: 1, turnKey: 'known-a', attemptKey: 'a1',
    turnEndAt: at, runId: 'run-a', runVersion: 1,
  });
  usage({
    key: 'f7mix-b', owner, agent, at: at + 1,
    tokensIn: null, tokensOut: null, turnKey: 'unk-b', attemptKey: 'b1',
    turnEndAt: at + 1, runId: 'run-b', runVersion: 1,
  });
  runAll();
  const id = openIncidents('S4')[0]!.id as string;
  assert.deepEqual(
    s6RunAttachment(db as never, owner, id),
    { runId: 'run-a', runVersion: 1 },
    'unknown usage of run B must not clear attribution to A',
  );
});

test('F7: S4 mixed known runs stay unattributed; all-unknown stays null', () => {
  clearAll();
  const owner = 'u-f7unk';
  const agent = 'a-f7unk';
  const at = Date.parse('2026-01-01T12:00:00Z');
  usage({
    key: 'f7u-a', owner, agent, at,
    tokensIn: S4_LIMIT / 2 + 1, tokensOut: 0, turnKey: 't-a', attemptKey: 'a',
    turnEndAt: at, runId: 'run-a', runVersion: 1,
  });
  usage({
    key: 'f7u-b', owner, agent, at: at + 1,
    tokensIn: S4_LIMIT / 2 + 1, tokensOut: 0, turnKey: 't-b', attemptKey: 'b',
    turnEndAt: at + 1, runId: 'run-b', runVersion: 1,
  });
  runAll();
  const mixedId = openIncidents('S4')[0]!.id as string;
  assert.equal(s6RunAttachment(db as never, owner, mixedId), null, 'mixed known runs → no attachment');

  clearAll();
  usage({
    key: 'f7u-only', owner, agent, at,
    tokensIn: null, tokensOut: null, turnKey: 't-u', attemptKey: 'u',
    turnEndAt: at, runId: 'run-u', runVersion: 1,
  });
  // Unknown-only evidence never opens S4 (zero tokens).
  runAll();
  assert.equal(openIncidents('S4').length, 0, 'unknown-only contributes zero tokens');
});

// ——— F8: S2 out-of-order progress ————————————————————————————————————

test('F8: late progress at 10:01 does not erase 10:02 wakes; next wake fires', () => {
  clearAll();
  const owner = 'u-f8';
  const pilot = 'pilot-f8';
  const cause = 'task:f8';
  const tWakes = Date.parse('2026-01-01T10:02:00Z');
  for (let i = 0; i < 19; i++) {
    wake({ key: `f8-${i}`, owner, agent: pilot, causeKey: cause, at: tWakes + i });
  }
  runAll();
  assert.equal(openIncidents('S2').length, 0);
  // Late progress dated before the wakes must not clear them or move newestAt back.
  outcome({
    key: 'f8-prog', owner, agent: 'worker', at: Date.parse('2026-01-01T10:01:00Z'),
    outcome: 'completed', progressForCause: true, causeKey: cause,
  });
  runAll();
  wake({ key: 'f8-20', owner, agent: pilot, causeKey: cause, at: tWakes + 100 });
  runAll();
  assert.equal(openIncidents('S2').length, 1, '20th distinct wake after late progress fires');
});

// ——— B2: S6 from counting evidence only ——————————————————————————————

test('B2: S3 runs A,A,B → no run; A,A,A → run A; non-counting B keeps A', () => {
  clearAll();
  const owner = 'u-b2';
  const agent = 'a-b2';
  outcome({
    key: 'b2-1', owner, agent, at: 1, outcome: 'failed_terminal', workKey: 'w1',
    runId: 'run-a', runVersion: 1,
  });
  outcome({
    key: 'b2-2', owner, agent, at: 2, outcome: 'failed_terminal', workKey: 'w2',
    runId: 'run-a', runVersion: 1,
  });
  outcome({
    key: 'b2-3', owner, agent, at: 3, outcome: 'failed_terminal', workKey: 'w3',
    runId: 'run-b', runVersion: 1,
  });
  runAll();
  let open = openIncidents('S3')[0]!;
  assert.equal(s6RunAttachment(db as never, owner, open.id as string), null);

  clearAll();
  for (let i = 0; i < 3; i++) {
    outcome({
      key: `b2b-${i}`, owner, agent, at: i + 1, outcome: 'failed_terminal', workKey: `x${i}`,
      runId: 'run-a', runVersion: 1,
    });
  }
  runAll();
  open = openIncidents('S3')[0]!;
  assert.deepEqual(s6RunAttachment(db as never, owner, open.id as string), {
    runId: 'run-a', runVersion: 1,
  });

  // Non-counting outcome of run B must not change attachment.
  outcome({
    key: 'b2b-quota', owner, agent, at: 10, outcome: 'quota', workKey: 'q',
    runId: 'run-b', runVersion: 1,
  });
  runAll();
  assert.deepEqual(s6RunAttachment(db as never, owner, open.id as string), {
    runId: 'run-a', runVersion: 1,
  });
});

// ——— B3: S2 owner-wide cause reset + out-of-order prune ——————————————

test('B3: pilot wakes + worker progress resets pilot; late row does not drop newer', () => {
  clearAll();
  const owner = 'u-b3';
  const pilot = 'pilot';
  const worker = 'worker';
  const cause = 'task:X';
  const t0 = Date.parse('2026-01-01T10:02:00Z');
  for (let i = 0; i < 19; i++) {
    wake({ key: `b3-${i}`, owner, agent: pilot, causeKey: cause, at: t0 + i });
  }
  runAll();
  assert.equal(openIncidents('S2').length, 0);

  // Late wake at 10:01 must not prune the 10:02 wakes; it is the 20th distinct.
  wake({
    key: 'b3-late', owner, agent: pilot, causeKey: cause,
    at: Date.parse('2026-01-01T10:01:00Z'),
  });
  runAll();
  assert.equal(openIncidents('S2').length, 1, 'late 10:01 keeps the 19 and fires as 20th');

  // Worker progress resets pilot's streak for cause X.
  outcome({
    key: 'b3-prog', owner, agent: worker, at: t0 + 200, outcome: 'completed',
    progressForCause: true, causeKey: cause,
  });
  runAll();
  assert.equal(openIncidents('S2').length, 0);
});

// ——— B4: turnEndAt bucket + unknown replacement ——————————————————————

test('B4: turnEndAt hour bucket; null→known clears unknown; mixed = partial', () => {
  clearAll();
  const owner = 'u-b4';
  const agent = 'a-b4';
  const end = Date.parse('2026-01-01T11:01:00Z');
  usage({
    key: 'b4-1', owner, agent, at: Date.parse('2026-01-01T10:59:00Z'),
    tokensIn: 400, tokensOut: 0, turnKey: 't1', attemptKey: 'a1', turnEndAt: end,
  });
  usage({
    key: 'b4-2', owner, agent, at: Date.parse('2026-01-01T11:01:00Z'),
    tokensIn: S4_LIMIT, tokensOut: 1, turnKey: 't1', attemptKey: 'a2', turnEndAt: end,
  });
  runAll();
  assert.equal(openIncidents('S4').length, 1, 'both attempts bucketed by turn end hour');

  clearAll();
  usage({
    key: 'b4-n', owner, agent, at: 1, tokensIn: null, tokensOut: null, turnKey: 'tn',
  });
  usage({
    key: 'b4-k', owner, agent, at: 2, tokensIn: 10, tokensOut: 10, turnKey: 'tn',
  });
  // Plus a still-unknown other turn → partial; under limit → no open, but
  // observationComplete false is covered by W05. Here: unknown cleared for tn.
  runAll();
  assert.equal(openIncidents('S4').length, 0);

  clearAll();
  usage({
    key: 'b4-mix-k', owner, agent, at: 3, tokensIn: S4_LIMIT, tokensOut: 1, turnKey: 'tk',
  });
  usage({
    key: 'b4-mix-u', owner, agent, at: 4, tokensIn: null, tokensOut: null, turnKey: 'tu',
  });
  runAll();
  assert.equal(openIncidents('S4').length, 1, 'partial lower bound may open');
});

// ——— B5: S1 brake in group key + resolve ——————————————————————————————

test('B5: S1 separate episodes per brake; completed/retry_recovered resolves', () => {
  clearAll();
  const owner = 'u-b5';
  const agent = 'a-b5';
  const work = 'task-brake';
  outcome({
    key: 'b5-1', owner, agent, at: 1, outcome: 'failed_terminal', workKey: work,
    brake: 'crash_loop_ceiling',
  });
  outcome({
    key: 'b5-2', owner, agent, at: 2, outcome: 'failed_terminal', workKey: work,
    brake: 'agent_restart_ceiling',
  });
  runAll();
  const rows = incidents('S1');
  assert.equal(rows.length, 2);
  const groups = new Set(rows.map((r) => r.group_key));
  assert.deepEqual(groups, new Set([
    `${work}|crash_loop_ceiling`,
    `${work}|agent_restart_ceiling`,
  ]));

  outcome({
    key: 'b5-ok', owner, agent, at: 3, outcome: 'completed', workKey: work,
  });
  runAll();
  assert.equal(openIncidents('S1').length, 0);
  assert.ok(incidents('S1').every((r) => r.state === 'resolved'));

  clearAll();
  outcome({
    key: 'b5-v', owner, agent, at: 1, outcome: 'failed_terminal', workKey: 'w2',
    brake: 'verification_cap',
  });
  runAll();
  assert.equal(openIncidents('S1').length, 1);
  outcome({
    key: 'b5-rr', owner, agent, at: 2, outcome: 'retry_recovered', workKey: 'w2',
  });
  runAll();
  assert.equal(openIncidents('S1').length, 0);
});

// ——— Testliste 1 outcome kinds ——————————————————————————————————————

test('Testliste1: outcome kinds — limit/planned/restart/idle not failed_terminal; same task thrice = one work', () => {
  clearAll();
  const owner = 'u-t1';
  const agent = 'a-t1';
  outcome({ key: 't1-q', owner, agent, at: 1, outcome: 'quota', workKey: 'task-1' });
  outcome({ key: 't1-p', owner, agent, at: 2, outcome: 'planned_stop', workKey: 'task-2' });
  outcome({ key: 't1-r', owner, agent, at: 3, outcome: 'restart_interrupted', workKey: 'task-3' });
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

  recordEvidence({
    kind: 'refusal', logicalKey: 't5-human', ownerUserId: owner, eventAt: 200,
    data: { code: 'authz.denied:x' },
  });
  runAll();
  assert.equal(openIncidents('S5').length, 0);
});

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
  const att = s6RunAttachment(db as never, owner, open[0]!.id as string);
  assert.equal(att, null, 'mixed runs → no attachment');
});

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

test('Testliste14: mixed wake batch → unassigned counter only', () => {
  clearAll();
  const day = Math.floor(Date.now() / 86_400_000);
  const before = (db.prepare(
    `SELECT count AS n FROM supervision_unassigned WHERE kind = 'wake' AND day = ?`,
  ).get(day) as { n: number } | undefined)?.n ?? 0;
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

test('Testliste18: legit retry with progress, long test, planned wait, provider limit → no S2/S3', () => {
  clearAll();
  const owner = 'u-t18';
  const agent = 'a-t18';
  const t0 = 18_000_000;
  for (let i = 0; i < 10; i++) {
    wake({ key: `t18-w-${i}`, owner, agent, causeKey: 'task:long', at: t0 + i * 60_000 });
    outcome({
      key: `t18-p-${i}`, owner, agent, at: t0 + i * 60_000 + 1,
      outcome: 'retry_recovered', progressForCause: true, causeKey: 'task:long',
    });
  }
  outcome({ key: 't18-plan', owner, agent, at: t0 + 1_000_000, outcome: 'planned_stop', workKey: 'wait' });
  outcome({ key: 't18-quota', owner, agent, at: t0 + 1_000_001, outcome: 'quota', workKey: 'lim' });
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
  assert.equal(rows[0]!.group_key, 'task-brake|crash_loop_ceiling');
});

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

// silence unused SHORT_S2 / S5_WINDOW when not referenced in every path
void SHORT_S2_MS;
void S5_WINDOW_MS;
void S2_WINDOW_MS;

test('B1: an incident of a quiet group ages while other groups keep sending evidence', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-busy';
  const opts = { s5WindowMs: SHORT_S5_MS };
  const t0 = 40_000_000;
  for (let i = 0; i < S5_REFUSAL_THRESHOLD; i++) {
    refusal({ key: `busy-a-${i}`, owner, agent: 'agent-a', code: 'authz.denied:a', at: t0 + i, requestKey: `ra-${i}` });
  }
  runAll(opts);
  assert.equal(openIncidents('S5')[0]?.state, 'active');
  // Only another agent's evidence arrives, well past agent-a's window; the inbox is never empty at a tick.
  refusal({ key: 'busy-b-1', owner, agent: 'agent-b', code: 'authz.denied:b', at: t0 + SHORT_S5_MS + 100 });
  runAll(opts);
  const a = (db.prepare(
    `SELECT state FROM supervision_incidents WHERE signal = 'S5' AND group_key LIKE '%agent-a%'`,
  ).get() as { state: string } | undefined)?.state;
  assert.notEqual(a, 'active', 'agent-a must age by the other group\'s evidence time');
});

test('B1: start mark and gap still block quiet when the database write fails', () => {
  clearAll();
  const handle = { prepare: (sql: string) => db.prepare(sql) } as never;
  const orig = db.prepare.bind(db);
  (db as { prepare: unknown }).prepare = () => { throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }); };
  try {
    assert.doesNotThrow(() => markSupervisionStarted(50_000));
    assert.doesNotThrow(() => recordObservationGap(70_000));
  } finally {
    (db as { prepare: unknown }).prepare = orig;
  }
  assert.equal(readObservation(handle).startedAt, undefined, 'nothing reached the database');
  assert.equal(quietBlockedByObservation(handle, 40_000, 60_000), true, 'window starts before the in-memory start');
  assert.equal(quietBlockedByObservation(handle, 60_000, 80_000), true, 'in-memory gap inside the window');
  assert.equal(quietBlockedByObservation(handle, 80_000, 90_000), false);
});
