/**
 * P13 S1 — General tables in db.ts and the db-level lock lines (design §2.1, §3.1, §3.2, §9 Nr. 6, 8b).
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const { db, dbApi, generalStore } = await import('./db.js');
const { bus } = await import('./bus.js');
const { GENERAL_SCHEMA_SQL, GENERAL_TABLES, initGeneralSchema, migrateGeneralSessions } = await import('./general/schema.js');
const { GeneralNoDirectWorkError, GeneralLinkError } = await import('./general/store.js');
const { deriveScope, scopeDigest } = await import('./general/scope.js');
type PlanStep = import('./general/types.js').PlanStep;
type Plan = import('./general/types.js').Plan;

const now = 1_800_000_000_000;

function step(id: string): PlanStep {
  return {
    id, title: `step ${id}`, kind: 'research', repo: null, repoPath: null, targetBranch: null, baseSha: null,
    paths: [], agentName: 'worker', acceptance: 'a testable acceptance line', dependsOn: [], userOverride: null, taskId: null,
  };
}

function seedPlan(id: string, stepIds: string[]): Plan {
  const steps = stepIds.map(step);
  const scope = deriveScope({ goal: 'goal', steps, dependencies: [] });
  const plan: Plan = {
    id, generalId: 'g-db', goal: 'goal', state: 'researched', version: 1, evidenceSetId: 'ev-1', scope,
    scopeDigest: scopeDigest(scope), steps, blockedReason: null, followsPlanId: null,
  };
  assert.equal(generalStore.insertPlan(plan, { kind: 'general', id: 'g-db' }, now).kind, 'ok');
  return plan;
}

function taskCreatedEvents(): { ids: string[]; stop: () => void } {
  const ids: string[] = [];
  const on = (ev: { kind: string; taskId?: string }) => { if (ev.kind === 'task_created' && ev.taskId) ids.push(ev.taskId); };
  bus.on('event', on);
  return { ids, stop: () => bus.off('event', on) };
}

function tableNames(handle: { prepare(sql: string): { all(): unknown[] } }): Set<string> {
  return new Set((handle.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name));
}

// ── §9 Nr. 6: migration additive ─────────────────────────────────────────────

test('6: every General table exists after db.ts opens the database', () => {
  // Catches: a §3.1/§2.2 table forgotten in the schema (e.g. general_step_checks or general_turns).
  const names = tableNames(db);
  for (const t of GENERAL_TABLES) assert.ok(names.has(t), `${t} missing`);
  assert.equal(GENERAL_TABLES.length, 17);
});

test('6: the schema change is purely additive (only CREATE ... IF NOT EXISTS on general_* names)', () => {
  // Catches: an ALTER/DROP/UPDATE on an existing table, or a CREATE without IF NOT EXISTS that breaks the second boot.
  const statements = GENERAL_SCHEMA_SQL.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  assert.ok(statements.length >= GENERAL_TABLES.length);
  for (const s of statements) {
    assert.match(
      s,
      /^CREATE (TABLE IF NOT EXISTS general_\w+ \(|INDEX IF NOT EXISTS idx_general_\w+ ON general_\w+\()/,
      `not additive: ${s.slice(0, 80)}`,
    );
  }
  // No General table collides with a table an older version already knows.
  const fixture = JSON.parse(readFileSync(new URL('./__fixtures__/db-schema-v0.1.0.json', import.meta.url), 'utf8')) as {
    tables: Record<string, string[]>;
  };
  for (const t of Object.keys(fixture.tables)) assert.ok(!t.startsWith('general_'), t);
});

test('6: an old database (no General tables) opens; old tables and rows stay byte-identical', () => {
  // Catches: the migration rewriting an existing table, or failing on a database written by an older version.
  const file = join(process.env.TIMON_HOME!, 'old-version.db');
  const old = new Database(file);
  const core = db.prepare(
    `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('tasks', 'missions', 'events')`,
  ).all() as { name: string; sql: string }[];
  assert.equal(core.length, 3);
  for (const t of core) old.exec(t.sql);
  old.prepare(`INSERT INTO tasks (id, title, agent_name, created_at, updated_at) VALUES ('t-old', 'old', 'a', 1, 1)`).run();
  const before = old.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).all();

  initGeneralSchema(old);
  initGeneralSchema(old); // second boot: idempotent

  const after = old.prepare(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '%general%' ORDER BY name`).all();
  assert.deepEqual(after, before);
  assert.deepEqual(old.prepare(`SELECT id, title FROM tasks`).all(), [{ id: 't-old', title: 'old' }]);
  const names = tableNames(old);
  for (const t of GENERAL_TABLES) assert.ok(names.has(t), `${t} missing on the old database`);
  old.close();
});

/** A database as the build before per-session ownership left it: `general_own_sessions` marks missions. */
function preOwnershipDb(name: string): Database.Database {
  const old = new Database(join(process.env.TIMON_HOME!, name));
  const core = db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name IN ('missions', 'events', 'thread_token_totals')`,
  ).all() as { sql: string }[];
  assert.equal(core.length, 3);
  for (const t of core) old.exec(t.sql);
  initGeneralSchema(old);
  old.exec(`DROP TABLE general_session_owners; DROP TABLE general_held_sessions;
    CREATE TABLE general_own_sessions (mission_id TEXT PRIMARY KEY, marked_at INTEGER NOT NULL);`);
  const mission = old.prepare(`INSERT INTO missions (id, agent_name, mission, started_at, session_id) VALUES (?, 'a', 'm', 1, ?)`);
  const general = old.prepare(`INSERT INTO general_missions (mission_id, general_id, created_at) VALUES (?, 'g', 1)`);
  const owned = old.prepare(`INSERT INTO general_own_sessions (mission_id, marked_at) VALUES (?, 7)`);
  // A General that started fresh and reported its own session.
  mission.run('g-own', 's-own'); general.run('g-own'); owned.run('g-own');
  // A General marked before its fresh start failed: it still holds the chat's session.
  mission.run('o-chat', 's-shared'); mission.run('g-failed', 's-shared'); general.run('g-failed'); owned.run('g-failed');
  // A General that carried on a chat's session and has since moved on to a fresh one.
  mission.run('o-prev', 's-prev'); mission.run('g-moved', 's-new'); general.run('g-moved');
  old.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES ('g-moved', 'system', 1, ?)`)
    .run(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-prev' }));
  old.prepare(`INSERT INTO thread_token_totals (mission_id, backend_instance, thread_id) VALUES ('g-moved', 'codex', 's-thread')`).run();
  return old;
}

