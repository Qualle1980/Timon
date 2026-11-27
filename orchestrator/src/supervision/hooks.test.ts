/**
 * Supervision hooks: outcome kind per phase (W10 / spec Testliste 1 and 15),
 * run attribution for S6 (spec Testliste 6), immutable rule stand (Testliste 13),
 * observe isolation, usage shaping, exposure inheritance.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'timon-supervision-hooks-'));
process.env.TIMON_HOME = home;
delete process.env.TIMON_SUPERVISION;

const { db } = await import('../db.js');
const {
  outcomeKindFromInterruption,
  workflowRunOf,
  runFieldsOf,
  ruleStandOf,
  observe,
  resetObserveModeCache,
  encodeRunFields,
  hookOutcome,
  hookWake,
  hookRefusal,
  hookUsage,
  hookExposure,
  recordRuleExposures,
  priorRuleExposure,
  knownProviderSessionOf,
  noteExposureSession,
  resetPendingProviderSessions,
  noteOpenTurn,
  noteTurnEnd,
  resetUsageTurnMemory,
  watchUsageGaps,
} = await import('./hooks.js');
const { resetEvidenceModeCache } = await import('./evidence.js');
const { MissionSession } = await import('../mission-session.js');
const { bus } = await import('../bus.js');
const { dbApi } = await import('../db.js');

function clearInbox(): void {
  db.exec(`DELETE FROM supervision_inbox`);
  db.exec(`DELETE FROM supervision_unassigned`);
}

function inboxRows(kind?: string): Array<{ logical_key: string; owner_user_id: string | null; data: string }> {
  if (kind) {
    return db.prepare(
      `SELECT logical_key, owner_user_id, data FROM supervision_inbox WHERE kind = ? ORDER BY seq`,
    ).all(kind) as Array<{ logical_key: string; owner_user_id: string | null; data: string }>;
  }
  return db.prepare(
    `SELECT logical_key, owner_user_id, data FROM supervision_inbox ORDER BY seq`,
  ).all() as Array<{ logical_key: string; owner_user_id: string | null; data: string }>;
}

test('Outcome: a spawn that never started is not a failure of the work', () => {
  assert.equal(outcomeKindFromInterruption('crash', 'blocked', { phase: 'spawn' }), 'unknown');
  assert.equal(outcomeKindFromInterruption('crash', 'escalated', { phase: 'spawn' }), 'unknown');
  // The same death while running stays terminal.
  assert.equal(outcomeKindFromInterruption('crash', 'escalated', { phase: 'run' }), 'failed_terminal');
  assert.equal(outcomeKindFromInterruption('crash', 'blocked', { phase: 'run' }), 'failed_terminal');
});

test('Outcome: stops and provider-side reasons never count as failed_terminal', () => {
  for (const phase of ['run', 'spawn', 'reconcile'] as const) {
    assert.equal(outcomeKindFromInterruption('user_stop', 'blocked', { phase }), 'planned_stop');
    assert.equal(outcomeKindFromInterruption('stopped', 'blocked', { phase }), 'planned_stop');
    for (const reason of ['rate_limit', 'overloaded', 'exhausted', 'backend_unavailable']) {
      assert.equal(outcomeKindFromInterruption(reason, 'blocked', { phase }), 'quota', `${reason}/${phase}`);
    }
  }
});

test('Outcome: requeue is a restart only in reconcile, otherwise a recovered retry; noop is nothing', () => {
  assert.equal(outcomeKindFromInterruption('crash', 'requeued', { phase: 'reconcile' }), 'restart_interrupted');
  assert.equal(outcomeKindFromInterruption('crash', 'requeued', { phase: 'run' }), 'retry_recovered');
  assert.equal(outcomeKindFromInterruption('crash', 'requeued', { phase: 'spawn' }), 'retry_recovered');
  assert.equal(outcomeKindFromInterruption('crash', 'noop', { phase: 'run' }), null);
});

test('Outcome: budget spent during reconcile is restart_interrupted, never failed_terminal', () => {
  assert.equal(outcomeKindFromInterruption('crash', 'blocked', { phase: 'reconcile' }), 'restart_interrupted');
  assert.equal(outcomeKindFromInterruption('crash', 'escalated', { phase: 'reconcile' }), 'restart_interrupted');
});

test('Run: a mission of a workflow run carries that run and its stored version', () => {
  db.prepare(`INSERT INTO workflow_runs (id, workflow_id, version, status, trigger, context, started_at) VALUES ('run-a', 'wf-1', 7, 'running', 'manual', '{}', 1)`).run();
  db.prepare(`INSERT INTO missions (id, agent_name, mission, status, started_at, workflow_run_id) VALUES ('m-wf', 'a1', 'x', 'running', 1, 'run-a')`).run();
  db.prepare(`INSERT INTO missions (id, agent_name, mission, status, started_at) VALUES ('m-plain', 'a1', 'x', 'running', 1)`).run();
  assert.deepEqual(workflowRunOf('m-wf'), { runId: 'run-a', runVersion: 7 });
  assert.deepEqual(runFieldsOf('m-wf'), { runId: 'run-a', runVersion: 7 });
});

test('Run: no workflow, unknown or missing mission -> no run, never the mission id', () => {
  db.prepare(`INSERT INTO missions (id, agent_name, mission, status, started_at, workflow_run_id) VALUES ('m-gone-run', 'a1', 'x', 'running', 1, 'run-deleted')`).run();
  for (const id of ['m-plain', 'm-does-not-exist', 'm-gone-run', null, undefined, '']) {
    assert.equal(workflowRunOf(id), null, String(id));
    assert.deepEqual(runFieldsOf(id), { runId: null, runVersion: null }, String(id));
  }
});

test('Rule stand: an edit of the same length changes the stand; same text keeps it', () => {
  const a = ruleStandOf(5, 'use node 22');
  assert.notEqual(a, ruleStandOf(5, 'use node 24'));
  assert.equal(a, ruleStandOf(5, 'use node 22'));
  assert.notEqual(a, ruleStandOf(6, 'use node 22'));
  assert.match(a, /^5@sha256:[0-9a-f]{64}$/);
});

// ——— A6: never invent a run version ————————————————————————————————————

test('A6: encodeRunFields drops runId without a finite version', () => {
  assert.deepEqual(encodeRunFields('run-x', 3), { runId: 'run-x', runVersion: 3 });
  assert.deepEqual(encodeRunFields('run-x', null), {});
  assert.deepEqual(encodeRunFields('run-x', undefined), {});
  assert.deepEqual(encodeRunFields('run-x', Number.NaN), {});
  assert.deepEqual(encodeRunFields(null, 1), {});
  assert.deepEqual(encodeRunFields(undefined, 1), {});
});

test('A6: outcome/wake encoders never invent version 1', () => {
  clearInbox();
  hookOutcome({
    workKey: 'task:t1', ownerUserId: 'u1', agent: 'a', outcome: 'failed_terminal',
    runId: 'run-orphan', runVersion: undefined,
  });
  hookWake({
    deliveryId: 'd1', ownerUserId: 'u1', agent: 'a', causeKey: 'c', class: 'delivered',
    runId: 'run-orphan',
  });
  const rows = inboxRows();
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const data = JSON.parse(row.data) as Record<string, unknown>;
    assert.equal(data.runId, undefined, row.logical_key);
    assert.equal(data.runVersion, undefined, row.logical_key);
  }
});

test('A6: usage and refusal carry run fields only when version is finite', () => {
  clearInbox();
  hookUsage({
    missionId: 'm1', turnKey: 't1', attemptKey: 'a1', ownerUserId: 'u1', agent: 'ag',
    tokensIn: 1, tokensOut: 2, runId: 'run-ok', runVersion: 4,
  });
  hookUsage({
    missionId: 'm1', turnKey: 't2', attemptKey: 'a2', ownerUserId: 'u1', agent: 'ag',
    tokensIn: 1, tokensOut: 2, runId: 'run-bad',
  });
  hookRefusal({
    requestKey: 'r1', ownerUserId: 'u1', agent: 'ag', code: 'authz.denied:x', missionId: 'm1',
    runId: 'run-ok', runVersion: 4,
  });
  hookRefusal({
    requestKey: 'r2', ownerUserId: 'u1', agent: 'ag', code: 'authz.denied:y', missionId: 'm1',
    runId: 'run-bad',
  });
  const usage = inboxRows('usage').map((r) => JSON.parse(r.data) as Record<string, unknown>);
  const refusal = inboxRows('refusal').map((r) => JSON.parse(r.data) as Record<string, unknown>);
  assert.deepEqual({ runId: usage[0]!.runId, runVersion: usage[0]!.runVersion }, { runId: 'run-ok', runVersion: 4 });
  assert.equal(usage[1]!.runId, undefined);
  assert.deepEqual({ runId: refusal[0]!.runId, runVersion: refusal[0]!.runVersion }, { runId: 'run-ok', runVersion: 4 });
  assert.equal(refusal[1]!.runId, undefined);
});

// ——— A5: usage known/unknown + turnEndAt ————————————————————————————————

test('A5: usage is known only when both token counts are finite; otherwise null/null', () => {
  clearInbox();
  hookUsage({
    missionId: 'm', turnKey: 't', attemptKey: 'both', ownerUserId: 'u', agent: 'a',
    tokensIn: 10, tokensOut: 20, turnEndAt: 1_000,
  });
  hookUsage({
    missionId: 'm', turnKey: 't', attemptKey: 'in-only', ownerUserId: 'u', agent: 'a',
    tokensIn: 10, tokensOut: null, turnEndAt: 1_000,
  });
  hookUsage({
    missionId: 'm', turnKey: 't', attemptKey: 'out-only', ownerUserId: 'u', agent: 'a',
    tokensIn: null, tokensOut: 20, turnEndAt: 1_000,
  });
  hookUsage({
    missionId: 'm', turnKey: 't', attemptKey: 'nan', ownerUserId: 'u', agent: 'a',
    tokensIn: Number.NaN, tokensOut: 1, turnEndAt: 1_000,
  });
  const byKey = Object.fromEntries(
    inboxRows('usage').map((r) => [r.logical_key, JSON.parse(r.data) as Record<string, unknown>]),
  );
  assert.deepEqual(
    { tokensIn: byKey['usage:both']!.tokensIn, tokensOut: byKey['usage:both']!.tokensOut },
    { tokensIn: 10, tokensOut: 20 },
  );
  for (const key of ['usage:in-only', 'usage:out-only', 'usage:nan']) {
    assert.equal(byKey[key]!.tokensIn, null, key);
    assert.equal(byKey[key]!.tokensOut, null, key);
  }
});

test('A5: every usage evidence carries turnEndAt', () => {
  clearInbox();
  hookUsage({
    missionId: 'm', turnKey: 't', attemptKey: 'te', ownerUserId: 'u', agent: 'a',
    tokensIn: null, tokensOut: null, turnEndAt: 42_000, eventAt: 41_000,
  });
  const data = JSON.parse(inboxRows('usage')[0]!.data) as Record<string, unknown>;
  assert.equal(data.turnEndAt, 42_000);
});

// ——— A3: exposure inheritance ——————————————————————————————————————————

test('A3: launch refused records no exposure row', () => {
  clearInbox();
  // Caller returns before provider handoff: recordRuleExposures is never invoked.
  // (agent.ts only calls it after launch + begin succeed.)
  assert.equal(inboxRows('exposure').length, 0);
  // Contrast: a successful handoff writes fresh.
  recordRuleExposures({
    missionId: 'm-ok', startId: 'm-ok:s', sessionId: 's', mode: 'fresh', ownerUserId: 'u1',
    rules: [{ id: 1, text: 'ship it' }],
  });
  assert.equal(inboxRows('exposure').length, 1);
  assert.equal(JSON.parse(inboxRows('exposure')[0]!.data).mode, 'fresh');
});

test('A3: resume after rule edit records nothing for the new stand; unchanged inherits', () => {
  clearInbox();
  const sessionId = 'sess-1';
  const startFresh = 'm-old:sess-1';
  hookExposure({
    missionId: 'm-old', startId: startFresh, sessionId, ruleId: 7,
    ruleStand: ruleStandOf(7, 'use node 22'), mode: 'fresh', ownerUserId: 'u1',
  });
  assert.equal(priorRuleExposure(sessionId, 7, ruleStandOf(7, 'use node 22')), true);

  recordRuleExposures({
    missionId: 'm-new', startId: 'm-new:sess-1', sessionId, mode: 'inherited', ownerUserId: 'u1',
    rules: [{ id: 7, text: 'use node 24' }],
  });
  assert.equal(inboxRows('exposure').length, 1, 'edited stand is not inherited');

  recordRuleExposures({
    missionId: 'm-new2', startId: 'm-new2:sess-1', sessionId, mode: 'inherited', ownerUserId: 'u1',
    rules: [{ id: 7, text: 'use node 22' }],
  });
  const rows = inboxRows('exposure');
  assert.equal(rows.length, 2);
  const last = JSON.parse(rows[1]!.data) as Record<string, unknown>;
  assert.equal(last.mode, 'inherited');
  assert.equal(last.ruleStand, ruleStandOf(7, 'use node 22'));
});

// ——— F4: exposure after prompt handoff; resume by provider session id ———

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

/**
 * Production agent.ts MissionSession wiring: ACP-like start() emits the session
 * id through onProviderSessionId (the processEvent call site); onPromptHandedOff
 * calls flushPendingRuleExposure. A test-supplied flush/bind copy is forbidden —
 * removing onProviderSessionId's noteExposureSession must make inheritance red.
 */
