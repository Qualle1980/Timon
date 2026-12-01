/**
 * P22 S5 — `timon mission export <id>` / `GET /api/missions/:id/export`.
 *
 * Each test names the wrong variant it catches:
 *  - an export that copies rows as stored: rows written before a secret was
 *    set (or by a path that never redacted) leak it, so the export redacts
 *    every row itself, never trusting the write-time redaction;
 *  - an export that only uses the vault (`redactDeep`): `secrets.env`, the
 *    secrets-zone files and secret env values would pass, and `redactDeep`
 *    returns early when the vault is empty;
 *  - an export that keeps a `private_read` tool output (P14 B1);
 *  - an export cut at the cap without saying so, or not capped at all;
 *  - a route that lets anyone who sees a mission export it.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { grantTestPermissions, postTestAccount } from '../tests/helpers/accounts.js';

const HOME = mkdtempSync(join(tmpdir(), 'timon-mission-export-'));
process.env.TIMON_HOME = HOME;
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

// Planted secrets, one per source the export must know about.
const VAULT_VALUE = 'vault-value-0123456789abcdef';
// A quote inside: in a stored JSON payload it is escaped, so only a redaction of
// the parsed value catches it (a text pass over the raw column misses it).
const QUOTED_VAULT_VALUE = 'quoted"vault-value-ZXCVBNMASDFG';
const ENV_FILE_VALUE = 'envfile-value-9876543210zyxw';
const KEY_FILE_VALUE = 'keyfile-value-ABCDEFGHIJKLMNOP';
const DAEMON_TOKEN_VALUE = 'daemon-token-value-QWERTYUIOPAS';
const PROCESS_ENV_VALUE = 'procenv-value-LKJHGFDSAPOIUY';
const GITHUB_TOKEN_SHAPE = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
const PRIVATE_OUTPUT = 'private-vault-note-content-never-exported';
writeFileSync(join(HOME, 'secrets.env'), `OPENAI_API_KEY="${ENV_FILE_VALUE}"\n`);
writeFileSync(join(HOME, 'secret-key'), `${KEY_FILE_VALUE}\n`);
writeFileSync(join(HOME, 'daemon-token'), `${DAEMON_TOKEN_VALUE}\n`);
process.env.TIMON_TEST_EXPORT_API_TOKEN = PROCESS_ENV_VALUE;
const SECRETS = [VAULT_VALUE, QUOTED_VAULT_VALUE, ENV_FILE_VALUE, KEY_FILE_VALUE, DAEMON_TOKEN_VALUE, PROCESS_ENV_VALUE, GITHUB_TOKEN_SHAPE];

const { db, dbApi } = await import('./db.js');
const { setRedactionSource } = await import('./secrets/redact.js');
const { createHostToolJournal } = await import('./host-tools/journal.js');
const { buildMissionExport, registerMissionExportRoutes } = await import('./mission-export.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('./plugins-bundled/users/routes.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { SESSION_COOKIE } = await import('./users/session.js');

setRedactionSource(() => [VAULT_VALUE, QUOTED_VAULT_VALUE]);
// Make sure the journal table exists the way the daemon creates it.
createHostToolJournal(db).get('none', 'none');

/** Rows inserted raw, as an old row written before the secret was set would be. */
function plantMission(id: string, owner: string | null = null): void {
  dbApi.createMission(id, 'export.agent', `do the thing with ${VAULT_VALUE}`, undefined, owner ?? undefined);
  const insertEvent = db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, ?, ?, ?)`);
  insertEvent.run(id, 'user', 1000, JSON.stringify({ text: `please use ${ENV_FILE_VALUE} and ${QUOTED_VAULT_VALUE}` }));
  insertEvent.run(id, 'assistant', 1001, JSON.stringify({ text: `ok, key ${KEY_FILE_VALUE} and ${GITHUB_TOKEN_SHAPE}` }));
  insertEvent.run(id, 'tool_use', 1002, JSON.stringify({ name: 'vault_read', call_id: `call-private-${id}` }));
  insertEvent.run(id, 'tool_result', 1003, JSON.stringify({ call_id: `call-private-${id}`, output: PRIVATE_OUTPUT }));
  insertEvent.run(id, 'result', 1004, JSON.stringify({ text: `done, env ${PROCESS_ENV_VALUE}`, [`${VAULT_VALUE}`]: true }));
  db.prepare(`INSERT INTO trace_spans (id, trace_id, mission_id, seq, kind, name, status, started_at, input, output)
    VALUES (?, ?, ?, ?, 'tool', 'shell', 'ok', 1002, ?, ?)`)
    .run(`span-${id}`, `trace-${id}`, id, 1, JSON.stringify({ cmd: `echo ${DAEMON_TOKEN_VALUE}` }), `printed ${VAULT_VALUE}`);
  const insertCall = db.prepare(`INSERT INTO host_tool_calls (mission_id, call_id, digest, tool, version, class, rule, state,
    created_at, updated_at, result_summary, result_output) VALUES (?, ?, 'd', ?, 1, ?, 'registered', 'succeeded', ?, ?, ?, ?)`);
  insertCall.run(id, `call-shell-${id}`, 'host_shell', 'SAFE', 1002, 1002, `ran with ${VAULT_VALUE}`, JSON.stringify({ out: ENV_FILE_VALUE }));
  insertCall.run(id, `call-private-${id}`, 'vault_read', 'private_read', 1003, 1003, PRIVATE_OUTPUT, JSON.stringify({ note: PRIVATE_OUTPUT }));
  dbApi.insertAuditLog({ userId: owner, action: 'mission.stop', target: id, ip: '203.0.113.7' });
}

function parse(lines: readonly string[]): Array<Record<string, any>> {
  return lines.map((line) => JSON.parse(line));
}

test('a planted secret in mission, events, spans, journal and audit never reaches the export', () => {
  const id = randomUUID();
  plantMission(id);
  const result = buildMissionExport(id);
  assert.ok(result, 'mission exists');
  const text = result.lines.join('\n');
  for (const secret of SECRETS) {
    assert.ok(!text.includes(secret), `leaked ${secret.slice(0, 12)}…`);
    const once = JSON.stringify(secret).slice(1, -1);
    assert.ok(!text.includes(once), `leaked escaped ${secret.slice(0, 12)}…`);
    assert.ok(!text.includes(JSON.stringify(once).slice(1, -1)), `leaked double-escaped ${secret.slice(0, 12)}…`);
  }
  assert.ok(text.includes('***'), 'values are masked, not dropped silently');
  // Keys are redacted too (a secret carried in a field name).
  const result_ = parse(result.lines).find((row) => row.kind === 'event' && row.event.type === 'result')!;
  assert.equal(typeof result_.event.payload, 'object', 'JSON columns are exported parsed');
  assert.ok(Object.keys(result_.event.payload).every((key) => !key.includes(VAULT_VALUE)));
  // The audit row of the mission is there, without the caller's IP.
  const audit = parse(result.lines).filter((row) => row.kind === 'audit');
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.entry.ip, undefined);
  assert.ok(!text.includes('203.0.113.7'));
});

test('a private_read call keeps no output: not in the journal row, not in an event or span quoting the call', () => {
  const id = randomUUID();
  plantMission(id);
  const rows = parse(buildMissionExport(id)!.lines);
  assert.ok(!JSON.stringify(rows).includes(PRIVATE_OUTPUT));
  const call = rows.find((row) => row.kind === 'tool_call' && row.call.class === 'private_read')!;
  assert.equal(call.call.result_output, null);
  assert.equal(call.call.result_summary, null);
  assert.equal(call.call.redacted, 'private_read');
  const quoted = rows.filter((row) => row.kind === 'event' && row.event.redacted === 'private_read');
  assert.equal(quoted.length, 2, 'the tool_use and the tool_result naming the private call');
});

test('the export reconstructs the mission: header, mission, ordered events, spans, tool calls, end with counts', () => {
  const id = randomUUID();
  plantMission(id);
  const rows = parse(buildMissionExport(id)!.lines);
  assert.equal(rows[0]!.kind, 'export');
  assert.equal(rows[0]!.format, 'timon.mission-export');
  assert.equal(rows[1]!.kind, 'mission');
  assert.equal(rows[1]!.mission.id, id);
  assert.equal(rows[1]!.mission.source_meta, undefined, 'only allow-listed mission columns');
  const events = rows.filter((row) => row.kind === 'event').map((row) => row.event);
  assert.deepEqual(events.map((e) => e.type), ['user', 'assistant', 'tool_use', 'tool_result', 'result']);
  assert.deepEqual(events.map((e) => e.id), [...events.map((e) => e.id)].sort((a, b) => a - b));
  assert.equal(rows.filter((row) => row.kind === 'span').length, 1);
  assert.equal(rows.filter((row) => row.kind === 'tool_call').length, 2);
  const end = rows.at(-1)!;
  assert.equal(end.kind, 'end');
  assert.equal(end.complete, true);
  assert.equal(end.counts.event, 5);
  assert.equal(end.counts.tool_call, 2);
});

test('the size cap stops the export and says so in the end line', () => {
  const id = randomUUID();
  plantMission(id);
  const insertEvent = db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, ?, ?, ?)`);
  for (let i = 0; i < 200; i += 1) insertEvent.run(id, 'assistant', 2000 + i, JSON.stringify({ text: 'x'.repeat(500) }));
  const full = buildMissionExport(id)!;
  const cap = 16 * 1024;
  assert.ok(full.bytes > cap, 'the mission is larger than the cap');
  const capped = buildMissionExport(id, { maxBytes: cap })!;
  assert.ok(capped.bytes <= cap, `${capped.bytes} > ${cap}`);
  const end = JSON.parse(capped.lines.at(-1)!);
  assert.equal(end.kind, 'end');
  assert.equal(end.complete, false);
  assert.equal(end.reason, 'size_cap');
  assert.ok(end.omitted.event > 0);
  assert.equal(end.counts.event + end.omitted.event, 205);
});

