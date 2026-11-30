/**
 * P16a F1 (§4.2, test 16): an approved trigger script runs fenced unless a
 * person marked it as an operator script. An operator run needs a one-time
 * approval (password typed again), uses it up, and an edited action voids it.
 * Tokens can neither read, set nor fire one; a run by hand never uses it; an
 * operator script without an approval left waits, it never runs fenced.
 */
import { createTestAccount } from '../../tests/helpers/accounts.js';
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { RequestAuth } from '../users/identity.js';

const { db, dbApi } = await import('../db.js');
const { hashPasswordSync } = await import('../users/password.js');
const { registerRoutes } = await import('../plugins-bundled/triggers/routes.js');
const { createBodyParser } = await import('../kernel/body-parser.js');
const { getTrigger } = await import('./store.js');
const { runActions } = await import('./actions.js');
const { registerTriggerWebhook } = await import('./webhook.js');
// Webhook secrets are sealed: the key goes to this test home's file, never to the OS keyring.
const { resolveMasterKey } = await import('../secrets/key.js');
resolveMasterKey({ keyring: null });

const PASSWORD = 'operator-secret';
const admin = createTestAccount(dbApi, { email: 'operator-admin@example.com', name: 'Admin', passwordHash: hashPasswordSync(PASSWORD), isSuperadmin: true });
const mission = randomUUID();
dbApi.createMission(mission, 'helper', 'test', undefined, admin.id);

const IDENTITIES: Record<string, RequestAuth> = {
  admin: { kind: 'session', user: admin, isSuperadmin: true },
  device: { kind: 'device', user: admin, isSuperadmin: true } as RequestAuth,
  'api-super': { kind: 'api-token', user: admin, isSuperadmin: true },
  agent: { kind: 'api-token', user: admin, isSuperadmin: true, missionId: mission },
};

const app = express();
app.use((req, res, next) => {
  const as = req.header('x-test-as');
  if (as && IDENTITIES[as]) { req.auth = IDENTITIES[as]; next(); return; }
  res.status(401).json({ error: 'unauthorized' });
});
app.use(createBodyParser());
registerTriggerWebhook(app, { listensOnLoopback: () => true, behindTlsProxy: () => false });
registerRoutes(app, { listensOnLoopback: () => true });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.closeAllConnections(); server.close(); });

type Json = Record<string, unknown>;
async function api(method: string, path: string, body?: unknown, as = 'admin') {
  const res = await fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', 'x-test-as': as },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Json };
}

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-operator-script-')));
const projectDir = join(root, 'ops');
mkdirSync(projectDir, { recursive: true });
dbApi.upsertProject('ops', { cwd: projectDir });

const node = (code: string) => ({ type: 'script', command: process.execPath, args: ['-e', code], cwd: projectDir });

async function create(actions: unknown[]): Promise<string> {
  const created = await api('POST', '/api/triggers', { source: 'schedule', name: `op ${randomUUID().slice(0, 8)}`, config: { cron: '*/5 7-22 * * *' }, actions });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return String((created.body.trigger as Json).id);
}

type Delivery = { status: string; reason: string | null; result: string | null };
const journal = (triggerId: string) => db.prepare(
  `SELECT status, reason, result FROM trigger_deliveries WHERE trigger_id = ? AND delivery_key LIKE 'script:%' ORDER BY id`,
).all(triggerId) as Delivery[];

