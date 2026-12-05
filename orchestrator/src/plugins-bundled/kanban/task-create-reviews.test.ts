/**
 * `reviews` on `POST /api/tasks`: the extra review lenses of a code task reach
 * its row (`review_roles`), where the verification loop reads them. On any
 * other type they mean nothing and are not stored; an unknown lens is a 400.
 */
import '../../test-home.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import express from 'express';
import { dbApi } from '../../db.js';
import { registerRoutes } from './routes.js';
await import('../../../tests/helpers/claude-provider.js');

const OWNER = randomUUID();
const app = express();
app.use((req, _res, next) => {
  req.auth = { kind: 'api-token', isSuperadmin: false, actorId: OWNER, permissions: ['kanban:read', 'kanban:write'] };
  next();
});
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function create(body: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}/api/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'lens witness', agent_name: 'witness', ...body }),
  });
}

async function createdId(r: Response): Promise<string> {
  assert.equal(r.status, 201, await r.clone().text());
  const json = (await r.json()) as { id?: string; task?: { id: string } };
  const id = json.task?.id ?? json.id;
  assert.ok(id);
  return id;
}

test('a code task keeps the lenses it was given', async () => {
  const id = await createdId(await create({ type: 'code', reviews: ['security', 'ui'] }));
  assert.deepEqual(JSON.parse(dbApi.getTask(id)?.review_roles ?? 'null'), ['security', 'ui']);
});

test('a code task with no lenses stores none: one correctness review, as before', async () => {
  const id = await createdId(await create({ type: 'code' }));
  assert.equal(dbApi.getTask(id)?.review_roles ?? null, null);
});

test('lenses on a task that is not code are not stored', async () => {
  const id = await createdId(await create({ type: 'research', reviews: ['security'] }));
  assert.equal(dbApi.getTask(id)?.review_roles ?? null, null);
});

test('an unknown lens is a 400 and creates nothing', async () => {
  const before = dbApi.listTasks().length;
  const r = await create({ type: 'code', reviews: ['nonsense'] });
  assert.equal(r.status, 400);
  assert.equal(dbApi.listTasks().length, before);
});
