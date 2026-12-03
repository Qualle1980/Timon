/**
 * `POST /api/missions/:id/fork`: an anonymous caller is refused even where the
 * API is open, someone else's mission answers 404, and a mission the caller
 * can see forks onto the agent they name. The new row carries `forked_from`,
 * and the list returns that link plus the source name when the viewer can see
 * the source. Agents and the CLI keep using this route with their token.
 */
import '../../test-home.js';
import '../../../tests/helpers/paid-license.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_DENIED_BACKENDS = '';

const missionRoutes = await import('./routes.js');
const { dbApi } = await import('../../db.js');
const { getHost } = await import('../../host/index.js');
const { upsertAgent } = await import('../../agent.js');
{
  const { mountOfficialProviders } = await import('../../../tests/helpers/official-providers.js');
  await mountOfficialProviders();
}

const OWNER = 'user-owner';
const OTHER = 'user-other';
const mine = 'mission-fork-mine';
const theirs = 'mission-fork-theirs';
dbApi.createMission(mine, 'acme.main', 'Plan the release\nwith details', undefined, OWNER);
dbApi.createMission(theirs, 'acme.main', 'chat', undefined, OTHER);
dbApi.setMissionTitle(mine, 'Release plan');
dbApi.setMissionSummary(mine, 'The release is planned.', 0);
upsertAgent({
  name: 'acme.main',
  system_prompt: 'Test agent.',
  config: { cwd: process.env.TIMON_HOME, skills: [], mcp_servers: [], memory_scope: 'NONE', permission_mode: 'acceptEdits' },
});

const host = getHost();
const originalSpawn = host.spawn;
host.spawn = (() => {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 4242;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.exitCode = 0;
    child.emit('exit', 0);
    child.emit('close', 0);
    return true;
  };
  return child;
}) as typeof host.spawn;
test.after(() => { host.spawn = originalSpawn; });

async function call(
  method: 'GET' | 'POST',
  path: string,
  opts: { anonymous?: boolean; body?: unknown; actor?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const app = express();
  app.use(express.json());
  if (!opts.anonymous) {
    app.use((req, _res, next) => {
      req.auth = {
        kind: 'api-token',
        user: null,
        isSuperadmin: false,
        actorId: opts.actor ?? OWNER,
        permissions: ['missions:read'],
        missionId: null,
      } as never;
      next();
    });
  }
  missionRoutes.registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(opts.body ?? {}) } : {}),
    });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  } finally { server.close(); }
}

test('an anonymous caller is refused and nothing is forked', async () => {
  const before = dbApi.listMissions(50).length;
  const r = await call('POST', `/api/missions/${mine}/fork`, { anonymous: true, body: { agent: 'acme.main' } });
  assert.equal(r.status, 401);
  assert.equal(dbApi.listMissions(50).length, before);
});

test('someone else\'s conversation answers 404, as for the reads', async () => {
  const before = dbApi.listMissions(50).length;
  const r = await call('POST', `/api/missions/${theirs}/fork`, { body: { agent: 'acme.main' } });
  assert.equal(r.status, 404);
  assert.equal(dbApi.listMissions(50).length, before);
});

test('a mission the caller can see forks, and the list names its source', async () => {
  const r = await call('POST', `/api/missions/${mine}/fork`, { body: { agent: 'acme.main' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const missionId = r.json.missionId;
  assert.equal(typeof missionId, 'string');
  assert.equal(dbApi.getMission(String(missionId))?.forked_from, mine);

  const hidden = 'mission-fork-of-theirs';
  dbApi.createMission(hidden, 'acme.main', 'kickoff', undefined, OWNER);
  dbApi.setForkedFrom(hidden, theirs);
  const list = await call('GET', '/api/missions?limit=50');
  assert.equal(list.status, 200);
  const rows = list.json.missions as { id: string; forked_from: string | null; forked_from_title: string | null }[];
  const row = (id: string) => rows.find((m) => m.id === id);
  assert.deepEqual(
    [row(String(missionId))?.forked_from, row(String(missionId))?.forked_from_title],
    [mine, 'Release plan'],
  );
  // A source the viewer cannot see lends no name.
  assert.deepEqual([row(hidden)?.forked_from, row(hidden)?.forked_from_title], [theirs, null]);
  assert.equal(row(mine)?.forked_from, null);
});
