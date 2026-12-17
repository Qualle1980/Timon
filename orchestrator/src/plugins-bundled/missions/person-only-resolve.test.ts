/**
 * POST /api/permissions/:id/resolve: person-only cards refuse the daemon
 * token's Allow. The route must use `PERSON_ONLY_TOOLS` (permissions.ts) as
 * its source of truth — a local copy that listed only deploy_rebuild and
 * browser_start drifted from mcp__timon__task_integrate.
 *
 * `npm test -- src/plugins-bundled/missions/person-only-resolve.test.ts`
 */
import { createTestAccount } from '../../../tests/helpers/accounts.js';
import '../../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';

await import('../../../tests/helpers/paid-license.js');

const { dbApi } = await import('../../db.js');
const { upsertAgent } = await import('../../agent.js');
const { registerRoutes: registerMissionRoutes } = await import('./routes.js');
const { listPending, requestPermission, resolvePermission, PERSON_ONLY_TOOLS } = await import('../../permissions.js');
const { personOnlyReason } = await import('../../general/person-only.js');

const owner = createTestAccount(dbApi, {
  email: 'person-only@example.com', name: 'owner', passwordHash: 'x', isSuperadmin: true,
});
const AGENT = 'person.only.coder';
upsertAgent({
  name: AGENT, system_prompt: 'witness',
  config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [] },
});

type Fake = { kind: 'daemon-token' | 'session'; userId?: string };
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const raw = req.header('x-test-auth');
  if (raw) {
    const fake = JSON.parse(raw) as Fake;
    const user = fake.userId ? dbApi.getUserById(fake.userId) ?? null : null;
    req.auth = {
      kind: fake.kind, user,
      isSuperadmin: fake.kind === 'daemon-token' || !!user?.is_superadmin,
      missionId: null,
    };
  }
  next();
});
registerMissionRoutes(app);
const server = createServer(app);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
test.after(() => { server.closeAllConnections(); server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function resolve(cardId: string, auth: Fake, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}/api/permissions/${cardId}/resolve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-auth': JSON.stringify(auth) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

let seq = 0;
function openCard(toolName: string, input: unknown): { missionId: string; cardId: string; decision: Promise<unknown> } {
  const missionId = `m-person-only-${++seq}`;
  dbApi.createMission(missionId, AGENT, 'work', undefined, owner.id);
  const toolUseId = `tu-person-only-${seq}`;
  const decision = requestPermission({
    mission_id: missionId, agent: AGENT, tool_name: toolName, input, tool_use_id: toolUseId,
  });
  const card = listPending(missionId).find((p) => p.tool_use_id === toolUseId);
  assert.ok(card, `card for ${toolName} must open`);
  return { missionId, cardId: card.id, decision };
}

test('the resolve route shares PERSON_ONLY_TOOLS (wrong: a local list that omits integrate)', () => {
  const routes = readFileSync(fileURLToPath(new URL('./routes.ts', import.meta.url)), 'utf8');
  assert.match(routes, /PERSON_ONLY_TOOLS/);
  assert.doesNotMatch(routes, /PERSON_ONLY_CARDS/);
  assert.ok(PERSON_ONLY_TOOLS.has('mcp__timon__task_integrate'));
  assert.ok(PERSON_ONLY_TOOLS.has('mcp__timon__path_delete'));
  assert.ok(PERSON_ONLY_TOOLS.has('deploy_rebuild'));
  assert.ok(PERSON_ONLY_TOOLS.has('browser_start'));
});

test('daemon token cannot allow task_integrate; a signed-in person can; deny stays open', async () => {
  const { cardId, decision } = openCard('mcp__timon__task_integrate', { task_id: 't1' });
  const daemon = await resolve(cardId, { kind: 'daemon-token' }, { behavior: 'allow' });
  assert.equal(daemon.status, 403, JSON.stringify(daemon.json));
  assert.match(String(daemon.json.reason ?? daemon.json.message ?? ''), /signed-in person|person can approve/i);

  const person = await resolve(cardId, { kind: 'session', userId: owner.id }, { behavior: 'allow', origin: 'ui_card_allow' });
  assert.equal(person.status, 200, JSON.stringify(person.json));
  assert.equal((await decision as { behavior: string }).behavior, 'allow');

  const { cardId: denyId, decision: denyDecision } = openCard('mcp__timon__task_integrate', { task_id: 't2' });
  const denied = await resolve(denyId, { kind: 'daemon-token' }, { behavior: 'deny', message: 'no' });
  assert.equal(denied.status, 200, JSON.stringify(denied.json));
  assert.equal((await denyDecision as { behavior: string }).behavior, 'deny');
});

test('daemon token cannot allow path_delete either (personOnlyReason already classifies it; keep the HTTP proof)', async () => {
  assert.notEqual(personOnlyReason('mcp__timon__path_delete', { items: [] }), null,
    'personOnlyReason already refuses path_delete; the route check is belt-and-braces with PERSON_ONLY_TOOLS');
  const { cardId, decision } = openCard('mcp__timon__path_delete', { items: [{ path: 'D:\\tmp\\x', files: 1 }], trash: true });
  const daemon = await resolve(cardId, { kind: 'daemon-token' }, { behavior: 'allow' });
  assert.equal(daemon.status, 403, JSON.stringify(daemon.json));
  resolvePermission(cardId, { behavior: 'deny', message: 'cleanup' }, 'user');
  await decision;
});

test('project removal cards require a signed-in person to allow', async () => {
  const { cardId, decision } = openCard('mcp__timon__project_delete', { items: [] });
  const daemon = await resolve(cardId, { kind: 'daemon-token' }, { behavior: 'allow' });
  assert.equal(daemon.status, 403, JSON.stringify(daemon.json));
  const person = await resolve(cardId, { kind: 'session', userId: owner.id }, { behavior: 'allow', origin: 'ui_card_allow' });
  assert.equal(person.status, 200, JSON.stringify(person.json));
  assert.equal((await decision as { behavior: string }).behavior, 'allow');
});
