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
const { agentDir } = await import('../paths.js');
const { createTestAccount } = await import('../../tests/helpers/accounts.js');
const { issueMissionApiToken } = await import('../users/api-tokens.js');
const { resetObserveModeCache, hookRefusal, observe, runFieldsOf } = await import('./hooks.js');
const { resetEvidenceModeCache } = await import('./evidence.js');
const { recordWakeEvidence } = await import('../wake.js');
const { forbidden } = await import('../users/identity.js');
const { watchMissionComplete } = await import('../dispatcher.js');
const { sweepZombieMissions, forgetRunningMissionsForTest } = await import('../agent.js');
const { createDelegationHandler } = await import('../mission-delegation.js');
const { createDaemonAuthMiddleware } = await import('../plugins-bundled/http/auth.js');
const { registerRoutes: missions } = await import('../plugins-bundled/missions/routes.js');
const { registerRoutes: kanban } = await import('../plugins-bundled/kanban/routes.js');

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

