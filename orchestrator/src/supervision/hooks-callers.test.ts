/**
 * GA-1-B fix part A: real callers of supervision hooks (A1–A5).
 * Tests go through wake / forbidden / dispatcher / delegation / merge paths.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { Request, Response } from 'express';

const home = mkdtempSync(join(tmpdir(), 'timon-hooks-callers-'));
process.env.TIMON_HOME = home;
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
delete process.env.TIMON_SUPERVISION;

await import('../../tests/helpers/paid-license.js');
await import('../../tests/helpers/claude-provider.js');

const { db, dbApi, MAX_SYSTEM_REQUEUES } = await import('../db.js');
const { bus } = await import('../bus.js');
type BusEvent = import('../bus.js').BusEvent;
const { agentDir } = await import('../paths.js');
const { createTestAccount } = await import('../../tests/helpers/accounts.js');
const { issueMissionApiToken } = await import('../users/api-tokens.js');
const { resetObserveModeCache, hookRefusal, hookOutcome, observe, runFieldsOf } = await import('./hooks.js');
const { resetEvidenceModeCache } = await import('./evidence.js');
const { recordWakeEvidence } = await import('../wake.js');
const { forbidden } = await import('../users/identity.js');
const { watchMissionComplete, reconcileOrphanedTasks } = await import('../dispatcher.js');
const { sweepZombieMissions, forgetRunningMissionsForTest } = await import('../agent.js');
const { createDelegationHandler } = await import('../mission-delegation.js');
const { createDaemonAuthMiddleware } = await import('../plugins-bundled/http/auth.js');
const { registerRoutes: missions } = await import('../plugins-bundled/missions/routes.js');
const { registerRoutes: kanban } = await import('../plugins-bundled/kanban/routes.js');
const { evaluateStep } = await import('./evaluator.js');
const { createSupervisionDetector } = await import('./detectors.js');
const { S3_FAILURE_THRESHOLD } = await import('./constants.js');
const { cancelRun, completeWorkflowNode, failWorkflowMission } = await import('../workflows/engine.js');
const { completeRequestReplies, recordRequestDelivery } = await import('../agent-request-replies.js');

function clearInbox(): void {
  db.exec(`DELETE FROM supervision_inbox`);
  db.exec(`DELETE FROM supervision_unassigned`);
}

function inbox(kind: string): Array<{ logical_key: string; owner_user_id: string | null; data: string }> {
  return db.prepare(
    `SELECT logical_key, owner_user_id, data FROM supervision_inbox WHERE kind = ? ORDER BY seq`,
  ).all(kind) as Array<{ logical_key: string; owner_user_id: string | null; data: string }>;
}

function ensureAgent(name: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(agentDir(name), { recursive: true });
  writeFileSync(join(agentDir(name), 'system-prompt.md'), 'test');
  writeFileSync(join(agentDir(name), 'config.json'), JSON.stringify({ cwd: home, ...extra }));
}

ensureAgent('hooks.main', { role: 'orchestrator' });
ensureAgent('hooks.worker');
ensureAgent('lead', {});
ensureAgent('outsider', {});

const owner = createTestAccount(dbApi, {
  email: 'hooks-owner@example.test', name: 'HooksOwner', passwordHash: 'x', isSuperadmin: true,
});
const otherOwner = createTestAccount(dbApi, {
  email: 'hooks-other@example.test', name: 'Other', passwordHash: 'x', isSuperadmin: false,
});

function linkTaskToMission(taskId: string, missionId: string, opts: {
  ownerUserId?: string;
  requeueCount?: number;
  agentName?: string;
  type?: string;
} = {}): void {
  db.prepare(
    `UPDATE tasks SET mission_id = ?, status = 'IN_PROGRESS', owner_user_id = ?,
      requeue_count = ?, agent_name = COALESCE(?, agent_name), type = COALESCE(?, type) WHERE id = ?`,
  ).run(
    missionId,
    opts.ownerUserId ?? owner.id,
    opts.requeueCount ?? 0,
    opts.agentName ?? null,
    opts.type ?? null,
    taskId,
  );
}

// ——— A1: wake lookup throw does not become spawn failure ————————————————

test('A1: throwing task lookup in recordWakeEvidence does not throw to the caller', () => {
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const taskId = randomUUID();
  const msg = {
    id: randomUUID(),
    to_agent: 'hooks.main',
    from_agent: 'hooks.worker',
    from_mission: randomUUID(),
    to_mission: null as string | null,
    kind: 'notification' as const,
    payload: JSON.stringify({ kind: 'task_closed', task_id: taskId, summary: 'done' }),
    in_reply_to: null as string | null,
    created_at: Date.now(),
    picked_at: null as number | null,
    status: 'pending' as const,
    owner_user_id: owner.id,
    trace_id: null as string | null,
  };
  const orig = dbApi.getTask;
  let thrown = 0;
  dbApi.getTask = (() => { thrown += 1; throw new Error('lookup boom'); }) as typeof dbApi.getTask;
  try {
    assert.doesNotThrow(() => {
      recordWakeEvidence('hooks.main', [msg], 'delivered', `spawn:test:${msg.id}`);
    });
  } finally {
    dbApi.getTask = orig;
  }
  assert.ok(thrown > 0, 'the throwing task lookup must really have run');
});

test('A1: with supervision off, wake evidence lookups are not called', () => {
  clearInbox();
  process.env.TIMON_SUPERVISION = 'off';
  resetObserveModeCache();
  resetEvidenceModeCache();
  let observeRan = 0;
  observe('probe-off', () => { observeRan += 1; });
  assert.equal(observeRan, 0, 'observe itself must skip when off');

  let lookups = 0;
  const taskId = randomUUID();
  // Create the task so a mistaken observe path would find it and write a row.
  dbApi.createTask(taskId, 'off-spy', 'hooks.worker', { ownerUserId: owner.id });
  // No owner on the message → causeOwner must look up the task (if observe runs).
  const msg = {
    id: randomUUID(),
    to_agent: 'hooks.main',
    from_agent: 'hooks.worker',
    from_mission: randomUUID(),
    to_mission: null as string | null,
    kind: 'notification' as const,
    payload: JSON.stringify({ kind: 'task_closed', task_id: taskId }),
    in_reply_to: null as string | null,
    created_at: Date.now(),
    picked_at: null as number | null,
    status: 'pending' as const,
    owner_user_id: null as string | null,
    trace_id: null as string | null,
  };
  const orig = dbApi.getTask;
  dbApi.getTask = ((id: string) => {
    if (id === taskId) lookups += 1;
    return orig.call(dbApi, id);
  }) as typeof dbApi.getTask;
  try {
    recordWakeEvidence('hooks.main', [msg], 'delivered', `spawn:off:${msg.id}`);
    assert.equal(lookups, 0, 'causeOwner/getTask for the wake task must not run when off');
    assert.equal(inbox('wake').length, 0);
  } finally {
    dbApi.getTask = orig;
    delete process.env.TIMON_SUPERVISION;
    resetObserveModeCache();
    resetEvidenceModeCache();
  }
});

// ——— A1: forbidden 403 unchanged when mission lookup throws ————————————

test('A1: forbidden still returns the same 403 when owner lookup throws', () => {
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'hooks.main', 'authz test', undefined, owner.id);
  const state = { statusCode: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.statusCode = code; return res; },
    json(body: unknown) { state.body = body; return res; },
  } as unknown as Response;
  const req = {
    auth: {
      kind: 'api-token',
      missionId,
      user: { id: owner.id },
      isSuperadmin: false,
      permissions: ['kanban:read'],
    },
    method: 'POST',
    path: '/api/tasks',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request;

  const orig = dbApi.getMission;
  dbApi.getMission = (() => { throw new Error('mission lookup boom'); }) as typeof dbApi.getMission;
  try {
    const handled = forbidden(req, res, { kind: 'permission', permission: 'kanban:write' });
    assert.equal(handled, true);
    assert.equal(state.statusCode, 403);
    const body = state.body as { error: string; code: string };
    assert.equal(body.error, 'forbidden');
    assert.equal(typeof body.code, 'string');
  } finally {
    dbApi.getMission = orig;
  }
});

test('A1: usage owner lookup throw does not stop usage processing', async () => {
  // Wrong variant: a throwing getMission added in processEvent before
  // observeAgentUsage escapes to the caller; asserting only via
  // observeAgentUsage directly would stay green. Drive production
  // processEventForTest with a usage-bearing result.
  clearInbox();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { resetUsageTurnMemory } = await import('./hooks.js');
  const {
    observeAgentUsage, processEventForTest, beginTurnForTest, resetUsageTurnKeysForTest,
  } = await import('../agent.js');
  const { resultSuccessEvent } = await import('../backends/codecs/events.js');
  resetUsageTurnMemory();
  resetUsageTurnKeysForTest();
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'hooks.main', 'usage isolation', undefined, owner.id);
  const backend = {
    name: 'hooks-test',
    extractSessionId: () => null,
  } as import('../backends/types.js').Backend;
  const agent = {
    missionId,
    agentName: 'hooks.main',
    backend,
    spans: { missionId, traceId: missionId, turn: null, tools: new Map(), maxBytes: 256 },
    turnActive: false,
    turnSince: 1_000,
    budgetSince: 1_000,
    turnOpenedByTimon: false,
    rateLimited: false,
    interruptedBy: null,
    authFailed: false,
    sessionNotFound: false,
    handle: { closing: () => false },
  } as import('../agent.js').RunningAgent;
  beginTurnForTest(agent);
  const orig = dbApi.getMission;
  dbApi.getMission = ((id: string) => {
    throw new Error('usage owner boom');
  }) as typeof dbApi.getMission;
  try {
    assert.doesNotThrow(() => {
      processEventForTest(agent, resultSuccessEvent({
        usage: { inputTokens: 1, outputTokens: 2 },
        totalCostUsd: 0.01,
        counters: { cost: 'turn', tokens: 'turn' },
      }));
    }, 'processEvent must not throw when usage owner lookup fails inside observe');
    const rows = inbox('usage').filter((r) => JSON.parse(r.data).missionId === missionId);
    assert.equal(rows.length, 0, 'failed usage observe must not write usage');
    // Caller continues: production callback with a working lookup still records.
    dbApi.getMission = orig;
    observeAgentUsage({
      missionId,
      turnKey: 't2',
      attemptKey: `${missionId}:t2:event:2`,
      agentName: 'hooks.main',
      tokensIn: 5,
      tokensOut: 6,
      turnEndAt: 2_000,
      eventAt: 2_000,
    });
    const after = inbox('usage').filter((r) => JSON.parse(r.data).missionId === missionId);
    assert.equal(after.length, 1, 'usage hook result itself must succeed after lookup recovers');
    assert.equal(JSON.parse(after[0]!.data).tokensIn, 5);
  } finally {
    dbApi.getMission = orig;
    resetUsageTurnMemory();
    resetUsageTurnKeysForTest();
  }
});

// ——— A2: boot sweep → reconcile via dispatcher event path ——————————————

test('A2: sweep mission_complete is reconcile: requeue is restart_interrupted', () => {
  clearInbox();
  forgetRunningMissionsForTest();
  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'hooks.worker', 'sweep work', undefined, owner.id);
  dbApi.createTask(taskId, 'sweep task', 'hooks.worker', { ownerUserId: owner.id });
  linkTaskToMission(taskId, missionId, { requeueCount: 0 });

  const stop = watchMissionComplete();
  try {
    const swept = sweepZombieMissions();
    assert.ok(swept.includes(missionId));
    const rows = inbox('outcome');
    assert.ok(rows.length >= 1, 'outcome evidence written');
    const data = JSON.parse(rows[rows.length - 1]!.data) as { outcome: string };
    assert.equal(data.outcome, 'restart_interrupted');
  } finally {
    stop();
  }
});

test('A2: sweep with spent requeue budget is still restart_interrupted, not failed_terminal', () => {
  clearInbox();
  forgetRunningMissionsForTest();
  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'hooks.worker', 'sweep spent', undefined, owner.id);
  dbApi.createTask(taskId, 'spent task', 'hooks.worker', { ownerUserId: owner.id });
  linkTaskToMission(taskId, missionId, { requeueCount: MAX_SYSTEM_REQUEUES });

  const stop = watchMissionComplete();
  try {
    sweepZombieMissions();
    const rows = inbox('outcome');
    assert.ok(rows.length >= 1);
    const data = JSON.parse(rows[rows.length - 1]!.data) as { outcome: string };
    assert.equal(data.outcome, 'restart_interrupted');
  } finally {
    stop();
  }
});

test('A2: a live (non-sweep) mission_complete with requeue stays retry_recovered', () => {
  clearInbox();
  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'hooks.worker', 'live fail', undefined, owner.id);
  dbApi.finishMission(missionId, 'failed', -1);
  dbApi.createTask(taskId, 'live task', 'hooks.worker', { ownerUserId: owner.id });
  linkTaskToMission(taskId, missionId, { requeueCount: 0 });

  const stop = watchMissionComplete();
  try {
    bus.publish({ kind: 'mission_complete', missionId, status: 'failed', exitCode: -1, reason: 'crash' });
    const rows = inbox('outcome');
    assert.ok(rows.length >= 1);
    const data = JSON.parse(rows[rows.length - 1]!.data) as { outcome: string };
    assert.equal(data.outcome, 'retry_recovered');
  } finally {
    stop();
  }
});

// ——— F9: delegation refusal key only inside supervision-on path ————————

test('F9: off mode skips refusal-key serialization; throwing toString still 403', async () => {
  clearInbox();
  const parentId = randomUUID();
  dbApi.createMission(parentId, 'lead', 'f9 parent', undefined, owner.id);
  // Not running → first gate refuses with not_allowed (uses req.body for the key).
  dbApi.finishMission(parentId, 'completed', 0);
  const handler = createDelegationHandler(async () => {
    throw new Error('must not launch');
  });
  const throwingBody = {
    toJSON() { throw new Error('json boom'); },
    toString() { throw new Error('string boom'); },
  };
  const makeRes = () => {
    const state = { statusCode: 0, body: undefined as unknown };
    const res = {
      status(code: number) { state.statusCode = code; return res; },
      json(body: unknown) { state.body = body; return res; },
    };
    return { res: res as unknown as Response, state };
  };
  const baseReq = {
    auth: {
      kind: 'api-token' as const,
      missionId: parentId,
      user: { id: owner.id },
      isSuperadmin: false,
      permissions: [] as string[],
    },
    method: 'POST',
    path: '/api/missions/delegate',
    socket: { remoteAddress: '127.0.0.1' },
  };

  // Off mode: observe skips → throwing body is never serialized.
  process.env.TIMON_SUPERVISION = 'off';
  resetObserveModeCache();
  resetEvidenceModeCache();
  const off = makeRes();
  await handler({ ...baseReq, body: throwingBody } as unknown as Request, off.res);
  assert.equal(off.state.statusCode, 403);
  assert.equal(inbox('refusal').length, 0);
  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  resetEvidenceModeCache();

  // On mode: serialization failure uses constant fallback; still 403, never throws.
  const on = makeRes();
  await assert.doesNotReject(async () => {
    await handler({ ...baseReq, body: throwingBody } as unknown as Request, on.res);
  });
  assert.equal(on.state.statusCode, 403);
  assert.equal(inbox('refusal').length, 1, 'fallback key still records one refusal');
});

// ——— A4: delegation request key identity ————————————————————————————————

test('A4: five different delegation requests → five refusal rows; same request five times → one', async () => {
  clearInbox();
  const parentId = randomUUID();
  dbApi.createMission(parentId, 'lead', 'delegate parent', undefined, owner.id);
  const bearer = issueMissionApiToken(parentId);
  const delegation = createDelegationHandler(async () => {
    throw new Error('should not launch');
  });
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: 'hooks-op', required: true }));
  app.use(express.json());
  missions(app, delegation);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  try {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/api/missions/delegate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          agent_name: 'outsider',
          mission: 'Do the thing',
          idempotency_key: `key-${i}`,
        }),
      });
      assert.equal(r.status, 403);
    }
    assert.equal(inbox('refusal').length, 5, 'five distinct idempotency keys → five rows');

    clearInbox();
    for (let i = 0; i < 5; i++) {
      await fetch(`http://127.0.0.1:${port}/api/missions/delegate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          agent_name: 'outsider',
          mission: 'Do the thing',
          idempotency_key: 'same-key',
        }),
      });
    }
    assert.equal(inbox('refusal').length, 1, 'same request five times → one row');
  } finally {
    server.close();
  }
});

// ——— A4: merge refusal actor + sha in key ————————————————————————————————

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

/** Repo with `main` and a `feature` branch one commit ahead (not yet merged). */
function makeMergeRepo(): { repo: string; mainHead: string } {
  const repo = join(home, `repo-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.invalid');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), `one ${randomUUID()}\n`);
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'base');
  const mainHead = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(repo, 'feature.txt'), 'feature work\n');
  git(repo, 'add', 'feature.txt');
  git(repo, 'commit', '-q', '-m', 'feature');
  git(repo, 'checkout', '-q', 'main');
  return { repo, mainHead };
}

test('A4: merge refusal key includes sha; actor is refusing mission owner/agent', async () => {
  clearInbox();
  const { repo, mainHead } = makeMergeRepo();
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'hooks.main', 'merger', undefined, owner.id);

  // code → review → merge chain so the guard can prove the branch is outside main.
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'feature', 'hooks.worker', {
    ownerUserId: owner.id, type: 'code', baseBranch: 'main',
  });
  dbApi.setTaskWorktree(codeId, repo, 'feature', 'main');
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review feature', 'hooks.worker', {
    ownerUserId: owner.id, type: 'review', deps: [codeId], baseBranch: 'main',
  });
  dbApi.setTaskWorktree(reviewId, repo, 'feature', 'main');
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  dbApi.setTaskReviewedCommit(reviewId, git(repo, 'rev-parse', 'feature'));
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: 'verdict: pass' });

  const taskId = randomUUID();
  // Same owner so scopedDb can see the task; assignee agent differs from refusing mission agent.
  dbApi.createTask(taskId, 'merge me', 'hooks.worker', {
    ownerUserId: owner.id,
    type: 'merge',
    deps: [reviewId],
    baseBranch: 'main',
  });
  dbApi.setTaskWorktree(taskId, repo, `timon/merge/${taskId}`, 'main');
  linkTaskToMission(taskId, missionId, {
    ownerUserId: owner.id,
    agentName: 'hooks.worker',
    type: 'merge',
  });

  const bearer = issueMissionApiToken(missionId);
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: 'hooks-op', required: true }));
  app.use(express.json());
  kanban(app);
  const { registerRoutes: kanbanCode } = await import('../plugins-bundled/kanban-code/routes.js');
  kanbanCode(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  try {
    // mainHead is in main but does not contain `feature` → merge_not_proven.
    const r = await fetch(`http://127.0.0.1:${port}/api/tasks/${taskId}/merged-sha`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ sha: mainHead }),
    });
    assert.equal(r.status, 409, await r.text());
    const rows = inbox('refusal');
    assert.equal(rows.length, 1);
    assert.ok(rows[0]!.logical_key.includes(mainHead), 'key includes refused sha');
    assert.equal(rows[0]!.owner_user_id, owner.id, 'owner is refusing mission owner');
    const data = JSON.parse(rows[0]!.data) as { agent: string };
    assert.equal(data.agent, 'hooks.main', 'agent is refusing mission agent, not task assignee');
    assert.notEqual(data.agent, 'hooks.worker');
  } finally {
    server.close();
  }
});

