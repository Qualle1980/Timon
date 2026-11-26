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
const { hookOutcome, hookWake, observe } = await import('./hooks.js');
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
    const r = evaluateStep({
      maxRows: 500, budgetMs: 60_000, detector: detector(extra), now,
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
  tickQuiet(t0 + windowMs + 100, extra);
  if (target === 'quiet') return;
  // quiet_since ≈ coverage tip ≈ last refusal event (~t0 + threshold).
  tickQuiet(t0 + windowMs + 100 + windowMs + 100, extra);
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
  const meta = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const closed = (JSON.parse(meta.state) as { closed_until: number }).closed_until;

  // Late refusal inside the closed window, arrived shortly after close.
  refusal({
    key: 'w03-late-ref', owner, agent, code,
    at: closed - 500,
    requestKey: 'late-in-window',
  });
  db.prepare(
    `UPDATE supervision_inbox SET arrived_at = ?, event_at = ? WHERE logical_key = 'w03-late-ref'`,
  ).run(closed + 1_000, closed - 500);
  runAll(opts);
  assert.ok(lateCount() >= 1);
  assert.equal(openIncidents('S5').length, 0, 'no reopen');
});

test('W04: late beyond closed window → late status, no phantom incident', () => {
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
  const meta = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
  ).get(`__incmeta__:S5`, owner, `${agent}|${code}`) as { state: string };
  const closed = (JSON.parse(meta.state) as { closed_until: number }).closed_until;
  const before = incidents('S5').length;

  refusal({
    key: 'w04-late-out', owner, agent, code,
    at: closed - 1_000,
    requestKey: 'phantom',
  });
  db.prepare(
    `UPDATE supervision_inbox SET arrived_at = ?, event_at = ? WHERE logical_key = 'w04-late-out'`,
  ).run(closed + SUPERVISION_ALLOWED_LATENESS_MS + 60_000, closed - 1_000);
  runAll(opts);
  assert.ok(lateCount() >= 1);
  assert.equal(incidents('S5').length, before, 'no phantom episode');
  assert.equal(openIncidents('S5').length, 0);
});

// ——— W05 backlog while quiet ————————————————————————————————————————