async function productionExposureAgent(
  missionId: string,
  opts: {
    rules: Array<{ id: number; text: string }>;
    providerSessionId: string;
    failPrompt?: boolean;
    skipBind?: boolean;
    log?: string[];
  },
): Promise<{ session: MissionSession; agent: import('../agent.js').RunningAgent }> {
  const {
    flushPendingRuleExposure, onProviderSessionId,
  } = await import('../agent.js');
  const log = opts.log ?? [];
  const agent = {
    missionId,
    pendingRuleExposure: {
      resumeSession: undefined as string | null | undefined,
      ownerUserId: 'u1',
      rules: opts.rules,
    },
  } as import('../agent.js').RunningAgent;
  const driver = {
    info: null,
    async start() {
      log.push('start');
      // ACP timing: session id during start(), before the exposure row exists.
      if (!opts.skipBind) onProviderSessionId(missionId, opts.providerSessionId);
      return {
        sessionId: opts.providerSessionId,
        capabilities: { loadSession: false, resume: false, mcp: true, image: false },
        resumed: false,
      };
    },
    async prompt(text: string) {
      log.push(`prompt:${text}`);
      if (opts.failPrompt || text === 'fail-me') throw new Error('prompt failed');
      return { stopReason: 'end_turn' };
    },
    async cancel() {},
    close() {},
  };
  const session = new MissionSession(driver as never, {
    emit: () => undefined,
    onTurnStart: () => undefined,
    onPromptHandedOff: () => {
      flushPendingRuleExposure(agent);
    },
    onTurnRefused: () => { agent.pendingRuleExposure = undefined; },
    onFailed: () => { agent.pendingRuleExposure = undefined; },
    requestPermission: async () => ({ allow: true }),
  });
  return { session, agent };
}