test('A4: merge refusal with unknown mission owner counts unassigned', () => {
  clearInbox();
  const missionId = randomUUID();
  db.prepare(
    `INSERT INTO missions (id, agent_name, mission, status, started_at) VALUES (?, 'hooks.main', 'no owner', 'running', ?)`,
  ).run(missionId, Date.now());
  observe('test.merge.unassigned', () => {
    const mission = dbApi.getMission(missionId);
    hookRefusal({
      requestKey: `${missionId}:merge_not_proven:t:sha1`,
      ownerUserId: mission?.owner_user_id ?? null,
      agent: mission?.agent_name ?? 'unknown',
      code: 'merge_not_proven',
      missionId,
      ...runFieldsOf(missionId),
    });
  });
  assert.equal(inbox('refusal').length, 0);
  const unassigned = db.prepare(
    `SELECT count FROM supervision_unassigned WHERE kind = 'refusal'`,
  ).get() as { count: number } | undefined;
  assert.ok((unassigned?.count ?? 0) >= 1);
});

// ——— A5: usage gap contract ————————————————————————————————————————————

test('A5: unknown attempt (null tokens) still carries turnEndAt', async () => {
  clearInbox();
  const { hookUsage } = await import('./hooks.js');
  hookUsage({
    missionId: 'm', turnKey: 't', attemptKey: 'gap', ownerUserId: owner.id, agent: 'a',
    tokensIn: null, tokensOut: null, turnEndAt: 99_000,
  });
  const data = JSON.parse(inbox('usage')[0]!.data) as Record<string, unknown>;
  assert.equal(data.tokensIn, null);
  assert.equal(data.tokensOut, null);
  assert.equal(data.turnEndAt, 99_000);
});

