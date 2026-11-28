/**
 * P22 S1 — per-root-task budget: pure check and additive table (VISION-007).
 *
 * Counts missions, wall time and turns over the root task plus its review,
 * iteration and requeue missions. A limit of 0 is off. Unknown token usage
 * (null) is never treated as 0 and never blocks. A budget row without a reason
 * is rejected.
 *
 * `npx tsx --test src/task-budget.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const { db, dbApi } = await import('./db.js');
const {
  checkBudget,
  spentForRoot,
  setTaskBudget,
  getTaskBudget,
  taskBudgetExceededMessage,
  initTaskBudgetSchema,
  TASK_BUDGET_TABLE_SQL,
} = await import('./task-budget.js');

const now = 1_700_000_000_000;
let turnEventSeq = 50_000;

function seedMission(
  id: string,
  taskId: string,
  opts: { startedAt: number; endedAt: number; tokensIn?: number | null; tokensOut?: number | null; turns?: number; replayedTurns?: number } = {
    startedAt: now,
    endedAt: now + 60_000,
  },
): void {
  dbApi.createMission(id, 'coder', `mission ${id}`);
  db.prepare(`UPDATE missions SET started_at = ?, ended_at = ?, status = 'completed' WHERE id = ?`)
    .run(opts.startedAt, opts.endedAt, id);
  dbApi.setMissionLineage(id, { taskId });
  if (opts.tokensIn !== undefined || opts.tokensOut !== undefined) {
    dbApi.updateMissionUsage(id, null, opts.tokensIn ?? null, opts.tokensOut ?? null);
  }
  const turns = opts.turns ?? 0;
  for (let i = 0; i < turns; i++) {
    db.prepare(
      `INSERT INTO turn_usage (
         id, mission_id, turn_key, event_id, ts, status,
         input_tokens, output_tokens, thread_tokens, replayed
       ) VALUES (?, ?, ?, ?, ?, 'reported', ?, ?, 0, 0)`,
    ).run(`${id}-turn-${i}`, id, `t${i}`, ++turnEventSeq, opts.startedAt + i, 10, 5);
  }
  for (let i = 0; i < (opts.replayedTurns ?? 0); i++) {
    db.prepare(
      `INSERT INTO turn_usage (
         id, mission_id, turn_key, event_id, ts, status,
         input_tokens, output_tokens, thread_tokens, replayed
       ) VALUES (?, ?, ?, ?, ?, 'reported', ?, ?, 0, 1)`,
    ).run(`${id}-replay-${i}`, id, `r${i}`, ++turnEventSeq, opts.startedAt + 100 + i, 10, 5);
  }
}

test('spentForRoot counts finished turns only, not replayed attempts (wrong: a retried turn counts 3x)', () => {
  const root = `root-${Math.random().toString(16).slice(2, 10)}`;
  dbApi.createTask(root, 'root work', 'coder', { type: 'code' });
  seedMission(`${root}-m1`, root, { startedAt: now, endedAt: now + 1_000, turns: 1, replayedTurns: 2 });
  assert.equal(spentForRoot(db, root).turns, 1);
});

test('spentForRoot sums root + review + iteration + requeue missions', () => {
  // Catches counting only the root task's missions (review/iteration/requeue left out).
  const root = `root-${Math.random().toString(16).slice(2, 10)}`;
  const review = `review-${Math.random().toString(16).slice(2, 10)}`;
  const iteration = `iter-${Math.random().toString(16).slice(2, 10)}`;
  dbApi.createTask(root, 'root work', 'coder', { type: 'code' });
  dbApi.createTask(review, 'review', 'reviewer', { type: 'review', parentTaskId: root });
  dbApi.createTask(iteration, 'iteration', 'coder', { type: 'code', parentTaskId: root });
  dbApi.setTaskVerificationMeta(review, 1, root);
  dbApi.setTaskVerificationMeta(iteration, 2, root);

  // Root: one mission, then a requeue (second mission on the same task).
  seedMission(`${root}-m1`, root, { startedAt: now, endedAt: now + 10_000, tokensIn: 100, tokensOut: 50, turns: 2 });
  seedMission(`${root}-m2`, root, { startedAt: now + 20_000, endedAt: now + 35_000, tokensIn: 20, tokensOut: 10, turns: 1 });
  seedMission(`${review}-m1`, review, { startedAt: now + 40_000, endedAt: now + 55_000, tokensIn: 30, tokensOut: 15, turns: 1 });
  seedMission(`${iteration}-m1`, iteration, { startedAt: now + 60_000, endedAt: now + 80_000, tokensIn: 40, tokensOut: 20, turns: 2 });

  const spent = spentForRoot(db, root);
  assert.equal(spent.missions, 4, 'root×2 (incl. requeue) + review + iteration');
  assert.equal(spent.wall_ms, 10_000 + 15_000 + 15_000 + 20_000);
  assert.equal(spent.turns, 2 + 1 + 1 + 2);
  assert.equal(spent.tokens, 100 + 50 + 20 + 10 + 30 + 15 + 40 + 20);
});

test('null token usage is neither 0 nor blocking', () => {
  // Catches treating unknown tokens as 0 (would block a max_tokens budget wrongly).
  const okUnknown = checkBudget(
    { max_missions: 0, max_wall_ms: 0, max_turns: 0, max_children_per_mission: 0, max_tokens: 100, reason: 'cap tokens' },
    { missions: 1, wall_ms: 0, turns: 1, children: 0, tokens: null },
  );
  assert.deepEqual(okUnknown, { ok: true });

  const blockedKnown = checkBudget(
    { max_missions: 0, max_wall_ms: 0, max_turns: 0, max_children_per_mission: 0, max_tokens: 100, reason: 'cap tokens' },
    { missions: 1, wall_ms: 0, turns: 1, children: 0, tokens: 100 },
  );
  assert.equal(blockedKnown.ok, false);
  if (!blockedKnown.ok) {
    assert.equal(blockedKnown.limit, 'max_tokens');
    assert.equal(blockedKnown.used, 100);
    assert.equal(blockedKnown.max, 100);
    assert.equal(blockedKnown.reason, 'cap tokens');
  }

  const root = `tok-${Math.random().toString(16).slice(2, 10)}`;
  dbApi.createTask(root, 'unknown tokens', 'coder', { type: 'code' });
  seedMission(`${root}-m`, root, { startedAt: now, endedAt: now + 1_000, tokensIn: null, tokensOut: null, turns: 1 });
  assert.equal(spentForRoot(db, root).tokens, null);
});

test('a budget without a reason is rejected', () => {
  // Catches inserting a budget row with an empty reason (E3: reason is required).
  const root = `reason-${Math.random().toString(16).slice(2, 10)}`;
  dbApi.createTask(root, 'needs reason', 'coder');
  assert.throws(
    () => setTaskBudget(db, {
      root_task_id: root,
      max_missions: 12,
      max_wall_ms: 0,
      max_turns: 0,
      max_children_per_mission: 4,
      max_tokens: null,
      reason: '   ',
      set_by: 'person',
      created_at: now,
    }),
    /reason/i,
  );
  assert.equal(getTaskBudget(db, root), null);

  setTaskBudget(db, {
    root_task_id: root,
    max_missions: 12,
    max_wall_ms: 0,
    max_turns: 0,
    max_children_per_mission: 4,
    max_tokens: null,
    reason: 'unattended night run',
    set_by: 'person',
    created_at: now,
  });
  assert.equal(getTaskBudget(db, root)?.reason, 'unattended night run');
});

test('a limit of 0 is off', () => {
  // Catches treating 0 as a hard ceiling of zero (every spawn would fail).
  const result = checkBudget(
    { max_missions: 0, max_wall_ms: 0, max_turns: 0, max_children_per_mission: 0, max_tokens: 0, reason: 'defaults off' },
    { missions: 99, wall_ms: 9_999_999, turns: 999, children: 99, tokens: 999_999 },
  );
  assert.deepEqual(result, { ok: true });

  const missions = checkBudget(
    { max_missions: 3, max_wall_ms: 0, max_turns: 0, max_children_per_mission: 0, max_tokens: 0, reason: 'three missions' },
    { missions: 3, wall_ms: 0, turns: 0, children: 0, tokens: 0 },
  );
  assert.equal(missions.ok, false);
  if (!missions.ok) {
    assert.equal(missions.limit, 'max_missions');
    assert.equal(missions.used, 3);
    assert.equal(missions.max, 3);
  }
});

test('task_budget_exceeded carries limit, used, max and reason', () => {
  const failure = checkBudget(
    { max_missions: 2, max_wall_ms: 0, max_turns: 0, max_children_per_mission: 0, max_tokens: 0, reason: 'keep it small' },
    { missions: 2, wall_ms: 0, turns: 0, children: 0, tokens: 0 },
  );
  assert.equal(failure.ok, false);
  if (failure.ok) return;
  const message = taskBudgetExceededMessage(failure);
  assert.equal(message.code, 'task_budget_exceeded');
  assert.deepEqual(message.params, {
    limit: 'max_missions',
    used: 2,
    max: 2,
    reason: 'keep it small',
  });
});

test('task_budgets is additive: old databases open and keep prior tables', () => {
  // Catches a destructive rewrite, or forgetting CREATE TABLE IF NOT EXISTS
  // (second boot / older daemon must stay compatible — not DESTRUCTIVE_MIGRATIONS).
  const names = new Set(
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
      .map((r) => r.name),
  );
  assert.ok(names.has('task_budgets'), 'task_budgets missing after db.ts open');

  const cols = (db.prepare(`PRAGMA table_info(task_budgets)`).all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(
    cols.sort(),
    ['created_at', 'max_children_per_mission', 'max_missions', 'max_tokens', 'max_turns', 'max_wall_ms', 'reason', 'root_task_id', 'set_by'].sort(),
  );

  const statements = TASK_BUDGET_TABLE_SQL.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (const s of statements) {
    assert.match(s, /^CREATE TABLE IF NOT EXISTS task_budgets \(/, `not additive: ${s.slice(0, 80)}`);
  }

  const fixture = JSON.parse(readFileSync(new URL('./__fixtures__/db-schema-v0.1.0.json', import.meta.url), 'utf8')) as {
    tables: Record<string, string[]>;
  };
  assert.ok(!('task_budgets' in fixture.tables), 'new table must not appear in the 0.1.0 fixture');

  const file = join(process.env.TIMON_HOME!, 'old-task-budget.db');
  const old = new Database(file);
  const core = db.prepare(
    `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('tasks', 'missions', 'events')`,
  ).all() as { name: string; sql: string }[];
  assert.equal(core.length, 3);
  for (const t of core) old.exec(t.sql);
  old.prepare(`INSERT INTO tasks (id, title, agent_name, created_at, updated_at) VALUES ('t-old', 'old', 'a', 1, 1)`).run();
  const before = old.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).all();

  initTaskBudgetSchema(old);
  initTaskBudgetSchema(old);

  const after = old.prepare(
    `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '%task_budget%' ORDER BY name`,
  ).all();
  assert.deepEqual(after, before);
  assert.deepEqual(old.prepare(`SELECT id, title FROM tasks`).all(), [{ id: 't-old', title: 'old' }]);
  assert.ok(
    (old.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_budgets'`).get()),
    'task_budgets missing on the old database',
  );
  old.close();
});

test('TIMON_TASK_BUDGET_* settings default to 0 (off)', async () => {
  const { SETTINGS, resolve } = await import('./settings.js');
  const keys = [
    'TIMON_TASK_BUDGET_MAX_MISSIONS',
    'TIMON_TASK_BUDGET_MAX_WALL_MS',
    'TIMON_TASK_BUDGET_MAX_TURNS',
    'TIMON_TASK_BUDGET_MAX_CHILDREN_PER_MISSION',
    'TIMON_TASK_BUDGET_MAX_TOKENS',
  ];
  for (const key of keys) {
    assert.ok(SETTINGS.some((d) => d.key === key), `${key} missing from SETTINGS`);
    assert.equal(resolve(key)?.value, 0, `${key} default must be 0 (off)`);
  }
});