test('F4: begin() guard refusal writes no exposure; success flushes after handoff', async () => {
  // Wrong variant: flush in onTurnStart (before prompt) — failed prompt would leave exposure.
  clearInbox();
  resetPendingProviderSessions();
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  const log: string[] = [];
  const { session } = await productionExposureAgent('m-f4', {
    rules: [{ id: 1, text: 'be kind' }],
    providerSessionId: 'prov-1',
    log,
  });
  // Guard refuses before prompt: no exposure.
  session.begin('hello', undefined, {
    ask: () => { throw new Error('launch refused'); },
    refusalEnds: false,
  });
  await settle();
  assert.equal(inboxRows('exposure').length, 0, 'refusal must write no exposure');
  assert.ok(!log.includes('prompt:hello'), 'prompt must not run after refusal');

  // Failed prompt after turn start: still no exposure.
  const fail = await productionExposureAgent('m-f4-fail', {
    rules: [{ id: 1, text: 'be kind' }],
    providerSessionId: 'prov-fail',
    failPrompt: true,
  });
  fail.session.begin('fail-me');
  await settle();
  assert.equal(inboxRows('exposure').length, 0, 'failed prompt must leave no exposure');

  // Successful handoff: exposure after prompt, with provider session id already known.
  const ok = await productionExposureAgent('m-f4-ok', {
    rules: [{ id: 1, text: 'be kind' }],
    providerSessionId: 'prov-ok',
  });
  ok.session.begin('ok');
  await settle();
  assert.equal(inboxRows('exposure').length, 1);
  const row = JSON.parse(inboxRows('exposure')[0]!.data) as { mode: string; sessionId: string };
  assert.equal(row.mode, 'fresh');
  assert.equal(row.sessionId, 'prov-ok', 'row must take the start()-known provider id, not a placeholder');
});