test('A5: a turn end without usage evidence (any publisher) gets exactly one unknown usage row', async () => {
  clearInbox();
  resetObserveModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { hookUsage, watchUsageGaps } = await import('./hooks.js');
  const { bus } = await import('../bus.js');
  const stop = watchUsageGaps();
  try {
    // 1. No usage before the turn end -> one unknown row, owner and agent from the mission.
    const m1 = randomUUID();
    dbApi.createMission(m1, 'hooks.main', 'usage gap', undefined, owner.id);
    bus.publish({ kind: 'turn_complete', missionId: m1, outcome: 'failed', ended: true });
    let rows = inbox('usage').filter((r) => JSON.parse(r.data).missionId === m1);
    assert.equal(rows.length, 1);
    const d = JSON.parse(rows[0]!.data) as Record<string, unknown>;
    assert.equal(d.tokensIn, null);
    assert.equal(d.tokensOut, null);
    assert.equal(d.agent, 'hooks.main');
    assert.equal(rows[0]!.owner_user_id, owner.id);
    assert.equal(typeof d.turnEndAt, 'number');
    // 2. Next turn has usage -> its turn end adds no gap row.
    hookUsage({ missionId: m1, turnKey: 't2', attemptKey: `${m1}:t2:e1`, ownerUserId: owner.id,
      agent: 'hooks.main', tokensIn: 5, tokensOut: 7 });
    bus.publish({ kind: 'turn_complete', missionId: m1 });
    rows = inbox('usage').filter((r) => JSON.parse(r.data).missionId === m1);
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((r) => JSON.parse(r.data).tokensIn === null).length, 1);
    // 3. A turn that was never sent consumed nothing -> no row.
    bus.publish({ kind: 'turn_complete', missionId: m1, outcome: 'failed', ended: true, notSent: true });
    assert.equal(inbox('usage').filter((r) => JSON.parse(r.data).missionId === m1).length, 2);
    // 4. Supervision off -> no row, no read.
    process.env.TIMON_SUPERVISION = 'off';
    bus.publish({ kind: 'turn_complete', missionId: m1 });
    delete process.env.TIMON_SUPERVISION;
    assert.equal(inbox('usage').filter((r) => JSON.parse(r.data).missionId === m1).length, 2);
  } finally {
    stop();
  }
  // 5. Stopped watcher -> nothing.
  const m2 = randomUUID();
  dbApi.createMission(m2, 'hooks.main', 'after stop', undefined, owner.id);
  bus.publish({ kind: 'turn_complete', missionId: m2 });
  assert.equal(inbox('usage').filter((r) => JSON.parse(r.data).missionId === m2).length, 0);
});