test('an unknown mission gives null', () => {
  assert.equal(buildMissionExport(randomUUID()), null);
});

test('exported incidents mark mission vs agent scope; other owners stay out', () => {
  const owner = randomUUID();
  const otherOwner = randomUUID();
  const id = randomUUID();
  plantMission(id, owner);
  const mission = db.prepare(`SELECT started_at FROM missions WHERE id = ?`).get(id) as { started_at: number };
  const t = mission.started_at;
  const insert = db.prepare(
    `INSERT INTO supervision_incidents
       (id, signal, owner_user_id, group_key, state, started_at, updated_at, resolved_reason, card_created)
     VALUES (?, 'S1', ?, ?, 'active', ?, ?, NULL, 0)`,
  );
  insert.run(`inc-mission-${id}`, owner, id, t, t + 1);
  insert.run(`inc-agent-${id}`, owner, 'export.agent', t, t + 2);
  insert.run(`inc-other-${id}`, otherOwner, id, t, t + 3);

  // S1 as the dispatcher really keys it: `task:<task id>|<brake>` (dispatcher.ts workKey).
  const taskId = `task-${id}`;
  dbApi.createTask(taskId, 'export task', 'export.agent', { type: 'code' });
  dbApi.setMissionLineage(id, { taskId });
  insert.run(`inc-task-${id}`, owner, `task:${taskId}|crash_loop_ceiling`, t, t + 4);
  insert.run(`inc-othertask-${id}`, owner, `task:other-${id}|crash_loop_ceiling`, t, t + 5);

  const all = parse(buildMissionExport(id)!.lines).filter((row) => row.kind === 'incident');
  const taskRow = all.find((row) => row.incident.id === `inc-task-${id}`);
  assert.ok(taskRow, 'the task crash-loop incident is exported');
  assert.equal(taskRow.incident.scope, 'task');
  assert.ok(!all.some((row) => row.incident.id === `inc-othertask-${id}`));
  const rows = all.filter((row) => row.incident.scope !== 'task');
  assert.equal(rows.length, 2);
  const byKey = Object.fromEntries(rows.map((row) => [row.incident.group_key, row.incident]));
  assert.equal(byKey[id].scope, 'mission');
  assert.equal(byKey['export.agent'].scope, 'agent');
  assert.ok(!rows.some((row) => row.incident.id === `inc-other-${id}`));
});