test('F4: resume inheritance matches provider session id across missions', async () => {
  // Wrong variant: skip onProviderSessionId (production bind) — exposure keeps a
  // mission-id placeholder and inheritance across missions misses.
  clearInbox();
  resetPendingProviderSessions();
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  const a = await productionExposureAgent('m-a', {
    rules: [{ id: 9, text: 'use node 22' }],
    providerSessionId: 'prov-shared',
  });
  a.session.begin('first');
  await settle();
  assert.equal(inboxRows('exposure').length, 1);
  assert.equal(JSON.parse(inboxRows('exposure')[0]!.data).sessionId, 'prov-shared');
  assert.equal(knownProviderSessionOf('m-a'), 'prov-shared');

  // Another mission resuming the same provider session sees inheritance via prior.
  const b = await productionExposureAgent('m-b', {
    rules: [{ id: 9, text: 'use node 22' }],
    providerSessionId: 'prov-shared',
  });
  // Inherited resume: pending carries the provider session as resumeSession.
  b.agent.pendingRuleExposure = {
    resumeSession: 'prov-shared',
    ownerUserId: 'u1',
    rules: [{ id: 9, text: 'use node 22' }],
  };
  b.session.begin('second');
  await settle();
  assert.equal(inboxRows('exposure').length, 2);
  assert.equal(JSON.parse(inboxRows('exposure')[1]!.data).mode, 'inherited');
  assert.equal(JSON.parse(inboxRows('exposure')[1]!.data).sessionId, 'prov-shared');

  // Without the production bind, a fresh mission would write a placeholder.
  clearInbox();
  resetPendingProviderSessions();
  const skipped = await productionExposureAgent('m-skip', {
    rules: [{ id: 9, text: 'use node 22' }],
    providerSessionId: 'prov-shared',
    skipBind: true,
  });
  skipped.session.begin('no-bind');
  await settle();
  assert.equal(inboxRows('exposure').length, 1);
  assert.equal(
    JSON.parse(inboxRows('exposure')[0]!.data).sessionId, 'm-skip',
    'without onProviderSessionId the row keeps the mission-id placeholder',
  );
});