// ——— C1: reconcile autoCloseTask reports outcomes to S3 ————————————————
// Wrong variant: only watchMissionComplete / reportInterruptionOutcome hook,
// while reconcileOrphanedTasks autoClose branches stay silent (review F2).

function drainSupervision(now?: number): void {
  for (;;) {
    let tickNow = now;
    if (tickNow === undefined) {
      const tip = (db.prepare(`SELECT MAX(event_at) AS n FROM supervision_inbox`).get() as { n: number | null }).n;
      if (tip != null) tickNow = tip;
    }
    const r = evaluateStep({
      maxRows: 500, budgetMs: 60_000, detector: createSupervisionDetector(), now: tickNow,
    });
    if (!r.more || r.processed === 0) break;
  }
}

function openS3(agent: string): Array<Record<string, unknown>> {
  return db.prepare(
    `SELECT * FROM supervision_incidents WHERE signal = 'S3' AND state IN ('active','quiet') AND group_key = ?`,
  ).all(agent) as Array<Record<string, unknown>>;
}

/** Successful result so autoClose does not refuse on an error turn. */
function seedCleanResult(missionId: string): void {
  dbApi.insertEvent(missionId, 'result', {
    type: 'result', subtype: 'success', is_error: false, result: 'Over.',
  });
}

/** Artefact so a chore autoClose may land DONE. */
function seedChoreArtefact(missionId: string): void {
  dbApi.insertUiDocument({
    id: randomUUID(),
    mission_id: missionId,
    owner_user_id: owner.id,
    origin_kind: 'agent',
    origin_id: 'hooks.worker',
    title: 'Done',
    html: '<p>report</p>',
    bridge: 'timon',
    height: null,
    expects_reply: 0,
    ref_provider: null,
    ref: null,
    project: null,
    mission_title: 'reconcile chore',
    task_id: null,
  });
}

