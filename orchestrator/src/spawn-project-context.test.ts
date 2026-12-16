/**
 * A blank General chat opened for a project the person just created tells the agent which one,
 * in the first turn only: the spawn's `project` is checked against the projects that exist,
 * an unknown one is ignored (never created), the presentation keeps the person's words and
 * folds the block, and the mission's own memory project is left alone.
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

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-spawn-project-'));
await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/claude-provider.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { upsertAgent } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { knownSpawnProject, withProjectContext } = await import('./spawn-project-context.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');

const owner = createTestAccount(dbApi, { email: 'spc-owner@example.test', name: 'Owner', passwordHash: 'x', isSuperadmin: true });
upsertAgent({ name: 'spc-general', system_prompt: 'Test agent.', config: { backend: 'claude', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
dbApi.upsertProject('spc-calc', { kind: 'product', status: 'active' });

type Launch = { agent: string; brief: string; presentation?: { parts: { kind: string; text: string; label?: string }[] } };
const launches: Launch[] = [];
const stub = async (agent: string, brief: string, _source: unknown, opts?: { missionId?: string; ownerUserId?: string | null; presentation?: Launch['presentation'] }): Promise<string> => {
  launches.push({ agent, brief, presentation: opts?.presentation });
  const id = opts?.missionId ?? randomUUID();
  dbApi.createMission(id, agent, brief, undefined, opts?.ownerUserId ?? null);
  return id;
};
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.auth = { kind: 'session', user: owner, isSuperadmin: true, permissions: ['missions:spawn'] } as never;
  next();
});
app.post('/api/missions', createSpawnHandler(stub as never));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const post = (body: unknown) => fetch(`${base}/api/missions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('knownSpawnProject accepts an existing slug only', () => {
  const exists = (s: string) => s === 'calc';
  assert.equal(knownSpawnProject('calc', exists), 'calc');
  assert.equal(knownSpawnProject('nope', exists), null, 'unknown: ignored');
  for (const bad of [undefined, null, 42, '', '../x', 'a b', 'a'.repeat(65)]) assert.equal(knownSpawnProject(bad, exists), null);
});

test('the project block follows the person\'s words and is folded under its label', () => {
  const out = withProjectContext({ text: 'build me a calculator' }, 'calc');
  assert.ok(out.text.startsWith('build me a calculator'));
  assert.match(out.text, /<project_context project="calc">/);
  // An older project is as likely as a new one: the text must not claim it was just created.
  assert.doesNotMatch(out.text, /just created/);
  assert.match(out.text, /already exists/);
  assert.equal(out.presentation.parts[0]?.kind, 'text');
  assert.equal(out.presentation.parts[0]?.text, 'build me a calculator');
  const block = out.presentation.parts.at(-1);
  assert.equal(block?.kind, 'instruction');
  assert.equal(block?.label, 'projectContext');
});

test('a spawn naming an existing project tells the agent, and nothing else about the mission changes', async () => {
  launches.length = 0;
  const r = await post({ agent: 'spc-general', input: 'build me a calculator', project: 'spc-calc' });
  assert.equal(r.status, 201);
  assert.equal(launches.length, 1);
  assert.ok(launches[0]!.brief.startsWith('build me a calculator'));
  assert.match(launches[0]!.brief, /<project_context project="spc-calc">/);
  assert.equal(launches[0]!.presentation?.parts.at(-1)?.label, 'projectContext');
});

test('a spawn naming an unknown project is sent as typed and creates no project', async () => {
  launches.length = 0;
  const before = dbApi.listProjectRows().map((p) => p.slug);
  const r = await post({ agent: 'spc-general', input: 'build me a calculator', project: 'does-not-exist' });
  assert.equal(r.status, 201);
  assert.equal(launches[0]!.brief, 'build me a calculator');
  assert.equal(launches[0]!.presentation, undefined);
  assert.deepEqual(dbApi.listProjectRows().map((p) => p.slug), before);
});

test('a spawn without a project is unchanged', async () => {
  launches.length = 0;
  const r = await post({ agent: 'spc-general', input: 'hello' });
  assert.equal(r.status, 201);
  assert.equal(launches[0]!.brief, 'hello');
});