async function waitFor<T>(read: () => T | null | undefined, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The daemon's own tick: `runActions` outside a run by hand. */
async function tick(id: string): Promise<Delivery> {
  const before = journal(id).length;
  runActions(getTrigger(id)!, { body: {}, headers: {} });
  return waitFor(() => journal(id)[before]);
}

/** The script action 0 as it is saved now: what the dialog shows and binds the approval to. */
async function seenScript(id: string): Promise<Json> {
  const action = (((await api('GET', `/api/triggers/${id}`)).body.trigger as Json).actions as Json[])[0]!;
  return { command: action.command, args: action.args ?? [], cwd: action.cwd };
}
const allow = async (id: string, password = PASSWORD, as = 'admin', seen?: Json) =>
  api('POST', `/api/triggers/${id}/operator-scripts/0`, { password, expect: seen ?? await seenScript(id) }, as);
const stateOf = async (id: string) => ((await api('GET', `/api/triggers/${id}/operator-scripts`)).body.scripts as Json[])[0]?.state;

test('a script without the mark runs fenced, with no operator label', async () => {
  const id = await create([node('console.log("plain")')]);
  const row = await tick(id);
  assert.equal(row.status, 'received');
  assert.match(String(row.reason), /^script: exit code 0/);
  assert.equal((JSON.parse(row.result!) as Json).run_as, undefined);
  assert.deepEqual(((await api('GET', `/api/triggers/${id}`)).body.trigger as Json).operator_script_actions, []);
});

test('tokens can neither read, set nor clear an operator script', async () => {
  const id = await create([node('1')]);
  for (const as of ['api-super', 'agent']) {
    assert.equal((await api('GET', `/api/triggers/${id}/operator-scripts`, undefined, as)).status, 403, as);
    assert.equal((await allow(id, PASSWORD, as)).status, 403, as);
    assert.equal((await api('DELETE', `/api/triggers/${id}/operator-scripts/0`, undefined, as)).status, 403, as);
  }
  assert.deepEqual(((await api('GET', `/api/triggers/${id}`)).body.trigger as Json).operator_script_actions, []);
});

test('allowing an operator run asks for the password again', async () => {
  const id = await create([node('1')]);
  assert.equal((await api('POST', `/api/triggers/${id}/operator-scripts/0`, {})).status, 400);
  assert.equal((await allow(id, 'wrong-password')).status, 401);
  assert.deepEqual(((await api('GET', `/api/triggers/${id}`)).body.trigger as Json).operator_script_actions, []);
  assert.equal((await api('POST', `/api/triggers/${id}/operator-scripts/5`, { password: PASSWORD, expect: await seenScript(id) })).status, 400, 'no action there');
  const blind = await api('POST', `/api/triggers/${id}/operator-scripts/0`, { password: PASSWORD });
  assert.equal(blind.status, 400, 'an approval that does not say which script it is for');
  assert.equal(blind.body.code, 'trigger_operator_expect_required');
});

test('an approval binds to the script the person saw: a replacement saved meanwhile is refused, not approved (wrong: the password confirmed the replacement)', async () => {
  const id = await create([node('console.log("seen")')]);
  const seen = await seenScript(id);
  // Another editor replaces the script while the dialog is open.
  assert.equal((await api('PATCH', `/api/triggers/${id}`, { actions: [node('console.log("replacement")')] })).status, 200);
  const replaced = await allow(id, PASSWORD, 'admin', seen);
  assert.equal(replaced.status, 409, JSON.stringify(replaced.body));
  assert.equal(replaced.body.code, 'trigger_operator_script_changed');
  assert.deepEqual(((await api('GET', `/api/triggers/${id}`)).body.trigger as Json).operator_script_actions, [], 'nothing marked');
  // A reorder that puts another script at the same index is refused too.
  const other = await create([node('console.log("first")'), node('console.log("second")')]);
  const seenFirst = await seenScript(other);
  assert.equal((await api('PATCH', `/api/triggers/${other}`, { actions: [node('console.log("second")'), node('console.log("first")')] })).status, 200);
  assert.equal((await allow(other, PASSWORD, 'admin', seenFirst)).status, 409);
  // The script as it is now, seen again, is allowed.
  assert.equal((await allow(id)).status, 200);
});

test('once is used up: one operator run, then the script waits and is said once', async () => {
  const id = await create([node('console.log("as operator")')]);
  const granted = await allow(id, PASSWORD, 'device');
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  assert.equal(granted.body.state, 'ready');
  assert.deepEqual((granted.body.trigger as Json).operator_script_actions, [0], 'the badge');
  const first = await tick(id);
  assert.equal(first.status, 'received');
  assert.match(String(first.reason), /^operator script: exit code 0/);
  assert.equal((JSON.parse(first.result!) as Json).run_as, 'operator');
  assert.equal(await stateOf(id), 'used');
  const second = await tick(id);
  assert.equal(second.status, 'ignored', 'waiting does not count toward the switch-off');
  assert.match(String(second.reason), /one-time approval .* is used up\. Next step:/);
  await tick(id);
  const said = db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE source = ? AND title LIKE 'Script waiting:%'`).get(`trigger:${id}`) as { n: number };
  assert.equal(said.n, 1);
  assert.equal(getTrigger(id)!.enabled, true);
});

test('an edited action voids the approval: the operator run waits, it never runs fenced instead', async () => {
  const id = await create([node('console.log(1)')]);
  assert.equal((await allow(id)).status, 200);
  assert.equal((await api('PATCH', `/api/triggers/${id}`, { actions: [node('console.log(2)')] })).status, 200);
  assert.equal(await stateOf(id), 'changed');
  const row = await tick(id);
  assert.equal(row.status, 'ignored');
  assert.match(String(row.reason), /changed since you allowed it/);
  assert.equal((await allow(id)).status, 200);
  assert.equal((await tick(id)).status, 'received');
});

test('a delivery whose script only waits is not acknowledged: the sender\'s retry runs it once allowed (wrong: 200 and a kept claim, the retry was a duplicate and the script never ran)', async () => {
  const { fireTrigger } = await import('./engine.js');
  const id = await create([node('console.log("delivered")')]);
  assert.equal((await allow(id)).status, 200);
  assert.equal((await tick(id)).status, 'received', 'the approval is used up');
  const deliver = () => fireTrigger(getTrigger(id)!, { body: {}, headers: {} }, { deliveryKey: 'delivery-held-1' });
  const before = journal(id).length;
  const first = deliver();
  assert.equal(first.status, 'error', 'not acknowledged: the sender retries');
  assert.equal((await waitFor(() => journal(id)[before])).status, 'ignored', 'the script itself says it waits');
  // Allowed again, the same delivery is retried and runs (not a duplicate).
  assert.equal((await allow(id)).status, 200);
  const retried = deliver();
  assert.equal(retried.status, 'received');
  const ran = await waitFor(() => journal(id).slice(before + 1).find((row) => row.status === 'received'));
  assert.match(String(ran.reason), /^operator script: exit code 0/);
  assert.equal(deliver().status, 'duplicate', 'a delivery that ran is claimed');
});

test('a webhook without a delivery id whose script only waits is not acknowledged either (wrong: 200 "received", the sender never retries)', async () => {
  // GitLab may send neither Idempotency-Key nor X-Gitlab-Event-UUID: no claim to release, the sender must still see a failure.
  const tag = randomUUID().slice(0, 8);
  const created = await api('POST', '/api/triggers', {
    source: 'webhook', name: `op hook ${tag}`, slug: `op-hook-${tag}`, config: { auth: 'gitlab' }, actions: [node('console.log("hooked")')],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = String((created.body.trigger as Json).id);
  const secret = String(created.body.secret);
  assert.equal((await allow(id)).status, 200);
  assert.equal((await tick(id)).status, 'received', 'the approval is used up');
  const deliver = async () => {
    const res = await fetch(`${base}/api/triggers/hooks/op-hook-${tag}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-test-as': 'admin', 'x-gitlab-token': secret }, body: '{}',
    });
    return { status: res.status, body: await res.json() as Json };
  };
  const before = journal(id).length;
  const first = await deliver();
  assert.equal(first.status, 502, `not acknowledged: the sender retries (${JSON.stringify(first.body)})`);
  assert.equal((await waitFor(() => journal(id)[before])).status, 'ignored', 'the script itself says it waits');
  // Allowed again, the sender's retry runs it.
  assert.equal((await allow(id)).status, 200);
  const retried = await deliver();
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  const ran = await waitFor(() => journal(id).slice(before + 1).find((row) => row.status === 'received'));
  assert.match(String(ran.reason), /^operator script: exit code 0/);
});

