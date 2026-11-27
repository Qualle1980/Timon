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
const { GENERAL_SCHEMA_SQL, GENERAL_TABLES, initGeneralSchema } = await import('./general/schema.js');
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
  assert.equal(GENERAL_TABLES.length, 14);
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
