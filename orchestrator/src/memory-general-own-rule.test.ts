/**
 * The General's rules for itself are active at once (live test 09/12/2026): a proposal the
 * main-seat agent makes for its OWN agent scope is accepted through the same path as a person's
 * yes (trust `proposal_accepted`); the person can still delete it. A worker's proposal, or the
 * General's proposal for a project, still waits for a person.
 *
 * `npm test -- src/memory-general-own-rule.test.ts`
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';

import '../tests/helpers/all-backends.js';
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-general-own-rule-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi } = await import('./db.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { createBodyParser } = await import('./kernel/body-parser.js');
const { registerRoutes: memory } = await import('./plugins-bundled/memory/routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');

const OPERATOR = ensureDaemonToken();
const GENERAL = 'own-rule-general';
upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'claude', model: 'opus', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'own-rule.coder', system_prompt: 'a worker', config: { backend: 'claude', model: 'opus', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);

function missionToken(agent: string): string {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'work');
  return issueMissionApiToken(id);
}

const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(createBodyParser());
memory(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

async function propose(token: string | null, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}/api/memory/rules`, { method: 'POST', headers, body: JSON.stringify(body) });
  let json: Record<string, unknown> = {};
  try { json = await res.json() as Record<string, unknown>; } catch { /* empty */ }
  return { status: res.status, json };
}

test('the General\'s rule for itself is active at once, trusted like an accepted proposal (Wrong: it waits on the person)', async () => {
  const text = `Accept a review whose findings no real user can reach ${randomUUID()}`;
  const r = await propose(missionToken(GENERAL), { scope: 'agent', kind: 'decision', text });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.status, 'active');
  const rule = dbApi.listRules().find((x) => x.text === text);
  assert.ok(rule, 'an active rule');
  assert.equal(rule.status, 'active');
  assert.equal(rule.scope, 'agent');
  assert.equal(rule.agent, GENERAL);
  assert.equal(rule.trust, 'proposal_accepted');
  assert.equal(dbApi.listPendingProposals().some((p) => p.text === text), false, 'no card waits for the person');
  // The person can still delete it.
  dbApi.deleteRule(rule.id);
  assert.equal(dbApi.listRules().some((x) => x.text === text), false);
});

test('a worker\'s rule still waits for a person (Wrong: any mission writes active memory)', async () => {
  const text = `worker wish ${randomUUID()}`;
  const byWorker = await propose(missionToken('own-rule.coder'), { scope: 'agent', kind: 'pitfall', text });
  assert.equal(byWorker.status, 201);
  assert.equal(byWorker.json.status, 'proposed');
  assert.equal(dbApi.listRules().some((x) => x.text === text), false);
  assert.ok(dbApi.listPendingProposals().some((p) => p.text === text));
});

test('an anonymous request is refused (Wrong: an open write)', async () => {
  const r = await propose(null, { scope: 'agent', kind: 'pitfall', text: `anon ${randomUUID()}` });
  assert.equal(r.status, 401);
});