test('C1: reconcile DONE recovers an open S3 incident through the evaluator', async () => {
  clearInbox();
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_cursor`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_coverage`);
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;

  const agent = `hooks.s3rec.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  const t0 = Date.now();
  for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
    hookOutcome({
      workKey: `seed-fail-${i}`,
      ownerUserId: owner.id,
      agent,
      outcome: 'failed_terminal',
      eventAt: t0 + i,
    });
  }
  drainSupervision(t0 + S3_FAILURE_THRESHOLD);
  assert.equal(openS3(agent).length, 1, 'S3 must be open before reconcile');

  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, agent, 'reconcile done', undefined, owner.id);
  dbApi.createTask(taskId, 'reconcile done chore', agent, { ownerUserId: owner.id, type: 'chore' });
  linkTaskToMission(taskId, missionId, { agentName: agent, type: 'chore' });
  seedCleanResult(missionId);
  seedChoreArtefact(missionId);
  dbApi.finishMission(missionId, 'completed', 0);

  clearInbox();
  await reconcileOrphanedTasks(0);

  assert.equal(dbApi.getTask(taskId)?.status, 'DONE');
  const outcomes = inbox('outcome');
  assert.equal(outcomes.length, 1, 'reconcile autoClose must write one outcome row');
  const data = JSON.parse(outcomes[0]!.data) as { outcome: string; workKey: string; progressForCause: boolean };
  assert.equal(data.outcome, 'completed');
  assert.equal(data.workKey, `task:${taskId}`);
  assert.equal(data.progressForCause, true);

  drainSupervision();
  assert.equal(openS3(agent).length, 0, 'completed reconcile outcome must recover S3');
  const resolved = db.prepare(
    `SELECT resolved_reason FROM supervision_incidents WHERE signal = 'S3' AND group_key = ? AND state = 'resolved'`,
  ).all(agent) as Array<{ resolved_reason: string }>;
  assert.ok(resolved.some((r) => r.resolved_reason === 'recovered'));
});

test('C1: reconcile autoClose BLOCKED records restart_interrupted, never failed_terminal', async () => {
  // Wrong variant: copying the live autoClose sites' failed_terminal for boot orphans.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;

  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'hooks.worker', 'orphan blocked', undefined, owner.id);
  dbApi.createTask(taskId, 'orphan blocked chore', 'hooks.worker', { ownerUserId: owner.id, type: 'chore' });
  linkTaskToMission(taskId, missionId, { type: 'chore' });
  seedCleanResult(missionId);
  // No artefact → autoClose refuses with no_evidence → BLOCKED.
  dbApi.finishMission(missionId, 'completed', 0);

  await reconcileOrphanedTasks(0);

  assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
  const outcomes = inbox('outcome').filter((r) => JSON.parse(r.data).workKey === `task:${taskId}`);
  assert.equal(outcomes.length, 1);
  const data = JSON.parse(outcomes[0]!.data) as { outcome: string; progressForCause?: boolean };
  assert.equal(data.outcome, 'restart_interrupted');
  // hookOutcome only encodes progressForCause when true.
  assert.equal(data.progressForCause, undefined);
});

test('C1: reconcile closure-ignored autoClose also records restart_interrupted', async () => {
  // Wrong variant: only the completed-mission autoClose branch hooks; the idle-reap branch stays silent.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;

  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'hooks.worker', 'closure ignored', undefined, owner.id);
  dbApi.createTask(taskId, 'closure ignored chore', 'hooks.worker', { ownerUserId: owner.id, type: 'chore' });
  linkTaskToMission(taskId, missionId, { type: 'chore' });
  seedCleanResult(missionId);
  // Mark 4 = closure question refused and reaper confirmed (endedAfterIgnoredClosure).
  db.prepare(`UPDATE missions SET closure_ignored = 4 WHERE id = ?`).run(missionId);
  dbApi.finishMission(missionId, 'terminated', 0, 'killed');

  await reconcileOrphanedTasks(0);

  assert.equal(dbApi.getTask(taskId)?.status, 'BLOCKED');
  const outcomes = inbox('outcome').filter((r) => JSON.parse(r.data).workKey === `task:${taskId}`);
  assert.equal(outcomes.length, 1);
  assert.equal(JSON.parse(outcomes[0]!.data).outcome, 'restart_interrupted');
});

test('C1: supervision off leaves reconcile result unchanged and writes no evidence', async () => {
  clearInbox();
  process.env.TIMON_SUPERVISION = 'off';
  resetObserveModeCache();
  resetEvidenceModeCache();

  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'hooks.worker', 'off reconcile', undefined, owner.id);
  dbApi.createTask(taskId, 'off reconcile chore', 'hooks.worker', { ownerUserId: owner.id, type: 'chore' });
  linkTaskToMission(taskId, missionId, { type: 'chore' });
  seedCleanResult(missionId);
  seedChoreArtefact(missionId);
  dbApi.finishMission(missionId, 'completed', 0);

  await reconcileOrphanedTasks(0);

  assert.equal(dbApi.getTask(taskId)?.status, 'DONE');
  assert.equal(inbox('outcome').length, 0);
  assert.equal(inbox('wake').length, 0);

  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  resetEvidenceModeCache();
});

// ——— C2: workflow-node + request settlement outcomes reach S3 ——————————
// Wrong variant: only task/dispatcher paths hook outcomes, while finishAgentNode
// terminal decisions and completeRequestReplies settlements stay silent (review F2).

/** One running agent node ready for failWorkflowMission / completeWorkflowNode. */
function workflowNodeFixture(agent: string, opts: { retries?: number; nodeId?: string } = {}): {
  runId: string; missionId: string; nodeId: string;
} {
  const nodeId = opts.nodeId ?? 'work';
  const retries = opts.retries ?? 0;
  const workflowId = randomUUID();
  const runId = randomUUID();
  const missionId = randomUUID();
  const now = Date.now();
  const definition = {
    schemaVersion: 1 as const,
    nodes: [
      { id: 'start', type: 'trigger.manual' as const, config: {} },
      { id: nodeId, type: 'agent' as const, config: { ref: agent, completion: 'turn', retries } },
    ],
    edges: [] as Array<{ id: string; from: string; fromPort: string; to: string; toPort: string }>,
    variables: [] as unknown[],
    settings: { maxParallel: 1, onError: 'fail' as const },
  };
  dbApi.insertWorkflow({
    id: workflowId, slug: `wf-${workflowId.slice(0, 8)}`, name: 'C2 node', description: null,
    project: null, owner_user_id: owner.id, draft: JSON.stringify(definition),
    published_version: 1, enabled: 1, created_at: now, updated_at: now, agent_name: null,
  });
  dbApi.insertWorkflowVersion({
    workflow_id: workflowId, version: 1, definition: JSON.stringify(definition),
    published_at: now, published_by: null,
  });
  dbApi.insertWorkflowRun({
    id: runId, workflow_id: workflowId, version: 1, status: 'running',
    trigger: '{}', input: '{}',
    context: JSON.stringify({ input: {}, vars: {}, trigger: {}, nodes: {}, run: { id: runId, started_at: now } }),
    error: null, started_at: now, ended_at: null, owner_user_id: owner.id,
    tokens_in: null, tokens_out: null, cost_usd: null,
  });
  for (const node of definition.nodes) {
    const active = node.id === nodeId;
    dbApi.insertWorkflowRunNode({
      run_id: runId, node_id: node.id, attempt: 1,
      status: active ? 'running' : 'ok',
      mission_id: active ? missionId : null,
      input: null, output: null, error: null, taken_port: active ? null : 'out',
      started_at: now, ended_at: active ? null : now,
      tokens_in: null, tokens_out: null,
    });
  }
  dbApi.createMission(
    missionId, agent, 'workflow node', { channel: 'workflow' }, owner.id, runId,
    { runId, nodeId },
  );
  return { runId, missionId, nodeId };
}

test('C2: three terminal workflow-node failures open S3 through the evaluator', () => {
  // Wrong variant: recording retry_recovered / unknown for exhausted node errors,
  // or skipping the hook so three terminal failures never open S3.
  clearInbox();
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_cursor`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_coverage`);
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;

  const agent = `hooks.s3node.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);

  for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
    const { missionId, runId } = workflowNodeFixture(agent, { nodeId: `n${i}` });
    failWorkflowMission(missionId, `terminal fail ${i}`);
    cancelRun(runId);
  }

  const outcomes = inbox('outcome').filter((r) => {
    const d = JSON.parse(r.data) as { agent: string; outcome: string };
    return d.agent === agent && d.outcome === 'failed_terminal';
  });
  assert.equal(outcomes.length, S3_FAILURE_THRESHOLD, 'each exhausted node failure must write failed_terminal');

  drainSupervision();
  assert.equal(openS3(agent).length, 1, 'three distinct terminal node failures must open S3');
});

test('C2: a queued node retry records no outcome', () => {
  // Wrong variant: treating the retry-queued branch as failed_terminal (counts toward S3).
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;

  const agent = `hooks.retry.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  const { missionId, runId, nodeId } = workflowNodeFixture(agent, { retries: 1 });
  failWorkflowMission(missionId, 'flaky once');

  const attempts = dbApi.listWorkflowRunNodes(runId).filter((n) => n.node_id === nodeId);
  assert.ok(attempts.some((n) => n.attempt === 2 && n.status === 'pending'), 'retry must be queued');
  assert.equal(
    inbox('outcome').filter((r) => JSON.parse(r.data).workKey?.includes(nodeId)).length,
    0,
    'queued retry must not record an outcome',
  );
  cancelRun(runId);
});

test('C2: a successful node after terminal failures recovers S3', () => {
  // Wrong variant: only recording failures, so completed never resets the streak / recovers.
  clearInbox();
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_cursor`);
  db.exec(`DELETE FROM supervision_detector_state`);
  db.exec(`DELETE FROM supervision_coverage`);
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;

  const agent = `hooks.s3ok.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);

  for (let i = 0; i < S3_FAILURE_THRESHOLD; i++) {
    const { missionId, runId } = workflowNodeFixture(agent, { nodeId: `fail${i}` });
    failWorkflowMission(missionId, `fail ${i}`);
    cancelRun(runId);
  }
  drainSupervision();
  assert.equal(openS3(agent).length, 1, 'S3 must be open before success');

  clearInbox();
  const ok = workflowNodeFixture(agent, { nodeId: 'recover' });
  assert.equal(completeWorkflowNode(ok.runId, ok.nodeId, { text: 'recovered' }), true);
  cancelRun(ok.runId);

  const completed = inbox('outcome').filter((r) => {
    const d = JSON.parse(r.data) as { agent: string; outcome: string };
    return d.agent === agent && d.outcome === 'completed';
  });
  assert.equal(completed.length, 1, 'successful terminal node must record completed');

  drainSupervision();
  assert.equal(openS3(agent).length, 0, 'completed node outcome must recover S3');
  const resolved = db.prepare(
    `SELECT resolved_reason FROM supervision_incidents WHERE signal = 'S3' AND group_key = ? AND state = 'resolved'`,
  ).all(agent) as Array<{ resolved_reason: string }>;
  assert.ok(resolved.some((r) => r.resolved_reason === 'recovered'));
});

test('C2: a request settled with a terminal failure records one outcome', () => {
  // Wrong variant: only hooking the reply enqueue, never the durable settlement itself.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;

  const agent = `hooks.req.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  ensureAgent('hooks.asker');
  const sender = randomUUID();
  const recipient = randomUUID();
  dbApi.createMission(sender, 'hooks.asker', 'question', undefined, owner.id);
  dbApi.createMission(recipient, agent, 'answer', undefined, owner.id);
  const request = dbApi.enqueueMessage({
    id: randomUUID(), fromMission: sender, fromAgent: 'hooks.asker',
    toAgent: agent, kind: 'request', payload: 'Need a status?',
    ownerUserId: owner.id,
  });
  const event = dbApi.insertEvent(recipient, 'user', {
    message: { content: request.payload },
  });
  recordRequestDelivery(recipient, event.id, [request.id]);

  completeRequestReplies(recipient, 'failed');

  const outcomes = inbox('outcome').filter((r) => {
    const d = JSON.parse(r.data) as { workKey: string; outcome: string; agent: string };
    return d.workKey === `request:${request.id}`;
  });
  assert.equal(outcomes.length, 1);
  const data = JSON.parse(outcomes[0]!.data) as { outcome: string; agent: string };
  assert.equal(data.outcome, 'failed_terminal');
  assert.equal(data.agent, agent);
});

