/**
 * "Task blocked" cards only when the person is needed (the maintainer 06/12/2026, scan of app test 8, B3):
 * with the General seated, a correction round parked for the General and a task the General
 * blocked itself raise no card, no blocked task rings as urgent, and the actor of a block is read
 * from the mission token only. Without the General, a blocked task still rings.
 *
 * `npm test -- src/task-blocked-alerts.test.ts`
 */
import './test-home.js';
import '../tests/helpers/all-backends.js';
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { config, setConfig } = await import('./config/load.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { startNotificationResolver } = await import('./notifications.js');
const { daemonMessage } = await import('./daemon-message.js');
const { registerRoutes } = await import('./plugins-bundled/kanban/routes.js');

const GENERAL = 'Jarvis';
upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'grok', model: 'grok-4.6', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { backend: 'grok', model: 'grok-4.6', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);

function fence(on: boolean): void {
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: on } } } });
}

function task(type: 'code' | 'merge' | 'review' = 'code'): string {
  const id = randomUUID();
  dbApi.createTask(id, `${type} task`, 'p.coder', { type, project: 'demo' });
  return id;
}

const cardOf = (id: string) => dbApi.listNotifications({ limit: 200 }).find((n) => n.task_id === id && n.type === 'alert' && n.dismissed_at == null);

async function withResolver(fn: () => Promise<void> | void): Promise<void> {
  const stop = startNotificationResolver();
  try { await fn(); } finally { stop(); }
}

test('General seated: a correction round parked for the General raises no card', async () => {
  fence(true);
  await withResolver(() => {
    const id = task();
    dbApi.updateTaskStatus(id, 'BLOCKED', {
      blockedReason: 'Review x asked for changes. This correction waits for the General.',
      blockedReasonCode: daemonMessage('review_findings_for_general', { reviewId: 'x', iteration: 2, max: 2 }),
    });
    assert.equal(cardOf(id), undefined);
  });
});

test('General seated: another blocked task keeps a card, never urgent, a merge included', async () => {
  fence(true);
  await withResolver(() => {
    const code = task();
    dbApi.updateTaskStatus(code, 'BLOCKED', { blockedReason: 'the slot is busy' });
    assert.equal(cardOf(code)?.urgent, 0);
    const merge = task('merge');
    dbApi.updateTaskStatus(merge, 'BLOCKED', { blockedReason: 'conflict on main' });
    assert.equal(cardOf(merge)?.urgent, 0, 'a held merge is the General\'s to sort out first');
  });
});

test('a task the General blocked itself raises no card; the event carries the actor', async () => {
  fence(true);
  const seen: unknown[] = [];
  const listen = (ev: { kind: string }): void => { if (ev.kind === 'task_blocked') seen.push(ev); };
  bus.on('event', listen);
  try {
    await withResolver(() => {
      const id = task();
      dbApi.updateTaskStatus(id, 'BLOCKED', { blockedReason: 'on hold until the plan is clear', byGeneral: true });
      assert.equal(cardOf(id), undefined);
      assert.deepEqual(seen.at(-1), { kind: 'task_blocked', taskId: id, reason: 'on hold until the plan is clear', byGeneral: true });
    });
  } finally {
    bus.off('event', listen);
  }
});

test('without the General seated a blocked task still rings, a correction round included', async () => {
  fence(false);
  try {
    await withResolver(() => {
      const id = task();
      dbApi.updateTaskStatus(id, 'BLOCKED', {
        blockedReason: 'Review x asked for changes.',
        blockedReasonCode: daemonMessage('review_findings_for_general', { reviewId: 'x', iteration: 2, max: 2 }),
      });
      assert.equal(cardOf(id)?.urgent, 1);
    });
  } finally {
    fence(true);
  }
});

/** `X-Test-Mission` stands for that mission's token; a body or header claim is not a token. */
async function withApi(fn: (base: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const mission = req.header('X-Test-Mission');
    req.auth = mission
      ? { kind: 'api-token', user: null, actorId: 'u-owner', isSuperadmin: true, missionId: mission, permissions: ['kanban:write'] } as unknown as typeof req.auth
      : { kind: 'daemon-token', user: null, isSuperadmin: true };
    next();
  });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try { await fn(`http://127.0.0.1:${port}`); } finally { server.close(); }
}

test('through the API: the General\'s token blocks without a card, a worker claiming the General\'s mission still makes one', async () => {
  fence(true);
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  const worker = randomUUID();
  dbApi.createMission(worker, 'p.coder', 'a worker');
  const block = (base: string, id: string, headers: Record<string, string>) => fetch(`${base}/api/tasks/${id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ status: 'BLOCKED', blocked_reason: 'hold' }),
  });
  await withResolver(() => withApi(async (base) => {
    const byGeneral = task();
    const r1 = await block(base, byGeneral, { 'X-Test-Mission': general });
    assert.equal(r1.status, 200, await r1.clone().text());
    assert.equal(dbApi.getTask(byGeneral)?.status, 'BLOCKED');
    assert.equal(cardOf(byGeneral), undefined);

    const byWorker = task();
    const r2 = await block(base, byWorker, { 'X-Test-Mission': worker, 'X-TIMON-Mission': general });
    assert.equal(r2.status, 200, await r2.clone().text());
    assert.equal(cardOf(byWorker)?.urgent, 0, 'a worker\'s block keeps its card');
  }));
});
