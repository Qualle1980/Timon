import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { db, dbApi } from './db.js';
import { agentConfig } from './paths.js';
import { openLanding } from './task-landings.js';
import { createTaskWorktree, disposeTaskWorktree } from './worktree-service.js';

test('disposing a worktree whose folder is gone clears the reference without needing the agent cwd', async () => {
  const id = randomUUID();
  // An agent that does not exist has no cwd: the old path threw 'agent has no cwd'.
  dbApi.createTask(id, 'Stale worktree', 'no-such-agent');
  dbApi.setTaskWorktree(id, join(process.env.TIMON_HOME!, 'gone', id), `timon/task/${id}`, 'main');
  const task = dbApi.getTask(id)!;
  assert.deepEqual(await disposeTaskWorktree(task), { disposed: true });
  const after = db.prepare('SELECT worktree_path, branch_name FROM tasks WHERE id = ?').get(id);
  assert.deepEqual(after, { worktree_path: null, branch_name: null });
});

/** An agent whose cwd is a fresh repository with one commit on `main`. */
function agentWithRepo(): { agent: string; repo: string } {
  const agent = `wt-agent-${randomUUID().slice(0, 8)}`;
  const repo = join(process.env.TIMON_HOME!, `repo-${agent}`);
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  writeFileSync(join(repo, 'a'), '1');
  git('add', 'a');
  git('commit', '-q', '-m', 'one');
  mkdirSync(dirname(agentConfig(agent)), { recursive: true });
  writeFileSync(agentConfig(agent), JSON.stringify({ cwd: repo }));
  return { agent, repo };
}

const symbolicHead = (cwd: string): string | null => {
  try { return execFileSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd, encoding: 'utf8' }).trim(); } catch { return null; }
};

test("a fenced task's worktree holds its branch tip detached, never the branch (App-Test 8: results never landed)", async () => {
  const { agent, repo } = agentWithRepo();
  const id = randomUUID();
  dbApi.createTask(id, 'Fenced code task', agent);
  openLanding({ task_id: id, mission_id: randomUUID(), slot: 'w1', base_branch: 'main', base_sha: 'a'.repeat(40) });
  const info = await createTaskWorktree(dbApi.getTask(id)!, 'main');
  assert.equal(info.branch, `timon/task/${id}`);
  assert.equal(symbolicHead(info.path), null);
  const tip = execFileSync('git', ['rev-parse', `refs/heads/${info.branch}`], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: info.path, encoding: 'utf8' }).trim(), tip);
});

test("an unfenced task's worktree still checks its branch out", async () => {
  const { agent } = agentWithRepo();
  const id = randomUUID();
  dbApi.createTask(id, 'Plain code task', agent);
  const info = await createTaskWorktree(dbApi.getTask(id)!, 'main');
  assert.equal(symbolicHead(info.path), `refs/heads/timon/task/${id}`);
});