test('C2: a request cut by a new input or a stopped mission never counts as failed_terminal', () => {
  // Wrong variant: every non-completed settlement maps to failed_terminal — a
  // human's new input or a stop/reap of the recipient would feed S3 as if the
  // recipient's work had failed.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;
  const agent = `hooks.reqcut.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  ensureAgent('hooks.asker');
  const settle = (terminal: string, interrupt: boolean): string => {
    const sender = randomUUID();
    const recipient = randomUUID();
    dbApi.createMission(sender, 'hooks.asker', 'question', undefined, owner.id);
    dbApi.createMission(recipient, agent, 'answer', undefined, owner.id);
    const request = dbApi.enqueueMessage({
      id: randomUUID(), fromMission: sender, fromAgent: 'hooks.asker',
      toAgent: agent, kind: 'request', payload: 'Need a status?', ownerUserId: owner.id,
    });
    const event = dbApi.insertEvent(recipient, 'user', { message: { content: request.payload } });
    recordRequestDelivery(recipient, event.id, [request.id]);
    if (interrupt) dbApi.insertEvent(recipient, 'user', { message: { content: 'never mind, do this instead' } });
    completeRequestReplies(recipient, terminal);
    const rows = inbox('outcome').filter((r) => JSON.parse(r.data).workKey === `request:${request.id}`);
    assert.equal(rows.length, 1);
    return (JSON.parse(rows[0]!.data) as { outcome: string }).outcome;
  };
  assert.equal(settle('completed', true), 'planned_stop', 'a new input cut the turn');
  assert.equal(settle('terminated', false), 'unknown', 'a stopped or reaped mission says nothing about the work');
});

test('C2: a workflow node reconciled after a restart records restart_interrupted', async () => {
  // Wrong variant: the reconcile branch shares the failure kind of a real node
  // error, so every daemon restart counts toward S3 for each stranded node.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { reconcile } = await import('../workflows/engine.js');
  const agent = `hooks.wfrestart.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  const { missionId, runId, nodeId } = workflowNodeFixture(agent, { nodeId: 'stranded' });
  // The node's mission died with the daemon: reconcile finds it no longer running.
  db.prepare(`UPDATE missions SET status = 'terminated' WHERE id = ?`).run(missionId);
  await reconcile();
  const rows = inbox('outcome').filter((r) => JSON.parse(r.data).workKey?.startsWith(`node:${runId}:${nodeId}:`));
  assert.equal(rows.length, 1);
  assert.equal((JSON.parse(rows[0]!.data) as { outcome: string }).outcome, 'restart_interrupted');
  cancelRun(runId);
});

test('C3: workflow bus failures carry their kind: rate limit quota, stop planned, sweep restart', async () => {
  // Wrong variant (ga1bcodex6 #1): the workflow bus handler forwards every
  // interruption to failWorkflowMission with the default failed_terminal —
  // three rate-limited nodes without retries open S3 for the agent.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { workflowBusEvent } = await import('../plugins-bundled/workflows/index.js');
  const agent = `hooks.wfkind.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  const cases: Array<[string, (missionId: string) => BusEvent, string]> = [
    ['rl', (id) => ({ kind: 'event', missionId: id, type: 'rate_limit', payload: {}, timestamp: Date.now() } as BusEvent), 'quota'],
    ['stop', (id) => ({ kind: 'event', missionId: id, type: 'turn_interrupted', payload: {}, timestamp: Date.now() } as BusEvent), 'planned_stop'],
    ['sweep', (id) => ({ kind: 'mission_complete', missionId: id, status: 'failed', exitCode: null, fromSweep: true }), 'restart_interrupted'],
    ['quota-end', (id) => ({ kind: 'mission_complete', missionId: id, status: 'failed', exitCode: 1, reason: 'rate_limit' }), 'quota'],
    ['failed', (id) => ({ kind: 'mission_complete', missionId: id, status: 'failed', exitCode: 1 }), 'failed_terminal'],
  ];
  for (const [name, ev, want] of cases) {
    const { missionId, runId, nodeId } = workflowNodeFixture(agent, { nodeId: `k-${name}` });
    workflowBusEvent(ev(missionId));
    const rows = inbox('outcome').filter((r) => JSON.parse(r.data).workKey?.startsWith(`node:${runId}:${nodeId}:`));
    assert.equal(rows.length, 1, name);
    assert.equal((JSON.parse(rows[0]!.data) as { outcome: string }).outcome, want, name);
    cancelRun(runId);
  }
});

test('C3: a request settled on a 429 or by the boot sweep never counts as failed_terminal', async () => {
  // Wrong variant (ga1bcodex6 #2): only `transient_failure` marks a provider
  // failure — a 429 result (deliberately not annotated) and a mission the boot
  // sweep ended `failed` both settle the request as failed_terminal.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { reconcileRequestReplies } = await import('../agent-request-replies.js');
  const agent = `hooks.req429.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  ensureAgent('hooks.asker');
  const open = (): { recipient: string; requestId: string } => {
    const sender = randomUUID();
    const recipient = randomUUID();
    dbApi.createMission(sender, 'hooks.asker', 'question', undefined, owner.id);
    dbApi.createMission(recipient, agent, 'answer', undefined, owner.id);
    const request = dbApi.enqueueMessage({
      id: randomUUID(), fromMission: sender, fromAgent: 'hooks.asker',
      toAgent: agent, kind: 'request', payload: 'Need a status?', ownerUserId: owner.id,
    });
    const event = dbApi.insertEvent(recipient, 'user', { message: { content: request.payload } });
    recordRequestDelivery(recipient, event.id, [request.id]);
    return { recipient, requestId: request.id };
  };
  const kindOf = (requestId: string): string => {
    const rows = inbox('outcome').filter((r) => JSON.parse(r.data).workKey === `request:${requestId}`);
    assert.equal(rows.length, 1);
    return (JSON.parse(rows[0]!.data) as { outcome: string }).outcome;
  };
  // A 429 result, without Timon's transient annotation.
  const a = open();
  dbApi.insertEvent(a.recipient, 'result', {
    type: 'result', subtype: 'success', is_error: true, api_error_status: 429,
    result: 'API Error: 429 rate_limit_error',
  });
  completeRequestReplies(a.recipient, 'failed');
  assert.equal(kindOf(a.requestId), 'quota');
  // The boot sweep ended the mission `failed`; the request settles at boot.
  const b = open();
  dbApi.finishMission(b.recipient, 'failed', null);
  reconcileRequestReplies(true);
  assert.equal(kindOf(b.requestId), 'restart_interrupted');
});