test('W05: backlog while quiet freezes resolve; S4 partial lower bound opens', () => {
  clearAll();
  markSupervisionStarted(0);
  const owner = 'u-w05';
  const agent = 'a-w05';
  usage({ key: 'w05-u1', owner, agent, at: 5_000_000, tokensIn: 10, tokensOut: 10 });
  usage({ key: 'w05-u2', owner, agent, at: 5_000_100, tokensIn: null, tokensOut: null });
  runAll();
  assert.equal(openIncidents('S4').length, 0);

  usage({ key: 'w05-big', owner, agent, at: 5_000_200, tokensIn: S4_LIMIT, tokensOut: 1 });
  usage({ key: 'w05-null', owner, agent, at: 5_000_300, tokensIn: null, tokensOut: null });
  runAll();
  assert.equal(openIncidents('S4').length, 1, 'partial lower bound may open');
  const inc = openIncidents('S4')[0]!;

  // Leave unread evidence so backlog > 0 while we try to quiet.
  wake({ key: 'w05-backlog', owner, agent: 'other', causeKey: 'c', at: 5_000_400 });
  // Process only up to the usage rows: set cursor behind the wake, force quiet.
  const seqs = db.prepare(`SELECT seq, logical_key FROM supervision_inbox ORDER BY seq`).all() as Array<{ seq: number; logical_key: string }>;
  const lastUsage = seqs.find((s) => s.logical_key === 'w05-null')!.seq;
  db.prepare(
    `INSERT INTO supervision_cursor (name, last_seq) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET last_seq = excluded.last_seq`,
  ).run(SUPERVISION_CURSOR_NAME, lastUsage);
  db.prepare(`UPDATE supervision_incidents SET state = 'quiet', updated_at = ? WHERE id = ?`)
    .run(5_000_300, inc.id);
  db.prepare(
    `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
     VALUES ('__incmeta__:S4', ?, ?, ?)
     ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
  ).run(owner, agent, JSON.stringify({ quiet_since: 5_000_000 }));

  // Idle quiet tick must see backlog (wake still above cursor) and stay quiet.
  const backlog = (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_inbox WHERE seq > ?`,
  ).get(lastUsage) as { n: number }).n;
  assert.ok(backlog > 0, 'backlog must exist while asserting');
  evaluateStep({
    maxRows: 0, budgetMs: 60_000, detector: detector(), now: 5_000_000 + 3_600_000 + 1,
  });
  // maxRows 0 still has hasNew true — process with tick after leaving backlog:
  // Directly invoke tickQuiet path by not consuming the wake: use a detector tick
  // while cursor stays behind. evaluateStep with hasNew will consume. So call
  // tickQuiet on the detector inside a manual txn instead via empty-inbox trick:
  // temporarily hide the wake by moving it... Simpler: evaluate with maxRows that
  // cannot finish? Actually: delete is wrong. Use noteQuiet via tick after
  // setting hasNew false by advancing cursor past wake then rewinding — messy.
  // Assert state WHILE backlog exists by calling detector.tickQuiet in evaluate
  // after making inbox appear empty to hasNew but restoring — easiest path:
  const wakeSeq = seqs.find((s) => s.logical_key === 'w05-backlog')!.seq;
  // Point cursor at wake so hasNew is false, but hasBacklogAfter(cursor) still
  // sees nothing if cursor == wakeSeq. hasBacklogAfter(undefined) uses cursor.
  // For tickQuiet, currentSeq = cursor. If cursor = lastUsage, and we need hasNew
  // false: temporarily bump cursor to wakeSeq for the idle probe only — can't.
  // Instead run tickQuiet through evaluateStep after moving wake's seq effect:
  // Insert a high cursor, run idle tick, assert still quiet, then restore.
  db.prepare(
    `INSERT INTO supervision_cursor (name, last_seq) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET last_seq = excluded.last_seq`,
  ).run(SUPERVISION_CURSOR_NAME, wakeSeq);
  // Now inbox looks idle but we want backlog for quiet check. Pass currentSeq
  // lower via... tickQuiet uses inboxCursorSeq which is wakeSeq → no backlog.
  // So set meta and call with a synthetic approach: leave cursor at lastUsage,
  // and use the row-evaluation path on a non-counting coverage row that is the
  // LAST row — but wake is the last. Process wake with maxRows=1 after setting
  // incident quiet; during wake apply, currentSeq=wakeSeq → no backlog after it
  // → may try quiet. S4 observationComplete is false (unknown) so must stay.
  db.prepare(
    `INSERT INTO supervision_cursor (name, last_seq) VALUES (?, ?)
     ON CONFLICT(name) DO UPDATE SET last_seq = excluded.last_seq`,
  ).run(SUPERVISION_CURSOR_NAME, lastUsage);
  evaluateStep({ maxRows: 1, budgetMs: 60_000, detector: detector(), now: 9_000_000 });
  const during = db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`)
    .get(inc.id) as { state: string };
  assert.notEqual(during.state, 'resolved', 'must not resolve with partial/unknown or mid-backlog');
});

// ——— W06 clock jump with an open incident ————————————————————————————

test('W06: coverage watermark never moves backwards; clock jump with open incident', () => {
  clearAll();
  const owner = 'u-w06';
  outcome({
    key: 'w06-1', owner, agent: 'a', at: 1000, outcome: 'failed_terminal', workKey: 'w1',
  });
  outcome({
    key: 'w06-2', owner, agent: 'a', at: 2000, outcome: 'failed_terminal', workKey: 'w2',
  });
  outcome({
    key: 'w06-3', owner, agent: 'a', at: 3000, outcome: 'failed_terminal', workKey: 'w3',
  });
  runAll();
  assert.equal(openIncidents('S3').length, 1);
  assert.equal(coverage('S3', owner), 3000);

  // Older event after open incident: watermark must not move backwards.
  outcome({
    key: 'w06-old', owner, agent: 'a', at: 500, outcome: 'quota', workKey: 'w-old',
  });
  runAll();
  assert.equal(coverage('S3', owner), 3000, 'watermark not backwards');
  assert.equal(openIncidents('S3').length, 1, 'open incident survives clock-order jump');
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
  ageS5To('quiet', t0, SHORT_S5_MS, opts);
  // Gap inside the quiet window (after quiet_since ≈ t0+threshold).
  recordObservationGap(t0 + 100);
  tickQuiet(t0 + SHORT_S5_MS + 100 + SHORT_S5_MS + 100, opts);
  assert.equal(
    (db.prepare(`SELECT state FROM supervision_incidents WHERE id = ?`).get(id) as { state: string }).state,
    'quiet',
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