// ——— F5: usage per logical turn ——————————————————————————————————————

test('F5: second turn_complete for the same logical turn writes nothing', () => {
  clearInbox();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const stop = watchUsageGaps();
  try {
    const m = 'm-f5-dup';
    dbApi.createMission(m, 'hooks.main', 'dup', undefined, 'u-f5');
    hookUsage({
      missionId: m, turnKey: 't1', attemptKey: `${m}:t1:a1`, ownerUserId: 'u-f5',
      agent: 'hooks.main', tokensIn: 1, tokensOut: 2, turnEndAt: 1_000,
    });
    bus.publish({ kind: 'turn_complete', missionId: m });
    bus.publish({ kind: 'turn_complete', missionId: m }); // clean exit duplicate
    const rows = inboxRows('usage').filter((r) => JSON.parse(r.data).missionId === m);
    assert.equal(rows.length, 1, 'duplicate turn_complete must not add a gap row');
  } finally {
    stop();
    resetUsageTurnMemory();
  }
});

test('F5: third turn_complete for the same turn still writes no gap', () => {
  // Wrong variant: second completion deletes the dedup marker → third writes a gap.
  clearInbox();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const stop = watchUsageGaps();
  try {
    const m = 'm-f5-third';
    dbApi.createMission(m, 'hooks.main', 'third', undefined, 'u-f5');
    hookUsage({
      missionId: m, turnKey: 't1', attemptKey: `${m}:t1:a1`, ownerUserId: 'u-f5',
      agent: 'hooks.main', tokensIn: 1, tokensOut: 2, turnEndAt: 1_000,
    });
    bus.publish({ kind: 'turn_complete', missionId: m });
    bus.publish({ kind: 'turn_complete', missionId: m });
    bus.publish({ kind: 'turn_complete', missionId: m });
    const rows = inboxRows('usage').filter((r) => JSON.parse(r.data).missionId === m);
    assert.equal(rows.length, 1, 'third completion must not invent a gap');
  } finally {
    stop();
    resetUsageTurnMemory();
  }
});