test('C4: limits, stops and passes keep their kind (ga1bcodex7)', async () => {
  // Wrong variants: (1) a workflow node whose turn hit a rate_limit_event and
  // then failed records failed_terminal; (2) a zero-token "Usage limit reached"
  // result with is_error false answers the request as completed; (3) the
  // reaper's terminated/killed reads as failed_terminal; (4) the recurring
  // reconcile pass marks every unsettled end restart_interrupted, and the
  // sweep flag hides a persisted user_stop.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { workflowBusEvent } = await import('../plugins-bundled/workflows/index.js');
  const { reconcileRequestReplies } = await import('../agent-request-replies.js');
  const { outcomeKindOfMissionEnd } = await import('./hooks.js');
  const agent = `hooks.c4.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  ensureAgent('hooks.asker');

  // (1) Production bus path: the provider's rate_limit_event, then the failed result.
  const node = workflowNodeFixture(agent, { nodeId: 'limited' });
  const limitEvent = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } };
  dbApi.insertEvent(node.missionId, 'rate_limit_event', limitEvent);
  const failed = { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 429' };
  dbApi.insertEvent(node.missionId, 'result', failed);
  workflowBusEvent({ kind: 'event', missionId: node.missionId, type: 'result', payload: failed, timestamp: Date.now() } as BusEvent);
  const nodeRows = inbox('outcome').filter((r) => JSON.parse(r.data).workKey?.startsWith(`node:${node.runId}:limited:`));
  assert.equal(nodeRows.length, 1);
  assert.equal((JSON.parse(nodeRows[0]!.data) as { outcome: string }).outcome, 'quota');
  cancelRun(node.runId);

  const open = (): { recipient: string; requestId: string } => {
    const sender = randomUUID();
    const recipient = randomUUID();
    dbApi.createMission(sender, 'hooks.asker', 'question', undefined, owner.id);
    dbApi.createMission(recipient, agent, 'answer', undefined, owner.id);
    const request = dbApi.enqueueMessage({
      id: randomUUID(), fromMission: sender, fromAgent: 'hooks.asker',
      toAgent: agent, kind: 'request', payload: 'Need a status?', ownerUserId: owner.id,
    });
    const event = dbApi.insertEvent(recipient, 'user', { message: { content: request.payload } });
    recordRequestDelivery(recipient, event.id, [request.id]);
    return { recipient, requestId: request.id };
  };
  const kindOf = (requestId: string): string => {
    const rows = inbox('outcome').filter((r) => JSON.parse(r.data).workKey === `request:${requestId}`);
    assert.equal(rows.length, 1);
    return (JSON.parse(rows[0]!.data) as { outcome: string }).outcome;
  };
  // (2) Zero-token usage limit reported as a plain result.
  const z = open();
  dbApi.insertEvent(z.recipient, 'result', {
    type: 'result', subtype: 'success', is_error: false, error: 'Usage limit reached',
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  completeRequestReplies(z.recipient, 'completed');
  assert.equal(kindOf(z.requestId), 'quota');
  // (3) The reaper's stop.
  assert.equal(outcomeKindOfMissionEnd('terminated', 'killed'), 'unknown');
  // (4) Recurring pass: a plain failure stays failed; a persisted user_stop at boot stays planned.
  const live = open();
  dbApi.finishMission(live.recipient, 'failed', null);
  reconcileRequestReplies(false);
  assert.equal(kindOf(live.requestId), 'failed_terminal');
  assert.equal(outcomeKindOfMissionEnd('terminated', 'user_stop', true), 'planned_stop');
});

test('C5: quota answers, skipped attempts and stops in flight (ga1bcodex8)', async () => {
  // Wrong variants: (1) a zero-token "usage limit" answer (is_error false) takes
  // the node's success route; (2) the usage limit of a steered attempt replaces
  // the valid answer of the turn that followed; (3) a failed turn of a mission
  // being stopped settles its request as failed_terminal before mission_complete.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { workflowBusEvent } = await import('../plugins-bundled/workflows/index.js');
  const { startWake } = await import('../wake.js');
  const agent = `hooks.c5.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  ensureAgent('hooks.asker');

  // (1) Zero-token quota answer through the production bus handler.
  const node = workflowNodeFixture(agent, { nodeId: 'quota-answer' });
  const quota = {
    type: 'result', subtype: 'success', is_error: false, result: 'Usage limit reached',
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  dbApi.insertEvent(node.missionId, 'result', quota);
  workflowBusEvent({ kind: 'event', missionId: node.missionId, type: 'result', payload: quota, timestamp: Date.now() } as BusEvent);
  const nodeRow = dbApi.listWorkflowRunNodes(node.runId).find((n) => n.node_id === 'quota-answer');
  assert.notEqual(nodeRow?.taken_port, 'done', 'a quota answer never takes the success route');
  const nodeOut = inbox('outcome').filter((r) => JSON.parse(r.data).workKey?.startsWith(`node:${node.runId}:quota-answer:`));
  assert.equal(nodeOut.length, 1);
  assert.equal((JSON.parse(nodeOut[0]!.data) as { outcome: string }).outcome, 'quota');
  cancelRun(node.runId);

  const open = (): { recipient: string; requestId: string } => {
    const sender = randomUUID();
    const recipient = randomUUID();
    dbApi.createMission(sender, 'hooks.asker', 'question', undefined, owner.id);
    dbApi.createMission(recipient, agent, 'answer', undefined, owner.id);
    const request = dbApi.enqueueMessage({
      id: randomUUID(), fromMission: sender, fromAgent: 'hooks.asker',
      toAgent: agent, kind: 'request', payload: 'Need a status?', ownerUserId: owner.id,
    });
    const event = dbApi.insertEvent(recipient, 'user', { message: { content: request.payload } });
    recordRequestDelivery(recipient, event.id, [request.id]);
    return { recipient, requestId: request.id };
  };
  const outcomesOf = (requestId: string): string[] => inbox('outcome')
    .filter((r) => JSON.parse(r.data).workKey === `request:${requestId}`)
    .map((r) => (JSON.parse(r.data) as { outcome: string }).outcome);

  // (2) Steered attempt hit a 429, the steered turn then answers.
  const s = open();
  dbApi.insertEvent(s.recipient, 'result', {
    type: 'result', subtype: 'success', is_error: true, api_error_status: 429, timon_steered: true,
  });
  dbApi.insertEvent(s.recipient, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'All green.' });
  completeRequestReplies(s.recipient, 'completed');
  assert.deepEqual(outcomesOf(s.requestId), ['completed']);

  // (3) Through wake: failed turn while stopping, then the stop's mission_complete.
  const stopWake = startWake();
  try {
    const t = open();
    dbApi.insertEvent(t.recipient, 'result', { type: 'result', subtype: 'error', is_error: true, result: 'stopped' });
    bus.publish({ kind: 'turn_complete', missionId: t.recipient, outcome: 'failed', ended: true, stopping: true });
    assert.deepEqual(outcomesOf(t.requestId), [], 'not settled by the failed turn of a stopping mission');
    bus.publish({ kind: 'mission_complete', missionId: t.recipient, status: 'terminated', exitCode: null, reason: 'user_stop' });
    assert.deepEqual(outcomesOf(t.requestId), ['planned_stop']);
  } finally {
    stopWake();
  }
});

