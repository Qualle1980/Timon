/**
 * P24.5: the protected-branch check and the publish that follows it run as one
 * step per repository. A remote change sent in between waits for both.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoLockKey, withRepoLock } from './repo-lock.js';

test('work on the same repository runs one after the other', async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const first = withRepoLock('/repo', async () => {
    order.push('check');
    await gate;
    order.push('publish');
  });
  const second = withRepoLock('/repo', async () => { order.push('change remote'); });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ['check'], 'the remote change waits');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['check', 'publish', 'change remote']);
});

test('another repository does not wait', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const slow = withRepoLock('/a', () => gate);
  assert.equal(await withRepoLock('/b', async () => 'done'), 'done');
  release();
  await slow;
});

test('a linked worktree shares the lock of its main checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-repo-lock-'));
  try {
    const main = join(root, 'main');
    execFileSync('git', ['init', '-q', '-b', 'main', main]);
    execFileSync('git', ['-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'a']);
    const linked = join(root, 'linked');
    execFileSync('git', ['-C', main, 'worktree', 'add', '-q', '-b', 'side', linked]);
    assert.equal(repoLockKey(linked), repoLockKey(main));
    const other = join(root, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other]);
    assert.notEqual(repoLockKey(other), repoLockKey(main));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a failure releases the lock and reaches its caller', async () => {
  await assert.rejects(withRepoLock('/c', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await withRepoLock('/c', async () => 1), 1);
});