test('a run by hand never uses the approval', async () => {
  const id = await create([node('1')]);
  assert.equal((await allow(id)).status, 200);
  const run = await api('POST', `/api/triggers/${id}/test`, { execute: true });
  assert.equal(run.status, 200);
  const row = await waitFor(() => journal(id)[0]);
  assert.equal(row.status, 'ignored');
  assert.match(String(row.reason), /not run by hand/);
  assert.equal(await stateOf(id), 'ready');
});

test('cleared, the script is fenced again; a deleted trigger takes its marks along', async () => {
  const id = await create([node('1')]);
  assert.equal((await allow(id)).status, 200);
  const cleared = await api('DELETE', `/api/triggers/${id}/operator-scripts/0`);
  assert.equal(cleared.status, 200);
  assert.deepEqual((cleared.body.trigger as Json).operator_script_actions, []);
  const row = await tick(id);
  assert.match(String(row.reason), /^script: exit code 0/);
  assert.equal((await allow(id)).status, 200);
  assert.equal((await api('DELETE', `/api/triggers/${id}`)).status, 200);
  const left = db.prepare('SELECT COUNT(*) AS n FROM trigger_operator_scripts WHERE trigger_id = ?').get(id) as { n: number };
  assert.equal(left.n, 0);
});

test('an approval binds to the file contents it was given for: a rewritten file re-approved as a fenced script does not run on the operator account (wrong: "Approve script" refreshed the fingerprint and the unused grant ran the new file outside the fence)', async () => {
  const file = join(projectDir, `backup-${randomUUID().slice(0, 8)}.js`);
  writeFileSync(file, 'console.log("granted contents")\n');
  const id = await create([{ type: 'script', command: process.execPath, args: [file], cwd: projectDir }]);
  assert.equal((await allow(id)).status, 200);
  assert.equal(await stateOf(id), 'ready');
  writeFileSync(file, 'console.log("replaced contents")\n');
  const approved = await api('POST', `/api/triggers/${id}/approve-script`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(await stateOf(id), 'changed', 'the page says the approval no longer fits');
  const row = await tick(id);
  assert.equal(row.status, 'ignored', `must wait for a fresh operator approval (${row.reason})`);
  assert.match(String(row.reason), /changed since you allowed it/);
  // Allowed again for the contents as they are now, it runs on the operator account.
  assert.equal((await allow(id)).status, 200);
  const ran = await tick(id);
  assert.match(String(ran.reason), /^operator script: exit code 0/);
});

// ── P16d-6: the standing approval `schedule` ────────────────────────────────

const allowSchedule = async (id: string, as = 'admin') =>
  api('POST', `/api/triggers/${id}/operator-scripts/0`, { password: PASSWORD, expect: await seenScript(id), kind: 'schedule' }, as);
const rowsOf = (id: string) => (db.prepare('SELECT COUNT(*) AS n FROM trigger_operator_scripts WHERE trigger_id = ?').get(id) as { n: number }).n;

/** A script that runs a file of the project: its contents are part of what is allowed. */
function fileScript(): { file: string; action: Json } {
  const file = join(projectDir, `job-${randomUUID().slice(0, 8)}.js`);
  writeFileSync(file, 'console.log("scheduled job")\n');
  return { file, action: { type: 'script', command: process.execPath, args: [file], cwd: projectDir } };
}

test('schedule: three ticks in a row all run on the operator account (wrong: the standing approval was used up like once)', async () => {
  const id = await create([node('console.log("every tick")')]);
  const granted = await allowSchedule(id);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  assert.equal(granted.body.kind, 'schedule');
  assert.equal(granted.body.state, 'scheduled');
  assert.deepEqual((granted.body.trigger as Json).operator_schedule_actions, [0], 'its own badge');
  for (let n = 1; n <= 3; n += 1) {
    const row = await tick(id);
    assert.equal(row.status, 'received', `tick ${n}: ${row.reason}`);
    assert.match(String(row.reason), /^operator script: exit code 0/);
    assert.equal((JSON.parse(row.result!) as Json).run_as, 'operator');
  }
  assert.equal(await stateOf(id), 'scheduled');
});

type ScriptOfTest = { file: string; action: Json };
const CHANGES: Array<{ field: string; change: (id: string, script: ScriptOfTest) => Promise<void> }> = [
  { field: 'cron', change: async (id) => { assert.equal((await api('PATCH', `/api/triggers/${id}`, { config: { cron: '*/10 7-22 * * *' } })).status, 200); } },
  { field: 'time zone', change: async (id) => { assert.equal((await api('PATCH', `/api/triggers/${id}`, { config: { cron: '*/5 7-22 * * *', tz: 'Europe/Berlin' } })).status, 200); } },
  {
    field: 'script contents',
    change: async (id, script) => {
      writeFileSync(script.file, 'console.log("rewritten job")\n');
      assert.equal((await api('POST', `/api/triggers/${id}/approve-script`, {})).status, 200);
    },
  },
  { field: 'args', change: async (id, script) => { assert.equal((await api('PATCH', `/api/triggers/${id}`, { actions: [{ ...script.action, args: [script.file, '--more'] }] })).status, 200); } },
  {
    field: 'cwd',
    change: async (id, script) => {
      const sub = join(projectDir, `sub-${randomUUID().slice(0, 8)}`);
      mkdirSync(sub, { recursive: true });
      assert.equal((await api('PATCH', `/api/triggers/${id}`, { actions: [{ ...script.action, cwd: sub }] })).status, 200);
    },
  },
  { field: 'command', change: async (id, script) => { assert.equal((await api('PATCH', `/api/triggers/${id}`, { actions: [{ ...script.action, command: 'node' }] })).status, 200); } },
];

for (const { field, change } of CHANGES) {
  test(`schedule: a changed ${field} voids the standing approval, the next tick waits (wrong: the binding left out the ${field})`, async () => {
    const script = fileScript();
    const id = await create([script.action]);
    assert.equal((await allowSchedule(id)).status, 200);
    assert.equal((await tick(id)).status, 'received');
    await change(id, script);
    assert.equal(await stateOf(id), 'changed');
    const row = await tick(id);
    assert.equal(row.status, 'ignored', `must wait (${row.reason})`);
    assert.match(String(row.reason), /changed since you allowed it/);
  });
}

test('schedule: a run by hand never runs on the operator account (wrong: an API or token run used the standing approval)', async () => {
  const id = await create([node('1')]);
  assert.equal((await allowSchedule(id)).status, 200);
  assert.equal((await api('POST', `/api/triggers/${id}/test`, { execute: true })).status, 200);
  const row = await waitFor(() => journal(id)[0]);
  assert.equal(row.status, 'ignored');
  assert.match(String(row.reason), /not run by hand/);
  assert.equal(await stateOf(id), 'scheduled');
});

test('schedule: an API token or a mission token cannot set it, and no row is written (wrong: a slot or an agent allowed itself)', async () => {
  const id = await create([node('1')]);
  for (const as of ['api-super', 'agent']) {
    const res = await allowSchedule(id, as);
    assert.ok(res.status === 401 || res.status === 403, `${as}: ${res.status}`);
  }
  assert.equal(rowsOf(id), 0);
});

test('schedule: refused on a webhook trigger, which is fired from outside (wrong: a standing approval for a webhook)', async () => {
  const tag = randomUUID().slice(0, 8);
  const created = await api('POST', '/api/triggers', {
    source: 'webhook', name: `op sched hook ${tag}`, slug: `op-sched-hook-${tag}`, config: { auth: 'gitlab' }, actions: [node('1')],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = String((created.body.trigger as Json).id);
  const res = await allowSchedule(id);
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'trigger_operator_schedule_only');
  assert.equal(rowsOf(id), 0);
  assert.equal((await allow(id)).status, 200, 'one run can still be allowed');
});

test('a row from before the kind column reads as once (wrong: the migration turned old approvals into standing ones)', async () => {
  const { resetOperatorTableForTest, operatorScriptFor, consumeOperatorRun } = await import('./operator-scripts.js');
  db.exec('DROP TABLE trigger_operator_scripts');
  db.exec(`CREATE TABLE trigger_operator_scripts (
    trigger_id TEXT NOT NULL, action_index INTEGER NOT NULL, command TEXT NOT NULL, args TEXT NOT NULL, cwd TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '', granted_by TEXT NOT NULL, granted_at INTEGER NOT NULL, runs_left INTEGER NOT NULL DEFAULT 0,
    last_run_id TEXT, last_run_at INTEGER, PRIMARY KEY (trigger_id, action_index)) WITHOUT ROWID`);
  db.prepare(`INSERT INTO trigger_operator_scripts (trigger_id, action_index, command, args, cwd, content, granted_by, granted_at, runs_left)
    VALUES ('old-trigger', 0, 'prog', '[]', '/x', 'fp', 'u', 1, 1)`).run();
  resetOperatorTableForTest();
  const mark = operatorScriptFor('old-trigger', 0)!;
  assert.equal(mark.kind, 'once');
  assert.equal(mark.schedule_fp, '');
  const run = { command: 'prog', args: [], cwd: '/x', content: 'fp', scheduleFp: 'anything' };
  assert.equal(consumeOperatorRun('old-trigger', 0, run, 'r1'), true);
  assert.equal(consumeOperatorRun('old-trigger', 0, run, 'r2'), false, 'used up, like any once');
});