test('upgrade: a General session marked in general_own_sessions keeps its owner (wrong: the new table starts empty)', () => {
  const old = preOwnershipDb('pre-ownership.db');
  initGeneralSchema(old);
  migrateGeneralSessions(old);
  migrateGeneralSessions(old); // second boot: idempotent
  const owners = old.prepare(`SELECT mission_id, session_id, marked_at FROM general_session_owners ORDER BY mission_id`).all();
  // The inherited session a failed fresh start left behind is not handed to the General.
  assert.deepEqual(owners, [{ mission_id: 'g-own', session_id: 's-own', marked_at: 7 }]);
  assert.equal(tableNames(old).has('general_own_sessions'), false, 'the old marker table is gone');
  old.close();
});

test('upgrade: every session a General mission held before the upgrade is recorded (wrong: only the session it holds now)', () => {
  const old = preOwnershipDb('pre-held.db');
  initGeneralSchema(old);
  migrateGeneralSessions(old);
  const held = (old.prepare(`SELECT session_id FROM general_held_sessions ORDER BY session_id`).all() as { session_id: string }[])
    .map((r) => r.session_id);
  assert.deepEqual(held, ['s-new', 's-own', 's-prev', 's-shared', 's-thread']);
  old.close();
});

test('a session a General mission held stays a General session after it moves on (wrong: only the current holder counts)', () => {
  dbApi.createMission('m-held-chat', 'held-agent', 'chat', { channel: 'web', meta: {} }, 'u-held');
  dbApi.setMissionSession('m-held-chat', 's-held-shared');
  dbApi.createMission('m-held-general', 'held-agent', 'conversation', { channel: 'general', meta: {} }, 'u-held');
  generalStore.ensureInstance({ id: 'g-held', ownerUserId: 'u-held', agentName: 'held-agent', now });
  generalStore.linkGeneralMission({ generalId: 'g-held', missionId: 'm-held-general', now });
  dbApi.setMissionSession('m-held-general', 's-held-shared');
  dbApi.setMissionSession('m-held-general', 's-held-fresh');
  assert.equal(dbApi.isGeneralSession('s-held-shared'), true);
  // A General linked while it already held the session, then detached from it.
  dbApi.createMission('m-held-late', 'held-agent', 'conversation', { channel: 'general', meta: {} }, 'u-held');
  dbApi.setMissionSession('m-held-late', 's-held-late');
  generalStore.linkGeneralMission({ generalId: 'g-held', missionId: 'm-held-late', now });
  dbApi.clearMissionSession('m-held-late');
  assert.equal(dbApi.isGeneralSession('s-held-late'), true);
  // Control: a session no General ever held.
  dbApi.createMission('m-held-other', 'held-agent', 'chat', { channel: 'web', meta: {} }, 'u-held');
  dbApi.setMissionSession('m-held-other', 's-held-other');
  assert.equal(dbApi.isGeneralSession('s-held-other'), false);
});

