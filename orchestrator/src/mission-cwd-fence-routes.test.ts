/**
 * Ticket 65: both spawn routes (`POST /api/missions`, `POST /api/missions/delegate`)
 * refuse an agent whose working directory the Windows worker fence closes,
 * with 409 `mission_cwd_fenced`, before any mission row exists. An agent whose
 * cwd is allowed spawns as before.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-cwd-fence-routes-'));
await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/claude-provider.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { createDelegationHandler } = await import('./mission-delegation.js');
const { setCwdFenceDepsForTest } = await import('./mission-cwd-fence.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const owner = createTestAccount(dbApi, { email: 'cwdf-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
for (const [name, cwd] of [['cwdf-fenced', 'D:\\wt\\timon-locks'], ['cwdf-open', 'C:\\work\\proj'], ['cwdf-parent', 'C:\\work\\parent']] as const) {
  upsertAgent({ name, system_prompt: 'Test agent.', config: { cwd, backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
}
const parent = randomUUID();
dbApi.createMission(parent, 'cwdf-parent', 'orchestrate', undefined, owner.id);

let launches = 0;
const stub = async (agent: string, brief: string, source: unknown, opts?: { missionId?: string; ownerUserId?: string | null }): Promise<string> => {
  launches++;
  const id = opts?.missionId ?? randomUUID();
  dbApi.createMission(id, agent, brief, source as never, opts?.ownerUserId ?? null);
  return id;
};
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.auth = { kind: 'api-token', user: owner, isSuperadmin: true, missionId: parent, permissions: ['missions:spawn'] } as never;
  next();
});
app.post('/api/missions', createSpawnHandler(stub as never));
app.post('/api/missions/delegate', createDelegationHandler(stub as never));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); setCwdFenceDepsForTest(null); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const routes: Array<[string, (agent: string) => unknown]> = [
  ['/api/missions', (agent) => ({ agent, input: 'build it' })],
  ['/api/missions/delegate', (agent) => ({ agent_name: agent, mission: 'build it' })],
];

test('with the fence active, a fenced cwd is refused 409 on both routes and nothing launches', async () => {
  setCwdFenceDepsForTest({ platform: 'win32', fenceActive: () => true, systemDrive: 'C:', workerRoots: () => ['W:\\'] });
  for (const [path, body] of routes) {
    const before = launches;
    const r = await post(path, body('cwdf-fenced'));
    assert.equal(r.status, 409, path);
    const json = (await r.json()) as { code: string; error: string };
    assert.equal(json.code, 'mission_cwd_fenced', path);
    assert.match(json.error, /D:\\wt\\timon-locks/, path);
    assert.match(json.error, /plan packages/i, path);
    assert.equal(launches, before, path);
  }
});

test('an allowed cwd, an inactive fence and another platform spawn as before', async () => {
  setCwdFenceDepsForTest({ platform: 'win32', fenceActive: () => true, systemDrive: 'C:', workerRoots: () => ['W:\\'] });
  for (const [path, body] of routes) assert.equal((await post(path, body('cwdf-open'))).status, 201, path);
  for (const deps of [{ fenceActive: () => false }, { platform: 'linux' as const }]) {
    setCwdFenceDepsForTest({ platform: 'win32', fenceActive: () => true, systemDrive: 'C:', workerRoots: () => ['W:\\'], ...deps });
    for (const [path, body] of routes) assert.equal((await post(path, body('cwdf-fenced'))).status, 201, path);
  }
});
