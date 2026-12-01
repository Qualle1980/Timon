/**
 * Slot w3 in the landing table: a table created while only w1 and w2 existed
 * is widened once, rows and all. Each test names the wrong variant it catches.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-task-landings-w3-'));

const { db } = await import('./db.js');

// The table as a daemon before slot w3 created it, with one row in it.
db.exec(`
CREATE TABLE task_landings (
  task_id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('w1', 'w2')),
  base_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  result_sha TEXT,
  state TEXT NOT NULL CHECK (state IN ('result_submitted', 'imported', 'landed', 'landing_failed')),
  reason TEXT,
  landed_sha TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`);
db.prepare(`INSERT INTO task_landings (task_id, mission_id, slot, base_branch, base_sha, result_sha, state, reason, landed_sha, attempts, updated_at)
  VALUES ('task-old', 'm-old', 'w2', 'main', 'base-old', 'res-old', 'result_submitted', NULL, NULL, 1, 42)`).run();

const { openLanding, landingOf } = await import('./task-landings.js');

test('a landing table from before w3 takes a w3 row and keeps its rows (wrong: the old CHECK refuses w3, or the rebuild drops rows)', () => {
  openLanding({ task_id: 'task-w3', mission_id: 'm-w3', slot: 'w3', base_branch: 'main', base_sha: 'base-w3' });
  assert.equal(landingOf('task-w3')?.slot, 'w3');
  const old = landingOf('task-old');
  assert.equal(old?.slot, 'w2');
  assert.equal(old?.result_sha, 'res-old');
  assert.equal(old?.attempts, 1);
  assert.equal(old?.updated_at, 42);
});

test('the widened table still refuses a slot that does not exist (wrong: the rebuild drops the CHECK)', () => {
  assert.throws(() => openLanding({ task_id: 'task-w4', mission_id: 'm-w4', slot: 'w4' as 'w3', base_branch: 'main', base_sha: 'x' }));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'task_landings%'").all() as { name: string }[];
  assert.deepEqual(tables.map((t) => t.name), ['task_landings']);
});
