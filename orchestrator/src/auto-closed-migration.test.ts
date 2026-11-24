/**
 * `tasks.auto_closed` on a database written before the column (P01): a task the
 * orchestrator closed keeps that fact, read once from the sentence it wrote;
 * any other row, and one of another status, starts unmarked.
 */
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const home = mkdtempSync(join(tmpdir(), 'timon-auto-closed-'));
process.env.TIMON_HOME = home;

{
  const legacy = new Database(join(home, 'timon.db'));
  legacy.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, agent_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING', priority INTEGER NOT NULL DEFAULT 1, deps TEXT NOT NULL DEFAULT '[]',
      mission_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, scheduled_at INTEGER,
      blocked_reason TEXT, done_comment TEXT, extra_skills TEXT, extra_mcp_servers TEXT, extra_allowed_tools TEXT
    );
  `);
  const insert = legacy.prepare(`INSERT INTO tasks (id, title, agent_name, status, done_comment, created_at, updated_at) VALUES (?, 't', 'a', ?, ?, 1, 1)`);
  const sentence = '[auto-closed by the orchestrator] The mission ended without the agent closing its task.';
  insert.run('auto', 'DONE', sentence);
  insert.run('agent', 'DONE', 'work done');
  insert.run('quoting', 'DONE', `quotes ${sentence}`);
  insert.run('silent', 'DONE', null);
  insert.run('reopened', 'PENDING', sentence);
  legacy.close();
}

const { dbApi } = await import('./db.js');

test('only a DONE row opening with the orchestrator sentence is marked', () => {
  const marked = ['auto', 'agent', 'quoting', 'silent', 'reopened'].filter((id) => dbApi.getTask(id)?.auto_closed === 1);
  assert.deepEqual(marked, ['auto']);
});

test('an old review has no reviewed commit', () => {
  assert.equal(dbApi.getTask('agent')?.reviewed_commit_sha, null);
  assert.equal(dbApi.getTask('agent')?.reviewed_heads, null);
});