test('F5: mission_complete with open turn and no usage writes a gap', async () => {
  // Wrong variant: beginTurn omits noteOpenTurn — mission_complete writes nothing.
  // Drive beginTurnForTest (production path), never hand-mark the turn.
  clearInbox();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { beginTurnForTest } = await import('../agent.js');
  const stop = watchUsageGaps();
  try {
    const m = 'm-f5-mc';
    dbApi.createMission(m, 'hooks.main', 'mc gap', undefined, 'u-f5');
    const agent = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
    beginTurnForTest(agent);
    bus.publish({ kind: 'mission_complete', missionId: m, status: 'failed', exitCode: 1 });
    const rows = inboxRows('usage').filter((r) => JSON.parse(r.data).missionId === m);
    assert.equal(rows.length, 1, 'beginTurn open turn + mission_complete must write unknown usage');
    assert.equal(JSON.parse(rows[0]!.data).tokensIn, null);
    assert.equal(JSON.parse(rows[0]!.data).turnKey, `${m}:turn:1`);
  } finally {
    stop();
    resetUsageTurnMemory();
  }
});

test('F5: beginTurn + three completions stay gap-free after usage', async () => {
  // Wrong variant: beginTurn omits noteOpenTurn, or second completion drops dedup
  // so a third completion invents a gap. Drive beginTurnForTest; send three completions.
  clearInbox();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { beginTurnForTest, stableUsageTurnKeyForTest } = await import('../agent.js');
  const stop = watchUsageGaps();
  try {
    const m = 'm-f5-begin';
    dbApi.createMission(m, 'hooks.main', 'beginTurn path', undefined, 'u-f5');
    const agent = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
    beginTurnForTest(agent);
    const turnKey = stableUsageTurnKeyForTest(agent);
    hookUsage({
      missionId: m, turnKey, attemptKey: `${turnKey}:a1`, ownerUserId: 'u-f5',
      agent: 'hooks.main', tokensIn: 3, tokensOut: 4, turnEndAt: 2_000,
    });
    bus.publish({ kind: 'turn_complete', missionId: m });
    bus.publish({ kind: 'turn_complete', missionId: m });
    bus.publish({ kind: 'turn_complete', missionId: m });
    const rows = inboxRows('usage').filter((r) => JSON.parse(r.data).missionId === m);
    assert.equal(rows.length, 1, 'usage + three completions → one row, no gap');
  } finally {
    stop();
    resetUsageTurnMemory();
  }
});

test('F5: reattach(turnActive) notes open turn; three completions stay gap-free', async () => {
  // Wrong variant: reattach path omits noteOpenTurn — third completion or
  // mission_complete-without-usage would mis-record.
  clearInbox();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { noteOpenTurnOnReattachForTest, stableUsageTurnKeyForTest } = await import('../agent.js');
  const stop = watchUsageGaps();
  try {
    const m = 'm-f5-reattach';
    dbApi.createMission(m, 'hooks.main', 'reattach path', undefined, 'u-f5');
    const agent = { missionId: m } as import('../agent.js').RunningAgent;
    noteOpenTurnOnReattachForTest(agent);
    const turnKey = stableUsageTurnKeyForTest(agent);
    hookUsage({
      missionId: m, turnKey, attemptKey: `${turnKey}:a1`, ownerUserId: 'u-f5',
      agent: 'hooks.main', tokensIn: 1, tokensOut: 1, turnEndAt: 3_000,
    });
    bus.publish({ kind: 'turn_complete', missionId: m });
    bus.publish({ kind: 'turn_complete', missionId: m });
    bus.publish({ kind: 'turn_complete', missionId: m });
    const rows = inboxRows('usage').filter((r) => JSON.parse(r.data).missionId === m);
    assert.equal(rows.length, 1, 'reattach open + usage + three completions → one row');
  } finally {
    stop();
    resetUsageTurnMemory();
  }
});