// ── Route ────────────────────────────────────────────────────────────────────

const TOKEN = 'witness-daemon-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerMissionExportRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

async function call(path: string, opts: { method?: string; body?: unknown; cookie?: string; bearer?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  return { status: res.status, text: await res.text(), res };
}

async function login(email: string, password: string): Promise<string> {
  const res = await call('/api/auth/login', { method: 'POST', body: { email, password } });
  for (const line of res.res.headers.getSetCookie()) {
    const match = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;]+)`).exec(line);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  throw new Error(`no session for ${email}`);
}

const adminMission = randomUUID();
const beaMission = randomUUID();
const beaOther = randomUUID();
let beaId = '';

test('accounts and missions exist from here on', async () => {
  const setup = await call('/api/auth/setup', { method: 'POST', body: { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' } });
  assert.equal(setup.status, 201);
  const adminId = JSON.parse(setup.text).user.id as string;
  const created = await postTestAccount(dbApi, { email: 'bea@example.com', name: 'Bea', password: 'bea-secret' });
  assert.equal(created.status, 201);
  beaId = (created.json as { user: { id: string } }).user.id;
  plantMission(adminMission, adminId);
  plantMission(beaMission, beaId);
  plantMission(beaOther, beaId);
  grantTestPermissions(dbApi, beaId, ['missions:read']);
});

test('the owner gets the redacted JSONL export', async () => {
  const cookie = await login('bea@example.com', 'bea-secret');
  const res = await call(`/api/missions/${beaMission}/export`, { cookie });
  assert.equal(res.status, 200);
  assert.match(res.res.headers.get('content-type') ?? '', /application\/x-ndjson/);
  assert.match(res.res.headers.get('content-disposition') ?? '', /attachment/);
  for (const secret of SECRETS) assert.ok(!res.text.includes(secret));
  const lines = res.text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines[1].mission.id, beaMission);
  assert.equal(lines.at(-1).kind, 'end');
});

test('anonymous is 401; the daemon token (CLI) exports', async () => {
  assert.equal((await call(`/api/missions/${beaMission}/export`)).status, 401);
  assert.equal((await call(`/api/missions/${beaMission}/export`, { bearer: TOKEN })).status, 200);
});

test('someone else\'s mission: invisible is 404, visible without ownership is 403', async () => {
  const cookie = await login('bea@example.com', 'bea-secret');
  const hidden = await call(`/api/missions/${adminMission}/export`, { cookie });
  assert.equal(hidden.status, 404);
  assert.ok(!hidden.text.includes('export.agent'));
  // A read-all grant lets Bea SEE the admin's mission; exporting it is still refused.
  grantTestPermissions(dbApi, beaId, ['missions:read', 'missions:read:all']);
  try {
    const seen = await call(`/api/missions/${adminMission}/export`, { cookie });
    assert.equal(seen.status, 403, seen.text);
    assert.equal(JSON.parse(seen.text).code, 'out_of_scope');
  } finally {
    grantTestPermissions(dbApi, beaId, ['missions:read']);
  }
});

test('a mission token exports only its own mission', async () => {
  const token = issueMissionApiToken(beaMission);
  assert.equal((await call(`/api/missions/${beaMission}/export`, { bearer: token })).status, 200);
  assert.equal((await call(`/api/missions/${beaOther}/export`, { bearer: token })).status, 403);
});

test('a General mission token exports every mission of its owner, never one of another owner; a worker token stays on its own', async () => {
  const general = randomUUID();
  plantMission(general, beaId);
  db.prepare(`INSERT INTO general_missions (mission_id, general_id, created_at) VALUES (?, ?, ?)`).run(general, `general-${beaId}`, Date.now());
  const token = issueMissionApiToken(general);
  const res = await call(`/api/missions/${beaOther}/export?max_bytes=65536`, { bearer: token });
  assert.equal(res.status, 200, res.text);
  for (const secret of SECRETS) assert.ok(!res.text.includes(secret));
  const lines = res.text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines[1].mission.id, beaOther);
  assert.equal(lines.at(-1).kind, 'end');
  // Another owner's mission: refused, and nothing of it in the body.
  const foreign = await call(`/api/missions/${adminMission}/export`, { bearer: token });
  assert.ok(foreign.status === 404 || foreign.status === 403, `${foreign.status}`);
  assert.ok(!foreign.text.includes('export.agent') && !foreign.text.includes(adminMission));
  // A worker (non-General) mission token of the same owner still exports only its own mission.
  const worker = issueMissionApiToken(beaMission);
  const refused = await call(`/api/missions/${beaOther}/export`, { bearer: worker });
  assert.equal(refused.status, 403);
  assert.ok(!refused.text.includes('export.agent'));
  assert.equal((await call(`/api/missions/${beaOther}/export`)).status, 401);
});

test('max_bytes is validated and applied', async () => {
  assert.equal((await call(`/api/missions/${beaMission}/export?max_bytes=12`, { bearer: TOKEN })).status, 400);
  const res = await call(`/api/missions/${beaMission}/export?max_bytes=2048`, { bearer: TOKEN });
  assert.equal(res.status, 200);
  assert.ok(Buffer.byteLength(res.text) <= 2048 + 1);
  assert.equal(JSON.parse(res.text.trim().split('\n').at(-1)!).complete, false);
});