test('C6: stops in flight and person interrupts settle as planned_stop (ga1bcodex9)', async () => {
  // Wrong variants: (1) the recurring sweep settles a stopping mission's failed
  // turn as failed_terminal before mission_complete; (2) an ACP cancel with
  // `is_error: false` answers the request as completed; (3) a workflow node's
  // error result flushed while stopping finalizes it as failed_terminal.
  clearInbox();
  resetObserveModeCache();
  resetEvidenceModeCache();
  delete process.env.TIMON_SUPERVISION;
  const { workflowBusEvent } = await import('../plugins-bundled/workflows/index.js');
  const { isStopping, setStoppingForTest } = await import('../agent.js');
  const { reconcileRequestReplies } = await import('../agent-request-replies.js');
  const agent = `hooks.c6.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  ensureAgent('hooks.asker');
  const open = (): { recipient: string; requestId: string } => {
    const sender = randomUUID();
    const recipient = randomUUID();
    dbApi.createMission(sender, 'hooks.asker', 'question', undefined, owner.id);
    dbApi.createMission(recipient, agent, 'answer', undefined, owner.id);
    const request = dbApi.enqueueMessage({
      id: randomUUID(), fromMission: sender, fromAgent: 'hooks.asker',
      toAgent: agent, kind: 'request', payload: 'Need a status?', ownerUserId: owner.id,
    });
    const event = dbApi.insertEvent(recipient, 'user', { message: { content: request.payload } });
    recordRequestDelivery(recipient, event.id, [request.id]);
    return { recipient, requestId: request.id };
  };
  const outcomesOf = (requestId: string): string[] => inbox('outcome')
    .filter((r) => JSON.parse(r.data).workKey === `request:${requestId}`)
    .map((r) => (JSON.parse(r.data) as { outcome: string }).outcome);

  // (1) Recurring sweep while the mission is being stopped.
  const s = open();
  assert.equal(dbApi.getMission(s.recipient)?.status, 'running');
  dbApi.insertEvent(s.recipient, 'result', { type: 'result', subtype: 'error', is_error: true, result: 'stopped' });
  setStoppingForTest(s.recipient, true);
  try {
    reconcileRequestReplies(false, isStopping);
    assert.deepEqual(outcomesOf(s.requestId), [], 'the sweep leaves a stopping mission to its mission_complete');
  } finally {
    setStoppingForTest(s.recipient, false);
  }
  completeRequestReplies(s.recipient, 'terminated', { reason: 'user_stop' });
  assert.deepEqual(outcomesOf(s.requestId), ['planned_stop']);

  // (2) A person's interrupt on a protocol session: cancelled, not an error.
  const c = open();
  dbApi.insertEvent(c.recipient, 'turn_interrupted', { type: 'turn_interrupted', resumable: true, backend: 'acp', turn_active: true });
  dbApi.insertEvent(c.recipient, 'result', { type: 'result', subtype: 'cancelled', is_error: false, result: 'Half an ans' });
  completeRequestReplies(c.recipient, 'completed');
  assert.deepEqual(outcomesOf(c.requestId), ['planned_stop']);

  // (3) Workflow nodes of a stopping mission: the result is classified now,
  // never ignored (ga1bcodex10 #1 #2: a quota pause may send no mission_complete;
  // a valid output flushed in the grace period still counts).
  const nodeRun = (id: string, payload: Record<string, unknown>) => {
    const node = workflowNodeFixture(agent, { nodeId: id });
    dbApi.insertEvent(node.missionId, 'result', payload);
    setStoppingForTest(node.missionId, true);
    try {
      workflowBusEvent({ kind: 'event', missionId: node.missionId, type: 'result', payload, timestamp: Date.now() } as BusEvent);
    } finally {
      setStoppingForTest(node.missionId, false);
    }
    const outcomes = inbox('outcome')
      .filter((r) => JSON.parse(r.data).workKey?.startsWith(`node:${node.runId}:${id}:`))
      .map((r) => (JSON.parse(r.data) as { outcome: string }).outcome);
    const port = dbApi.listWorkflowRunNodes(node.runId).find((n) => n.node_id === id)?.taken_port ?? null;
    workflowBusEvent({ kind: 'mission_complete', missionId: node.missionId, status: 'terminated', exitCode: null, reason: 'user_stop' } as BusEvent);
    cancelRun(node.runId);
    return { outcomes, port };
  };
  const stopped = nodeRun('stop-error', { type: 'result', subtype: 'error', is_error: true, result: 'terminated' });
  assert.deepEqual(stopped.outcomes, ['planned_stop'], 'an error flushed while stopping is the stop');
  const limited = nodeRun('stop-429', { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'rate limited' });
  assert.deepEqual(limited.outcomes, ['quota'], 'a 429 in the result closes the node as quota at once');
  const valid = nodeRun('stop-ok', { type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 5, output_tokens: 7 } });
  assert.ok(valid.port && valid.port !== 'error', `a valid output in the grace period keeps its route (port ${valid.port})`);
  assert.ok(!valid.outcomes.some((o) => o !== 'completed'), `no failure kind for a valid output: ${valid.outcomes.join(',')}`);

  // (4) The turn finished before the cancel took effect: its answer stands (ga1bcodex10 #3).
  const raced = open();
  dbApi.insertEvent(raced.recipient, 'turn_interrupted', { type: 'turn_interrupted', resumable: true, backend: 'acp', turn_active: true });
  dbApi.insertEvent(raced.recipient, 'result', { type: 'result', subtype: 'success', is_error: false, result: 'All green.' });
  completeRequestReplies(raced.recipient, 'completed');
  assert.deepEqual(outcomesOf(raced.requestId), ['completed']);
});

test('C2: supervision off writes no workflow-node or request evidence', () => {
  // Wrong variant: reading missions / writing evidence even when TIMON_SUPERVISION=off.
  clearInbox();
  process.env.TIMON_SUPERVISION = 'off';
  resetObserveModeCache();
  resetEvidenceModeCache();

  const agent = `hooks.offnode.${randomUUID().slice(0, 6)}`;
  ensureAgent(agent);
  const { missionId, runId } = workflowNodeFixture(agent);
  failWorkflowMission(missionId, 'off');
  cancelRun(runId);

  ensureAgent('hooks.asker');
  const sender = randomUUID();
  const recipient = randomUUID();
  dbApi.createMission(sender, 'hooks.asker', 'q', undefined, owner.id);
  dbApi.createMission(recipient, agent, 'a', undefined, owner.id);
  const request = dbApi.enqueueMessage({
    id: randomUUID(), fromMission: sender, fromAgent: 'hooks.asker',
    toAgent: agent, kind: 'request', payload: '?', ownerUserId: owner.id,
  });
  const event = dbApi.insertEvent(recipient, 'user', { message: { content: '?' } });
  recordRequestDelivery(recipient, event.id, [request.id]);
  completeRequestReplies(recipient, 'failed');

  assert.equal(inbox('outcome').length, 0);
  assert.equal(inbox('wake').length, 0);

  delete process.env.TIMON_SUPERVISION;
  resetObserveModeCache();
  resetEvidenceModeCache();
});

