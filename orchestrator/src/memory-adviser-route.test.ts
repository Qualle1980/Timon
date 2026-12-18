/**
 * What the screens read of the evening adviser: who may ask, which proposals and leftovers stay a card,
 * and the one click that takes a rule back. Witness server on 127.0.0.1:0, temporary home.
 *
 * `npm test -- src/memory-adviser-route.test.ts`
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';

import '../tests/helpers/all-backends.js';
const ROOT = mkdtempSync(join(tmpdir(), 'timon-adviser-route-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WORKDAY_END_TASK = 'TestGuard';

const { createTestAccount, grantTestPermissions } = await import('../tests/helpers/accounts.js');
const { dbApi, db } = await import('./db.js');
const { createDaemonAuthMiddleware, ensureDaemonToken } = await import('./plugins-bundled/http/auth.js');
const { createBodyParser } = await import('./kernel/body-parser.js');
const { registerRoutes: memory } = await import('./plugins-bundled/memory/routes.js');
const { registerOwnScratchRoutes } = await import('./plugins-bundled/general/own-scratch-routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('./users/session.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const A = await import('./evening-adviser.js');
const { saveLeftoversNotice } = await import('./own-scratch-leftovers-store.js');
const { agentDir } = await import('./paths.js');

const OPERATOR = ensureDaemonToken();
setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'evaluation_judge');
setSetting('TIMON_EVALUATION_DAILY_MODEL_CALLS', '100');
invalidateSettingsCache();

mkdirSync(agentDir('adv.coder'), { recursive: true });
writeFileSync(join(agentDir('adv.coder'), 'system-prompt.md'), 'test');
writeFileSync(join(agentDir('adv.coder'), 'config.json'), JSON.stringify({ cwd: ROOT, role: 'coder', backend: 'claude' }));

function sessionFor(userId: string): string {
  const token = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(token), userId, expiresAt: Date.now() + 3_600_000, userAgent: null, createdAt: Date.now() });
  return token;
}

const admin = createTestAccount(dbApi, { email: 'adv-admin@example.test', name: 'Admin', passwordHash: 'x', isSuperadmin: true });
grantTestPermissions(dbApi, admin.id, ['memory:write', 'agents:read', 'agents:manage']);
const adminSession = sessionFor(admin.id);
const missionId = 'adviser-route-mission';
dbApi.createMission(missionId, 'adv.coder', 'work', undefined, admin.id);
const missionToken = issueMissionApiToken(missionId);

const app = express();
app.use(createDaemonAuthMiddleware({ token: OPERATOR, required: true }));
app.use(createBodyParser());
memory(app);
registerOwnScratchRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

type Auth = { kind: 'bearer' | 'cookie'; token: string } | { kind: 'none' };
async function call(method: string, path: string, auth: Auth): Promise<{ status: number; json: Record<string, any> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (auth.kind === 'bearer') headers.authorization = `Bearer ${auth.token}`;
  if (auth.kind === 'cookie') headers.cookie = `${SESSION_COOKIE}=${auth.token}`;
  const res = await fetch(`${base}${path}`, { method, headers });
  let json: Record<string, any> = {};
  try { json = await res.json() as Record<string, any>; } catch { /* empty */ }
  return { status: res.status, json };
}
const person = { kind: 'cookie' as const, token: adminSession };

test('only a signed-in person reads what the adviser decided: anonymous, a mission and the daemon token are refused', async () => {
  assert.equal((await call('GET', '/api/memory/adviser', { kind: 'none' })).status, 401);
  assert.equal((await call('GET', '/api/memory/adviser', { kind: 'bearer', token: missionToken })).status, 403);
  assert.equal((await call('GET', '/api/memory/adviser', { kind: 'bearer', token: OPERATOR })).status, 403);
  assert.equal((await call('GET', '/api/memory/adviser', person)).status, 200);
});