// ── createTask({ deferPublish }) ─────────────────────────────────────────────

test('deferPublish: nothing published before commit; one event when the caller publishes after commit', () => {
  // Catches: deferPublish ignored (task_created fires inside the caller's transaction, before commit).
  const seen = taskCreatedEvents();
  try {
    db.transaction(() => {
      dbApi.createTask('t-defer-1', 'deferred', 'worker', { deferPublish: true });
      assert.deepEqual(seen.ids, [], 'published inside the transaction');
    })();
    assert.deepEqual(seen.ids, [], 'published without the caller asking');
    assert.ok(dbApi.getTask('t-defer-1'));
    dbApi.publishTaskCreated('t-defer-1');
    assert.deepEqual(seen.ids, ['t-defer-1']);
  } finally {
    seen.stop();
  }
});

test('deferPublish: a rollback leaves no task and publishes nothing', () => {
  // Catches: the task row escaping the caller's transaction, or an event for a task that never committed.
  const seen = taskCreatedEvents();
  try {
    assert.throws(() => db.transaction(() => {
      dbApi.createTask('t-defer-2', 'rolled back', 'worker', { deferPublish: true });
      throw new Error('boom');
    })(), /boom/);
    assert.equal(dbApi.getTask('t-defer-2'), undefined);
    assert.deepEqual(seen.ids, []);
  } finally {
    seen.stop();
  }
});

test('without deferPublish createTask still publishes exactly once', () => {
  // Catches: the flag inverted, or the default path losing its task_created.
  const seen = taskCreatedEvents();
  try {
    dbApi.createTask('t-plain', 'plain', 'worker');
    assert.deepEqual(seen.ids, ['t-plain']);
  } finally {
    seen.stop();
  }
});

// ── §2.1 second lock line ────────────────────────────────────────────────────

test('§2.1: a General-mission creator is refused by createTask; other creators are not', () => {
  // Catches: the store lock missing (General creates work directly) or over-broad (every mission refused).
  const { instance } = generalStore.ensureInstance({ id: 'g-lock', ownerUserId: 'u-lock', agentName: 'general-lock', now });
  generalStore.linkGeneralMission({ generalId: instance.id, missionId: 'm-general', now });
  const seen = taskCreatedEvents();
  try {
    assert.throws(
      () => dbApi.createTask('t-by-general', 'direct', 'worker', { creatorMissionId: 'm-general' }),
      (e: unknown) => e instanceof GeneralNoDirectWorkError && e.code === 'general_no_direct_work',
    );
    assert.equal(dbApi.getTask('t-by-general'), undefined);
    assert.deepEqual(seen.ids, []);
    dbApi.createTask('t-by-other', 'normal', 'worker', { creatorMissionId: 'm-other' });
    assert.ok(dbApi.getTask('t-by-other'));
  } finally {
    seen.stop();
  }
});