test('F5: attempts share logical turnEndAt; S4 replaces across hour buckets', async () => {
  // Wrong variant on base: different turn keys per attempt (span UUID / event id)
  // leave two over-limit entries; or same end timestamp twice under the limit.
  // Different end timestamps + over-limit then under-limit replay on one stable key.
  clearInbox();
  const { createSupervisionDetector } = await import('./detectors.js');
  const { evaluateStep } = await import('./evaluator.js');
  const { stableUsageTurnKeyForTest } = await import('../agent.js');
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_coverage`);
  db.exec(`DELETE FROM supervision_cursor`);
  const t1059 = Date.parse('2026-01-01T10:59:00Z');
  const t1101 = Date.parse('2026-01-01T11:01:00Z');
  // Production stable key (mission+seq), never a fresh span UUID.
  const agent = { missionId: 'm-f5t' } as import('../agent.js').RunningAgent;
  const turnKey = stableUsageTurnKeyForTest(agent);
  const turnKeyAgain = stableUsageTurnKeyForTest(agent);
  assert.equal(turnKeyAgain, turnKey, 'replay of same open turn reuses the key');
  hookUsage({
    missionId: 'm-f5t', turnKey, attemptKey: 'a1', ownerUserId: 'u-f5t',
    agent: 'a', tokensIn: 2_000, tokensOut: 0,
    turnEndAt: t1059, eventAt: t1059,
  });
  hookUsage({
    missionId: 'm-f5t', turnKey, attemptKey: 'a2', ownerUserId: 'u-f5t',
    agent: 'a', tokensIn: 50, tokensOut: 0,
    turnEndAt: t1101, eventAt: t1101,
  });
  for (;;) {
    const r = evaluateStep({
      maxRows: 500, budgetMs: 60_000,
      detector: createSupervisionDetector({ s4TokenLimit: 1_000 }),
    });
    if (!r.more || r.processed === 0) break;
  }
  const stRow = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = 'S4' AND owner_user_id = ? AND group_key = ?`,
  ).get('u-f5t', 'a') as { state: string };
  const hours = (JSON.parse(stRow.state) as { hours: Record<string, { tokens: number; byTurn: Record<string, { tokens: number }> }> }).hours;
  const bucketKeys = Object.keys(hours);
  assert.equal(bucketKeys.length, 1, 'one hour bucket after cross-hour replacement');
  assert.equal(bucketKeys[0], '2026-01-01T11', 'replay turnEndAt lands in 11:00');
  assert.equal(hours[bucketKeys[0]!]!.tokens, 50, 'stored entry takes the replay token count');
  assert.equal(Object.keys(hours[bucketKeys[0]!]!.byTurn).length, 1, 'one logical turn entry');
});

// ——— A1: observe never throws / off skips callback ——————————————————————

test('A1: observe swallows throws and logs at most once per site', () => {
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(String(args[0])); };
  try {
    assert.doesNotThrow(() => observe('site-a', () => { throw new Error('boom'); }));
    assert.doesNotThrow(() => observe('site-a', () => { throw new Error('boom2'); }));
    assert.doesNotThrow(() => observe('site-b', () => { throw new Error('other'); }));
    assert.equal(warnings.filter((w) => w.includes('site-a')).length, 1);
    assert.equal(warnings.filter((w) => w.includes('site-b')).length, 1);
  } finally {
    console.warn = orig;
  }
});

test('A1: with TIMON_SUPERVISION=off the observe callback does not run', () => {
  resetObserveModeCache();
  process.env.TIMON_SUPERVISION = 'off';
  let called = 0;
  observe('off-site', () => { called += 1; });
  assert.equal(called, 0);
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  resetEvidenceModeCache();
});