test('the list says which proposals wait for the adviser or were handed to the person, and a rule it took over is taken back with the rule\'s own delete', async () => {
  db.exec(`DELETE FROM memory_proposals; DELETE FROM memory_rules; DELETE FROM adviser_decisions; DELETE FROM adviser_runs`);
  const waiting = dbApi.insertProposal({ scope: 'global', kind: 'pitfall', text: 'A rule the adviser has not seen yet.', source: 'synthesis' });
  const target = dbApi.insertRule({ scope: 'global', kind: 'pitfall', text: 'Old.', source: 'manual', trust: 'person' });
  const delicate = dbApi.insertProposal({ scope: 'global', kind: 'pitfall', text: 'A changed wording.', source: 'synthesis', action: 'merge', targetRuleId: target });
  const byAgent = dbApi.insertProposal({ scope: 'agent', agent: 'adv.coder', kind: 'pitfall', text: 'An agent proposed this.', source: 'mission' });
  await A.runEveningAdviser({ stopped: () => false }, {
    agent: () => 'coder', model: () => 'test-model',
    // The changed wording is judged delicate by the model: a change is decided like a new rule.
    askModel: async (ask) => JSON.stringify({ decisions: [...ask.message.matchAll(/^- \[([^\]]+)\](.*)$/gm)].map((m) => ({ id: m[1], decision: m[2]!.includes('changed wording') ? 'ask' : 'adopt', reason: 'right' })) }),
    listLeftovers: () => ({ workDir: null, listedAt: 0, entries: [], forgotten: [], forgottenCount: 0, forgottenBytes: 0, recentCount: 0, truncated: false, undecidedCount: 0 }),
  });
  const r = await call('GET', '/api/memory/adviser', person);
  assert.equal(r.json.configured, true);
  assert.equal(r.json.proposals[String(delicate)], 'ask');
  assert.equal(r.json.proposals[String(byAgent)], undefined, 'an agent\'s proposal stays a card');
  assert.equal(r.json.proposals[String(waiting)], undefined, 'it was adopted, so nothing waits');
  const adopted = r.json.adopted as { ruleId: number; active: boolean; reason: string }[];
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0]!.active, true);
  assert.equal(adopted[0]!.reason, 'right');
  const del = await call('DELETE', `/api/memory/rules/${adopted[0]!.ruleId}`, person);
  assert.equal(del.status, 200);
  assert.equal(dbApi.getRule(adopted[0]!.ruleId), undefined);
  assert.equal(((await call('GET', '/api/memory/adviser', person)).json.adopted as { active: boolean }[])[0]!.active, false);
});

test('leftovers: with the adviser set up only what it handed over is a card, what waits is a count; without it, as before', async () => {
  db.exec(`DELETE FROM adviser_decisions; DELETE FROM adviser_runs`);
  const dir = join(ROOT, 'scratch');
  mkdirSync(dir, { recursive: true });
  const mk = (name: string) => {
    const path = join(dir, name);
    writeFileSync(path, 'x');
    const t = (Date.now() - 3 * 86_400_000) / 1000;
    utimesSync(path, t, t);
    return { path, name, kind: 'file' as const, files: 1, dirs: 0, bytes: 1, sizeMeasured: true, empty: false, mtimeMs: Math.trunc(t * 1000), age: 'forgotten' as const, under: 'cache/tmp' };
  };
  const asked = mk('asked.csv');
  const left = mk('left.log');
  const unseen = mk('unseen.tmp');
  saveLeftoversNotice({
    workDir: dir, listedAt: Date.now(), entries: [asked, left, unseen], forgotten: [asked, left, unseen],
    forgottenCount: 3, forgottenBytes: 3, recentCount: 0, truncated: false, undecidedCount: 0,
  });
  const row = (e: typeof asked, decision: string) => db.prepare(
    `INSERT INTO adviser_decisions (at, day, kind, subject, decision, reason) VALUES (1, 'd', 'leftover', ?, ?, '')`,
  ).run(A.leftoverKey(e), decision);
  row(asked, 'ask');
  row(left, 'leave');
  const r = await call('GET', '/api/own-scratch-leftovers', person);
  assert.deepEqual((r.json.notice.entries as { name: string }[]).map((e) => e.name), ['asked.csv']);
  assert.equal(r.json.adviserWaiting, 1);
  // Not set up: every forgotten entry is a card again, as before.
  process.env.TIMON_WORKDAY_END_TASK = '';
  invalidateSettingsCache();
  const before = await call('GET', '/api/own-scratch-leftovers', person);
  assert.equal(before.json.notice.entries.length, 3);
  assert.equal(before.json.adviserWaiting, 0);
  assert.equal(existsSync(asked.path), true);
  assert.equal((await call('GET', '/api/own-scratch-leftovers', { kind: 'none' })).status, 401);
});
