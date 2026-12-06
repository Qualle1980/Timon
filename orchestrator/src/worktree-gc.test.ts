/**
 * The pass line of the worktree GC counts folders and branches, not tasks,
 * and says why each one stays. Before, a chain of three tasks sharing one
 * folder counted three, and "0 disposed, N kept" told nothing of why.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { db, dbApi } from './db.js';
import { agentConfig, agentDir } from './paths.js';
import { WORKTREES_ROOT, createWorktree } from './worktree.js';
import { runWorktreeGc } from './worktree-gc.js';
import { GcTally, keepReasonOf } from './worktree-gc-guards.js';

const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID()}`);
mkdirSync(repo, { recursive: true });
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git(repo, 'init', '-q', '-b', 'main');
git(repo, 'config', 'user.email', 't@example.com');
git(repo, 'config', 'user.name', 'T');
writeFileSync(join(repo, 'a'), '1');
git(repo, 'add', 'a');
git(repo, 'commit', '-q', '-m', 'one');

const agent = `gc-count-${randomUUID().slice(0, 8)}`;
mkdirSync(agentDir(agent), { recursive: true });
writeFileSync(agentConfig(agent), JSON.stringify({ cwd: repo }));

const LONG_AGO = Date.now() - 24 * 3600_000;

type Work = 'commit' | 'dirty' | 'merged';

/**
 * A worktree named by `statuses.length` tasks of one chain. `commit` leaves an
 * unmerged commit, `dirty` an untracked file, `merged` a commit advanced into
 * the base.
 */
async function chain(work: Work, statuses: string[], base = 'main', mode: string | null = null): Promise<string> {
  const ids = statuses.map(() => randomUUID());
  for (const id of ids) {
    dbApi.createTask(id, 'feature', agent, { type: 'code', baseBranch: base, integrationMode: mode, baseRef: mode ? 'origin/main' : null });
  }
  const info = await createWorktree(ids[0]!, repo, base);
  for (const id of ids) dbApi.setTaskWorktree(id, info.path, info.branch, info.base);
  writeFileSync(join(info.path, `f-${ids[0]}`), '2');
  let sha: string | null = null;
  if (work !== 'dirty') {
    git(info.path, 'add', '.');
    git(info.path, 'commit', '-q', '-m', 'work');
    if (work === 'merged' || mode) {
      sha = git(repo, 'rev-parse', info.branch);
      git(repo, 'update-ref', `refs/heads/${base}`, sha);
    }
  }
  statuses.forEach((status, i) => {
    db.prepare('UPDATE tasks SET status = ?, merged_commit_sha = ?, updated_at = ? WHERE id = ?')
      .run(status, status === 'DONE' ? sha : null, LONG_AGO, ids[i]);
  });
  return info.path;
}

test('the tally counts a key once, a disposal wins, and the reasons read in a fixed order', () => {
  const tally = new GcTally();
  tally.keep('/w/a', 'unmerged');
  tally.keep('/w/a', 'other');
  tally.keep('/w/b', 'grace');
  tally.keep('/w/c', 'chain open');
  tally.keep('/w/d', 'unmerged');
  tally.keep('/w/e', 'awaiting landing');
  tally.dispose('/w/e');
  tally.keep('/w/e', 'awaiting landing');
  assert.equal(tally.disposed, 1);
  assert.equal(tally.kept, 4);
  assert.equal(tally.summary(), '1 worktree(s) disposed, 4 kept (2 unmerged, 1 chain open, 1 grace)');
  assert.equal(new GcTally().summary(), '0 worktree(s) disposed');
});

test('refusal texts map to their reason', () => {
  assert.equal(keepReasonOf('its HEAD 0123456789ab is not merged into abc, HEAD'), 'unmerged');
  assert.equal(keepReasonOf('its tip 0123456789ab is not merged'), 'unmerged');
  assert.equal(keepReasonOf('it holds changes never committed'), 'uncommitted');
  assert.equal(keepReasonOf('a task that is not DONE still uses it'), 'chain open');
  assert.equal(keepReasonOf('a task was reopened'), 'chain open');
  assert.equal(keepReasonOf('git cannot tell whether its HEAD is merged'), 'other');
});

test('a pass counts each folder once and breaks down why it keeps them', async () => {
  const sharedUnmerged = await chain('commit', ['DONE', 'DONE', 'DONE']);
  const soloUnmerged = await chain('commit', ['DONE']);
  const dirty = await chain('dirty', ['DONE', 'DONE']);
  const open = await chain('commit', ['DONE', 'IN_PROGRESS']);
  git(repo, 'branch', 'feat/count', 'main');
  dbApi.recordIntegration({ repo, branch: 'feat/count', remote: 'origin', target: 'main', mode: 'pr' });
  const awaiting = await chain('commit', ['DONE', 'DONE'], 'feat/count', 'pr');
  const merged = await chain('merged', ['DONE', 'DONE']);
  const young = join(WORKTREES_ROOT, randomUUID());
  mkdirSync(young, { recursive: true });

  const tally = await runWorktreeGc();
  assert.ok(tally);
  assert.equal(
    tally.summary(),
    '1 worktree(s) disposed, 6 kept (2 unmerged, 1 uncommitted, 1 chain open, 1 awaiting landing, 1 grace)',
  );
  assert.equal(existsSync(merged), false, 'the merged folder went');
  for (const path of [sharedUnmerged, soloUnmerged, dirty, open, awaiting, young]) {
    assert.ok(existsSync(path), `${path} kept`);
  }
});
