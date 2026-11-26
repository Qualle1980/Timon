/**
 * P24.5: the protected-branch check and the publish that follows it run as one
 * step per repository. A remote change sent in between waits for both.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withRepoLock } from './repo-lock.js';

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

test('a failure releases the lock and reaches its caller', async () => {
  await assert.rejects(withRepoLock('/c', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await withRepoLock('/c', async () => 1), 1);
});
