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
for (const [name, cwd] of [
  ['cwdf-fenced', 'D:\\wt\\timon-locks'], ['cwdf-open', 'C:\\work\\proj'], ['cwdf-parent', 'C:\\work\\parent'],
  ['cwdf-grant', 'D:\\shared\\lib'], ['cwdf-volume', 'E:\\repos\\x'], ['cwdf-protected', 'C:\\Secrets\\a'],
  ['cwdf-home', 'C:\\timon-home\\x'],
] as const) {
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

const facts = () => ({ slotFolders: ['W:\\w1', 'W:\\runtime'], slotRoots: ['W:\\w1'], protectedPaths: ['C:\\Secrets'] });
const baseDeps = {
  platform: 'win32' as const, fence: () => 'active' as const, systemDrive: 'C:', timonHome: 'C:\\timon-home', userProfile: 'C:\\Users\\op',
  manifest: facts,
  drives: () => [
    { id: 'C:', type: 3, label: 'Windows', fs: 'NTFS' }, { id: 'D:', type: 3, label: 'Data', fs: 'NTFS' },
    { id: 'E:', type: 3, label: 'TimonWorkers', fs: 'NTFS' }, { id: 'W:', type: 3, label: 'Slots', fs: 'NTFS' },
  ],
  grants: (agent: string) => (agent === 'cwdf-grant' ? ['D:\\shared'] : []),
};
const pin = (extra: Record<string, unknown> = {}): void => setCwdFenceDepsForTest({ ...baseDeps, ...extra } as never);

test('denied: a fixed drive without grant (D:\\wt) is 409 on both routes and nothing launches', async () => {
  pin();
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

test('denied: a protected path on the system drive is 409 on both routes', async () => {
  pin();
  for (const [path, body] of routes) {
    const r = await post(path, body('cwdf-protected'));
    assert.equal(r.status, 409, path);
    assert.equal(((await r.json()) as { code: string }).code, 'mission_cwd_fenced', path);
  }
});

test('allowed: the system drive and the TimonWorkers volume spawn without warnings on both routes', async () => {
  pin();
  for (const [path, body] of routes) {
    for (const agent of ['cwdf-open', 'cwdf-volume']) {
      const r = await post(path, body(agent));
      assert.equal(r.status, 201, `${path} ${agent}`);
      assert.equal(((await r.json()) as { warnings?: string[] }).warnings, undefined, `${path} ${agent}`);
    }
  }
});

test('allowed with a warning: a granted folder spawns on both routes and names the grant', async () => {
  pin();
  for (const [path, body] of routes) {
    const r = await post(path, body('cwdf-grant'));
    assert.equal(r.status, 201, path);
    const json = (await r.json()) as { mission_id: string; warnings?: string[] };
    assert.equal(json.warnings?.length, 1, path);
    assert.match(json.warnings![0]!, /D:\\shared/, path);
  }
});

test('allowed with a warning: an unreadable manifest never refuses, on both routes', async () => {
  pin({ manifest: () => null });
  for (const [path, body] of routes) {
    const r = await post(path, body('cwdf-fenced'));
    assert.equal(r.status, 201, path);
    const json = (await r.json()) as { warnings?: string[] };
    assert.match(json.warnings?.[0] ?? '', /manifest/i, path);
  }
});

test('allowed with a warning: an unreadable manifest warns on the system drive too, on both routes', async () => {
  pin({ manifest: () => null });
  for (const [path, body] of routes) {
    for (const agent of ['cwdf-protected', 'cwdf-home']) {
      const r = await post(path, body(agent));
      assert.equal(r.status, 201, `${path} ${agent}`);
      const json = (await r.json()) as { warnings?: string[] };
      assert.match(json.warnings?.[0] ?? '', /manifest/i, `${path} ${agent}`);
    }
  }
});

test('allowed with a warning: an unknown volume label never refuses, on both routes', async () => {
  pin({ drives: () => [{ id: 'C:', type: 3, label: 'Windows', fs: 'NTFS' }, { id: 'D:', type: 3, label: undefined, fs: 'NTFS' }] });
  for (const [path, body] of routes) {
    const r = await post(path, body('cwdf-fenced'));
    assert.equal(r.status, 201, path);
    const json = (await r.json()) as { warnings?: string[] };
    assert.match(json.warnings?.[0] ?? '', /label/i, path);
  }
});

test('an inactive fence and another platform spawn as before, without warnings', async () => {
  for (const extra of [{ fence: () => 'off' as const }, { platform: 'linux' as const }]) {
    pin(extra);
    for (const [path, body] of routes) {
      const r = await post(path, body('cwdf-fenced'));
      assert.equal(r.status, 201, path);
      assert.equal(((await r.json()) as { warnings?: string[] }).warnings, undefined, path);
    }
  }
});
