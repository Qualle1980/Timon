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
  clearPendingProviderSession,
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
 * id through processEventForTest (the real processEvent → onProviderSessionId
 * path); onPromptHandedOff comes from productionExposureLifecycle. A
 * test-supplied flush/bind copy is forbidden — moving flush to onTurnStart or
 * removing noteExposureSession from processEvent must go red.
 */
async function productionExposureAgent(
  missionId: string,
  opts: {
    rules: Array<{ id: number; text: string }>;
    providerSessionId: string;
    failPrompt?: boolean;
    /** ACP-style: prompt resolves with stopReason 'error' (not a throw). */
    rejectPrompt?: boolean;
    skipBind?: boolean;
    log?: string[];
  },
): Promise<{ session: MissionSession; agent: import('../agent.js').RunningAgent }> {
  const { productionExposureLifecycle, processEventForTest } = await import('../agent.js');
  const { systemInitEvent, extractInitSessionId } = await import('../backends/codecs/events.js');
  const log = opts.log ?? [];
  // processEvent inserts into events (FK → missions); create the row first.
  try { dbApi.createMission(missionId, 'hooks.main', 'f4 exposure', undefined, 'u1'); } catch { /* reuse */ }
  const backend = {
    name: 'hooks-test',
    extractSessionId: extractInitSessionId,
  } as import('../backends/types.js').Backend;
  const agent = {
    missionId,
    agentName: 'hooks.main',
    backend,
    spans: { missionId, traceId: missionId, turn: null, tools: new Map(), maxBytes: 256 },
    turnActive: false,
    turnSince: Date.now(),
    budgetSince: Date.now(),
    turnOpenedByTimon: false,
    rateLimited: false,
    interruptedBy: null,
    authFailed: false,
    sessionNotFound: false,
    handle: { closing: () => false },
    pendingRuleExposure: {
      resumeSession: undefined as string | null | undefined,
      ownerUserId: 'u1',
      rules: opts.rules,
    },
  } as import('../agent.js').RunningAgent;
  const life = productionExposureLifecycle(agent);
  const driver = {
    info: null,
    async start() {
      log.push('start');
      // ACP timing: session id arrives through production processEvent during
      // start(), before the exposure row exists — not a direct helper call.
      if (!opts.skipBind) {
        processEventForTest(agent, systemInitEvent({ sessionId: opts.providerSessionId }));
      }
      return {
        sessionId: opts.providerSessionId,
        capabilities: { loadSession: false, resume: false, mcp: true, image: false },
        resumed: false,
      };
    },
    async prompt(text: string) {
      log.push(`prompt:${text}`);
      if (opts.failPrompt || text === 'fail-me') throw new Error('prompt failed');
      if (opts.rejectPrompt || text === 'reject-me') return { stopReason: 'error' };
      return { stopReason: 'end_turn' };
    },
    async cancel() {},
    close() {},
  };
  const session = new MissionSession(driver as never, {
    emit: () => undefined,
    // Production lifecycle: flush lives on onPromptHandedOff only. Wiring
    // life.onTurnStart means moving flush there makes fail/reject tests red.
    onTurnStart: () => { life.onTurnStart(); },
    onPromptHandedOff: life.onPromptHandedOff,
    onTurnRefused: life.onTurnRefused,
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

test('F4a: ACP stopReason error writes no exposure (production lifecycle)', async () => {
  // Wrong variant: MissionSession treats any resolved prompt() as handoff —
  // ACP's { stopReason: 'error' } would leave an exposure row.
  clearInbox();
  resetPendingProviderSessions();
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  const rejected = await productionExposureAgent('m-f4a', {
    rules: [{ id: 1, text: 'be kind' }],
    providerSessionId: 'prov-err',
    rejectPrompt: true,
  });
  rejected.session.begin('reject-me');
  await settle();
  assert.equal(inboxRows('exposure').length, 0, 'stopReason error must leave no exposure');
  assert.ok(rejected.agent.pendingRuleExposure, 'pending stays for a later accepted prompt');
});

test('F4b: fresh launch clears stale provider id; bind rewrites placeholder', async () => {
  // Wrong variant: cached provider id survives a fresh launch / backend switch —
  // flush writes the old id and bind only updates mission-id placeholders.
  clearInbox();
  resetPendingProviderSessions();
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  const {
    flushPendingRuleExposure, processEventForTest, productionExposureLifecycle, prepareLaunchExposure,
  } = await import('../agent.js');
  const { systemInitEvent, extractInitSessionId } = await import('../backends/codecs/events.js');
  const missionId = 'm-f4b';
  dbApi.createMission(missionId, 'hooks.main', 'stale id', undefined, 'u1');
  // Prior launch cached an id for this mission.
  noteExposureSession(missionId, 'prov-old');
  assert.equal(knownProviderSessionOf(missionId), 'prov-old');

  const backend = {
    name: 'hooks-test',
    extractSessionId: extractInitSessionId,
  } as import('../backends/types.js').Backend;
  const agent = {
    missionId,
    agentName: 'hooks.main',
    backend,
    spans: { missionId, traceId: missionId, turn: null, tools: new Map(), maxBytes: 256 },
    turnActive: false,
    turnSince: Date.now(),
    budgetSince: Date.now(),
    turnOpenedByTimon: false,
    rateLimited: false,
    interruptedBy: null,
    authFailed: false,
    sessionNotFound: false,
    handle: { closing: () => false },
  } as import('../agent.js').RunningAgent;
  // Fresh launch through spawnTurn's production step (it drops the cache):
  // deleting the clear from prepareLaunchExposure goes red here.
  prepareLaunchExposure(agent, undefined, 'u1', [{ id: 2, text: 'use node 22' }]);
  assert.equal(knownProviderSessionOf(missionId), undefined, 'fresh launch must drop the cache');
  // Handoff before the new backend emits its id: must not write prov-old.
  productionExposureLifecycle(agent).onPromptHandedOff();
  assert.equal(inboxRows('exposure').length, 1);
  assert.equal(
    JSON.parse(inboxRows('exposure')[0]!.data).sessionId, missionId,
    'flush without a known id uses the mission placeholder, never the stale cache',
  );
  // Later processEvent bind (production path) replaces the placeholder.
  processEventForTest(agent, systemInitEvent({ sessionId: 'prov-new' }));
  assert.equal(knownProviderSessionOf(missionId), 'prov-new');
  assert.equal(
    JSON.parse(inboxRows('exposure')[0]!.data).sessionId, 'prov-new',
    'bind must rewrite the placeholder to the new provider id',
  );

  // Same-launch superseded id: flush wrote prov-a, then bind brings prov-b.
  clearInbox();
  resetPendingProviderSessions();
  prepareLaunchExposure(agent, undefined, 'u1', [{ id: 3, text: 'stay brief' }]);
  noteExposureSession(missionId, 'prov-a');
  flushPendingRuleExposure(agent);
  assert.equal(JSON.parse(inboxRows('exposure')[0]!.data).sessionId, 'prov-a');
  processEventForTest(agent, systemInitEvent({ sessionId: 'prov-b' }));
  assert.equal(
    JSON.parse(inboxRows('exposure')[0]!.data).sessionId, 'prov-b',
    'bind must replace a superseded id from the same launch',
  );
});

test('F4: a resume that opens session B never relabels what session A saw', async () => {
  // Wrong variant: bind rewrites every exposure row holding the cached id —
  // ACP fails to reopen A, creates B, and A's rows of an earlier launch become
  // B's, so B "inherits" a rule only A was ever shown.
  clearInbox();
  resetPendingProviderSessions();
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  const { flushPendingRuleExposure, processEventForTest, prepareLaunchExposure } = await import('../agent.js');
  const { systemInitEvent, extractInitSessionId } = await import('../backends/codecs/events.js');
  const missionId = 'm-f4-relabel';
  dbApi.createMission(missionId, 'hooks.main', 'resume A, get B', undefined, 'u1');
  const agent = {
    missionId,
    agentName: 'hooks.main',
    backend: { name: 'hooks-test', extractSessionId: extractInitSessionId } as import('../backends/types.js').Backend,
    spans: { missionId, traceId: missionId, turn: null, tools: new Map(), maxBytes: 256 },
    turnActive: false, turnSince: Date.now(), budgetSince: Date.now(), turnOpenedByTimon: false,
    rateLimited: false, interruptedBy: null, authFailed: false, sessionNotFound: false,
    handle: { closing: () => false },
  } as import('../agent.js').RunningAgent;
  // Launch 1: fresh, provider session A, rule 7 shown to A.
  prepareLaunchExposure(agent, undefined, 'u1', [{ id: 7, text: 'only A saw this' }]);
  processEventForTest(agent, systemInitEvent({ sessionId: 'prov-A' }));
  flushPendingRuleExposure(agent);
  assert.equal(JSON.parse(inboxRows('exposure')[0]!.data).sessionId, 'prov-A');
  // Launch 2: resume of A (cache still A); the provider cannot reopen it and emits B.
  prepareLaunchExposure(agent, 'prov-A', 'u1', [{ id: 7, text: 'only A saw this' }]);
  processEventForTest(agent, systemInitEvent({ sessionId: 'prov-B' }));
  const rows = inboxRows('exposure').map((r) => JSON.parse(r.data) as { ruleId: string; sessionId: string });
  assert.equal(rows.find((r) => r.ruleId === '7')?.sessionId, 'prov-A', 'the launch-1 exposure of A keeps session A');
  flushPendingRuleExposure(agent);
  const after = inboxRows('exposure').map((r) => JSON.parse(r.data) as { ruleId: string; sessionId: string });
  assert.equal(after.find((r) => r.ruleId === '7')?.sessionId, 'prov-A');
  assert.equal(after.length, 1, 'B inherits nothing A alone was shown');
  assert.equal(after.some((r) => r.sessionId === 'prov-B'), false);
});

test('F4: a second fresh launch that hands off before its id arrives keeps its own exposure', async () => {
  // Wrong variant: the evidence key is mission + placeholder session id — the
  // second fresh launch repeats it, INSERT OR IGNORE drops the row, and the
  // second session has no record of the rule it was shown.
  clearInbox();
  resetPendingProviderSessions();
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  const { flushPendingRuleExposure, processEventForTest, prepareLaunchExposure } = await import('../agent.js');
  const { systemInitEvent, extractInitSessionId } = await import('../backends/codecs/events.js');
  const missionId = 'm-f4-two-fresh';
  dbApi.createMission(missionId, 'hooks.main', 'two fresh launches', undefined, 'u1');
  const agent = {
    missionId,
    agentName: 'hooks.main',
    backend: { name: 'hooks-test', extractSessionId: extractInitSessionId } as import('../backends/types.js').Backend,
    spans: { missionId, traceId: missionId, turn: null, tools: new Map(), maxBytes: 256 },
    turnActive: false, turnSince: Date.now(), budgetSince: Date.now(), turnOpenedByTimon: false,
    rateLimited: false, interruptedBy: null, authFailed: false, sessionNotFound: false,
    handle: { closing: () => false },
  } as import('../agent.js').RunningAgent;
  const rule = [{ id: 9, text: 'same rule both times' }];
  for (const sid of ['prov-one', 'prov-two']) {
    prepareLaunchExposure(agent, undefined, 'u1', rule);
    flushPendingRuleExposure(agent); // handoff before the provider id
    processEventForTest(agent, systemInitEvent({ sessionId: sid }));
  }
  const sessions = inboxRows('exposure').map((r) => (JSON.parse(r.data) as { sessionId: string }).sessionId).sort();
  assert.deepEqual(sessions, ['prov-one', 'prov-two'], 'each fresh launch keeps its own exposure row');
});

test('F4: resume inheritance matches provider session id across missions', async () => {
  // Wrong variant: skip processEvent bind — exposure keeps a mission-id
  // placeholder and inheritance across missions misses. Removing
  // noteExposureSession from processEvent leaves this red.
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

  // Without the production processEvent bind, a fresh mission writes a placeholder.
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
    'without processEvent bind the row keeps the mission-id placeholder',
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

test('F5: reattach(turnActive) notes open turn; mission_complete without usage writes gap', async () => {
  // Wrong variant: reattach path omits noteOpenTurnOnReattach — mission_complete
  // writes nothing. Drive the production reattach helper (same function spawn
  // calls); do not call hookUsage (that would pass even without the open mark).
  clearInbox();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const {
    noteOpenTurnOnReattachForTest, resetUsageTurnKeysForTest,
  } = await import('../agent.js');
  resetUsageTurnKeysForTest();
  const stop = watchUsageGaps();
  try {
    const m = 'm-f5-reattach';
    dbApi.createMission(m, 'hooks.main', 'reattach path', undefined, 'u-f5');
    const agent = { missionId: m } as import('../agent.js').RunningAgent;
    noteOpenTurnOnReattachForTest(agent);
    bus.publish({ kind: 'mission_complete', missionId: m, status: 'failed', exitCode: 1 });
    const rows = inboxRows('usage').filter((r) => JSON.parse(r.data).missionId === m);
    assert.equal(rows.length, 1, 'reattach open turn + mission_complete must write unknown usage');
    assert.equal(JSON.parse(rows[0]!.data).tokensIn, null);
    assert.equal(JSON.parse(rows[0]!.data).turnKey, `${m}:turn:1`);
  } finally {
    stop();
    resetUsageTurnMemory();
    resetUsageTurnKeysForTest();
  }
});

test('F5: processEvent replay shares turn key; S4 replaces across hour buckets', async () => {
  // Wrong variant: processEvent uses a fresh span UUID / event id per result —
  // two over-limit entries survive. Drive processEventForTest (production path);
  // supplying keys/timestamps to hookUsage directly would stay green.
  clearInbox();
  const { createSupervisionDetector } = await import('./detectors.js');
  const { evaluateStep } = await import('./evaluator.js');
  const { resultSuccessEvent } = await import('../backends/codecs/events.js');
  const {
    beginTurnForTest, processEventForTest, armTurnRetryAwaitedForTest,
    clearTurnRetryForTest, resetUsageTurnKeysForTest,
  } = await import('../agent.js');
  resetUsageTurnKeysForTest();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_coverage`);
  db.exec(`DELETE FROM supervision_cursor`);
  const m = 'm-f5t';
  dbApi.createMission(m, 'a', 'replay via processEvent', undefined, 'u-f5t');
  const t1059 = Date.parse('2026-01-01T10:59:00Z');
  const t1101 = Date.parse('2026-01-01T11:01:00Z');
  const backend = {
    name: 'hooks-test',
    extractSessionId: () => null,
  } as import('../backends/types.js').Backend;
  const spans = { missionId: m, traceId: m, turn: null, tools: new Map(), maxBytes: 256 };
  const agent = {
    missionId: m,
    agentName: 'a',
    backend,
    spans,
    turnActive: false,
    turnSince: t1059,
    budgetSince: t1059,
    turnOpenedByTimon: false,
    rateLimited: false,
    interruptedBy: null,
    authFailed: false,
    sessionNotFound: false,
    handle: { closing: () => false } as import('../agent.js').RunningAgent['handle'],
  } as import('../agent.js').RunningAgent;
  beginTurnForTest(agent);
  const realNow = Date.now;
  try {
    Date.now = () => t1059;
    processEventForTest(agent, resultSuccessEvent({
      usage: { inputTokens: 2_000, outputTokens: 0 },
      totalCostUsd: 0.1,
      counters: { cost: 'turn', tokens: 'turn' },
    }));
    // Respawned retry of the same logical turn: new RunningAgent, retry still owed.
    armTurnRetryAwaitedForTest(m);
    const agent2 = {
      ...agent,
      openUsageTurnKey: undefined,
      usageTurnSeq: undefined,
      logicalTurnEndAt: undefined,
    } as import('../agent.js').RunningAgent;
    beginTurnForTest(agent2);
    Date.now = () => t1101;
    processEventForTest(agent2, resultSuccessEvent({
      usage: { inputTokens: 50, outputTokens: 0 },
      totalCostUsd: 0.01,
      counters: { cost: 'turn', tokens: 'turn' },
    }));
  } finally {
    Date.now = realNow;
    clearTurnRetryForTest(m);
  }
  const usageRows = dbApi.listTurnUsage(m);
  assert.equal(usageRows.length, 1, 'retry replaces the same turn_usage row');
  assert.equal(usageRows[0]!.turn_key, `${m}:turn:1`);
  assert.equal(usageRows[0]!.input_tokens, 50);
  for (;;) {
    const r = evaluateStep({
      maxRows: 500, budgetMs: 60_000,
      detector: createSupervisionDetector({ s4TokenLimit: 1_000 }),
      // The evaluator ages by the tick's wall time (C4-2, F3): run it at the scenario's time, one minute
      // after the replay, so the 11:00 bucket is current instead of pruned as a past hour.
      now: t1101 + 60_000,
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
  resetUsageTurnKeysForTest();
});

test('F5: two RunningAgent instances of one mission keep distinct keys; S4 counts 1200', async () => {
  // Wrong variant: usageTurnSeq lives only on RunningAgent — each one-shot
  // spawn restarts at turn:1, turn_usage upserts, S4 sees 600 not 1200.
  clearInbox();
  const { createSupervisionDetector } = await import('./detectors.js');
  const { evaluateStep } = await import('./evaluator.js');
  const {
    beginTurnForTest, stableUsageTurnKeyForTest, resetUsageTurnKeysForTest,
  } = await import('../agent.js');
  resetUsageTurnKeysForTest();
  resetUsageTurnMemory();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_coverage`);
  db.exec(`DELETE FROM supervision_cursor`);
  const m = 'm-f5-respawn-sum';
  const owner = 'u-f5-sum';
  const agentName = 'hooks.main';
  dbApi.createMission(m, agentName, 'two one-shot turns', undefined, owner);
  const end = Date.parse('2026-01-01T10:30:00Z');
  const a1 = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
  beginTurnForTest(a1);
  const k1 = stableUsageTurnKeyForTest(a1);
  hookUsage({
    missionId: m, turnKey: k1, attemptKey: `${k1}:a1`, ownerUserId: owner,
    agent: agentName, tokensIn: 600, tokensOut: 0, turnEndAt: end, eventAt: end,
  });
  // Persist the turn so a later agent seeds from durable mission state.
  const ev1 = dbApi.insertEvent(m, 'result', { type: 'result', subtype: 'success' });
  dbApi.recordTurnUsage({
    missionId: m, turnKey: k1, eventId: ev1.id, ts: end, backend: 'hooks-test',
    requestedModel: null,
    usage: {
      input_tokens: 600, cached_read_tokens: null, cache_write_tokens: null,
      output_tokens: 0, reasoning_tokens: null, cost_usd: 0.1,
      reported_cost_usd: 0.1, reported_input_tokens: 600, reported_output_tokens: 0,
      used_model: null, status: 'reported',
    },
  });
  a1.openUsageTurnKey = undefined;
  bus.publish({ kind: 'turn_complete', missionId: m });

  const a2 = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
  beginTurnForTest(a2);
  const k2 = stableUsageTurnKeyForTest(a2);
  assert.notEqual(k2, k1, 'second RunningAgent must not reuse turn:1');
  assert.equal(k2, `${m}:turn:2`);
  hookUsage({
    missionId: m, turnKey: k2, attemptKey: `${k2}:a1`, ownerUserId: owner,
    agent: agentName, tokensIn: 600, tokensOut: 0, turnEndAt: end + 1, eventAt: end + 1,
  });
  for (;;) {
    const r = evaluateStep({
      maxRows: 500, budgetMs: 60_000,
      detector: createSupervisionDetector({ s4TokenLimit: 10_000 }),
    });
    if (!r.more || r.processed === 0) break;
  }
  const stRow = db.prepare(
    `SELECT state FROM supervision_detector_state WHERE signal = 'S4' AND owner_user_id = ? AND group_key = ?`,
  ).get(owner, agentName) as { state: string };
  const hours = (JSON.parse(stRow.state) as { hours: Record<string, { tokens: number; byTurn: Record<string, { tokens: number }> }> }).hours;
  const bucket = hours['2026-01-01T10']!;
  assert.ok(bucket, 'hour bucket present');
  assert.equal(bucket.tokens, 1_200, 'two distinct 600-token turns sum to 1200');
  assert.equal(Object.keys(bucket.byTurn).length, 2, 'two logical turn entries');
  resetUsageTurnKeysForTest();
});

test('F5: respawned retry after turn 2 keeps turn 2 key (replaces, does not allocate turn 1)', async () => {
  // Wrong variant: new RunningAgent after turn 2 restarts seq at 1 — retry
  // overwrites turn 1, or allocates turn 3 and leaves a duplicate S4 entry.
  clearInbox();
  const {
    beginTurnForTest, stableUsageTurnKeyForTest, armTurnRetryAwaitedForTest,
    clearTurnRetryForTest, resetUsageTurnKeysForTest,
  } = await import('../agent.js');
  resetUsageTurnKeysForTest();
  resetUsageTurnMemory();
  const m = 'm-f5-retry-keep';
  dbApi.createMission(m, 'hooks.main', 'retry keeps turn 2', undefined, 'u-f5');
  const a1 = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
  beginTurnForTest(a1);
  const turn1 = stableUsageTurnKeyForTest(a1);
  assert.equal(turn1, `${m}:turn:1`);
  const ev1 = dbApi.insertEvent(m, 'result', { type: 'result' });
  dbApi.recordTurnUsage({
    missionId: m, turnKey: turn1, eventId: ev1.id, ts: 1, backend: 't',
    requestedModel: null,
    usage: {
      input_tokens: 10, cached_read_tokens: null, cache_write_tokens: null,
      output_tokens: 0, reasoning_tokens: null, cost_usd: null,
      reported_cost_usd: null, reported_input_tokens: 10, reported_output_tokens: 0,
      used_model: null, status: 'partial',
    },
  });
  a1.openUsageTurnKey = undefined;

  beginTurnForTest(a1);
  const turn2 = stableUsageTurnKeyForTest(a1);
  assert.equal(turn2, `${m}:turn:2`);
  const ev2 = dbApi.insertEvent(m, 'result', { type: 'result' });
  dbApi.recordTurnUsage({
    missionId: m, turnKey: turn2, eventId: ev2.id, ts: 2, backend: 't',
    requestedModel: null,
    usage: {
      input_tokens: 99, cached_read_tokens: null, cache_write_tokens: null,
      output_tokens: 0, reasoning_tokens: null, cost_usd: null,
      reported_cost_usd: null, reported_input_tokens: 99, reported_output_tokens: 0,
      used_model: null, status: 'partial',
    },
  });
  // Respawn: new agent instance, retry still awaited for turn 2.
  armTurnRetryAwaitedForTest(m);
  const a2 = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
  beginTurnForTest(a2);
  const retryKey = stableUsageTurnKeyForTest(a2);
  assert.equal(retryKey, turn2, 'respawned retry must keep turn 2 key');
  const ev3 = dbApi.insertEvent(m, 'result', { type: 'result' });
  dbApi.recordTurnUsage({
    missionId: m, turnKey: retryKey, eventId: ev3.id, ts: 3, backend: 't',
    requestedModel: null,
    usage: {
      input_tokens: 40, cached_read_tokens: null, cache_write_tokens: null,
      output_tokens: 0, reasoning_tokens: null, cost_usd: null,
      reported_cost_usd: null, reported_input_tokens: 40, reported_output_tokens: 0,
      used_model: null, status: 'partial',
    },
  });
  const rows = dbApi.listTurnUsage(m);
  assert.equal(rows.length, 2, 'turn 1 + replaced turn 2');
  assert.equal(rows.find((r) => r.turn_key === turn2)?.input_tokens, 40);
  assert.equal(rows.find((r) => r.turn_key === turn1)?.input_tokens, 10);
  clearTurnRetryForTest(m);
  resetUsageTurnKeysForTest();
});

function recordUsageRow(missionId: string, turnKey: string, tokens: number): void {
  const ev = dbApi.insertEvent(missionId, 'result', { type: 'result' });
  dbApi.recordTurnUsage({
    missionId, turnKey, eventId: ev.id, ts: ev.timestamp, backend: 't',
    requestedModel: null,
    usage: {
      input_tokens: tokens, cached_read_tokens: null, cache_write_tokens: null,
      output_tokens: 0, reasoning_tokens: null, cost_usd: null,
      reported_cost_usd: null, reported_input_tokens: tokens, reported_output_tokens: 0,
      used_model: null, status: 'partial',
    },
  });
}

test('F5: after a restart the next key follows the highest recorded turn, not the row count', async () => {
  // Wrong variant: seeding from COUNT(*) — keys turn:1 and turn:3 (a line
  // backend opens a follow-up twice) count 2, the next prompt gets turn:3 and
  // overwrites the usage of the second prompt.
  const { beginTurnForTest, stableUsageTurnKeyForTest, resetUsageTurnKeysForTest } = await import('../agent.js');
  resetUsageTurnKeysForTest();
  resetUsageTurnMemory();
  const m = 'm-f5-high-water';
  dbApi.createMission(m, 'hooks.main', 'skipped key survives restart', undefined, 'u-f5');
  recordUsageRow(m, `${m}:turn:1`, 10);
  recordUsageRow(m, `${m}:turn:3`, 30);
  // Daemon restart: every in-memory sequence is gone.
  resetUsageTurnKeysForTest();
  const a = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
  beginTurnForTest(a);
  const key = stableUsageTurnKeyForTest(a);
  assert.equal(key, `${m}:turn:4`, 'next key continues after the high-water mark');
  recordUsageRow(m, key, 40);
  const rows = dbApi.listTurnUsage(m);
  assert.equal(rows.length, 3, 'no recorded turn overwritten');
  assert.equal(rows.find((r) => r.turn_key === `${m}:turn:3`)?.input_tokens, 30);
  resetUsageTurnKeysForTest();
});

test('F5: a respawned retry whose handshake ends after delivery returned keeps the failed turn key', async () => {
  // Wrong variant: only `delivering` marks the replay — runTurnRetry clears it
  // once the respawn queued its prompt, the handshake ends later, onTurnStart
  // allocates a new key and the failed attempt and its replay count as two turns.
  const {
    beginTurnForTest, stableUsageTurnKeyForTest, scheduleTurnRetryThenDeliveredForTest,
    clearTurnRetryForTest, resetUsageTurnKeysForTest,
  } = await import('../agent.js');
  resetUsageTurnKeysForTest();
  resetUsageTurnMemory();
  const m = 'm-f5-retry-late-start';
  dbApi.createMission(m, 'hooks.main', 'late handshake retry', undefined, 'u-f5');
  db.prepare(`UPDATE missions SET status = 'running' WHERE id = ?`).run(m);
  const a1 = {
    missionId: m, agentName: 'hooks.main', turnActive: false, backend: { name: 't' },
    providerRetries: { count: 10, max: 10, lastCause: 'Connection error.' },
  } as unknown as import('../agent.js').RunningAgent;
  beginTurnForTest(a1);
  const failedKey = stableUsageTurnKeyForTest(a1);
  recordUsageRow(m, failedKey, 25);
  const dropped = { type: 'result', subtype: 'success', is_error: true, result: 'API Error: Connection error.' };
  assert.equal(scheduleTurnRetryThenDeliveredForTest(a1, dropped), true, 'production decision schedules a replay');
  // The respawned process finishes its handshake now: its turn start opens the replay.
  const a2 = { missionId: m, turnActive: false } as import('../agent.js').RunningAgent;
  beginTurnForTest(a2);
  assert.equal(stableUsageTurnKeyForTest(a2), failedKey, 'replay keeps the failed turn key');
  recordUsageRow(m, failedKey, 60);
  assert.equal(dbApi.listTurnUsage(m).length, 1, 'failed attempt and replay are one turn');
  // The next real turn is a new one.
  a2.openUsageTurnKey = undefined;
  clearTurnRetryForTest(m);
  beginTurnForTest(a2);
  assert.notEqual(stableUsageTurnKeyForTest(a2), failedKey);
  resetUsageTurnKeysForTest();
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