test('§2.1: a General-mission parent is refused by createMission; the General mission itself and others are not', () => {
  // Catches: mission_spawn / delegation from the General slipping past the store, or blocking unrelated spawns.
  generalStore.ensureInstance({ id: 'g-lock', ownerUserId: 'u-lock', agentName: 'general-lock', now });
  generalStore.linkGeneralMission({ generalId: 'g-lock', missionId: 'm-general', now });
  dbApi.createMission('m-general', 'general-lock', 'conversation', { channel: 'general', meta: {} }, 'u-lock');
  assert.throws(
    () => dbApi.createMission('m-child', 'worker', 'spawned', { channel: 'agent', meta: { parent_mission_id: 'm-general' } }, 'u-lock'),
    (e: unknown) => e instanceof GeneralNoDirectWorkError,
  );
  assert.equal(dbApi.getMission('m-child'), undefined);
  dbApi.createMission('m-child-ok', 'worker', 'spawned', { channel: 'agent', meta: { parent_mission_id: 'm-other' } }, 'u-lock');
  assert.ok(dbApi.getMission('m-child-ok'));
});

test('§2.1: a generalLink from a stored step passes and writes the link in the task transaction', () => {
  // Catches: the narrow authority refused (approve.ts could never create plan tasks) or the link written outside the task.
  seedPlan('p-link', ['s1']);
  dbApi.createTask('t-step', 'step', 'worker', {
    creatorMissionId: 'm-general', generalLink: { planId: 'p-link', stepId: 's1', role: 'step' },
  });
  assert.deepEqual(generalStore.getTaskLink('t-step'), { taskId: 't-step', planId: 'p-link', stepId: 's1', role: 'step' });
});

test('§2.1: a forged link (unknown step, chain role without a linked root) is refused and leaves nothing', () => {
  // Catches: any caller claiming the authority with a made-up plan step, or a review child not derived from its root.
  assert.throws(
    () => dbApi.createTask('t-forged', 'x', 'worker', { creatorMissionId: 'm-general', generalLink: { planId: 'p-link', stepId: 'nope', role: 'step' } }),
    (e: unknown) => e instanceof GeneralLinkError,
  );
  assert.throws(
    () => dbApi.createTask('t-review-orphan', 'x', 'worker', { generalLink: { planId: 'p-link', stepId: 's1', role: 'review' }, parentTaskId: 't-by-other' }),
    (e: unknown) => e instanceof GeneralLinkError,
  );
  assert.equal(dbApi.getTask('t-forged'), undefined);
  assert.equal(dbApi.getTask('t-review-orphan'), undefined);
  dbApi.createTask('t-review', 'review', 'worker', {
    creatorMissionId: 'm-general', generalLink: { planId: 'p-link', stepId: 's1', role: 'review' }, parentTaskId: 't-step',
  });
  assert.equal(generalStore.getTaskLink('t-review')?.role, 'review');
});

// ── §9 Nr. 8b: rename ────────────────────────────────────────────────────────

test('8b: renaming the agent moves general_instances.agent_name; the next submit continues the same instance', () => {
  // Catches: renameAgentRefs leaving the instance on the old name, or ensureInstance creating a second instance.
  const first = generalStore.ensureInstance({ id: 'g-rename', ownerUserId: 'u-rename', agentName: 'general-old', now });
  assert.equal(first.created, true);
  dbApi.renameAgentRefs('general-old', 'general-new');
  assert.equal(generalStore.getInstanceByOwner('u-rename')?.agentName, 'general-new');
  const again = generalStore.ensureInstance({ id: 'g-rename-2', ownerUserId: 'u-rename', agentName: 'general-new', now });
  assert.equal(again.created, false);
  assert.equal(again.instance.id, 'g-rename');
});
