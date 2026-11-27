/**
 * P12 S2 — loopback callback server on 127.0.0.1 only, single hit, timeout.
 *
 * Each test names the wrong variant it catches. No external network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startLoopback } from './loopback.js';

test('loopback binds 127.0.0.1 only and returns the callback URL (wrong variant: listen on 0.0.0.0 or ::)', async () => {
  const lb = await startLoopback({ path: '/auth/callback', timeoutMs: 5_000 });
  try {
    const uri = new URL(lb.redirectUri);
    assert.equal(uri.hostname, '127.0.0.1');
    assert.equal(uri.protocol, 'http:');
    assert.equal(uri.pathname, '/auth/callback');
    assert.ok(Number(uri.port) > 0);
  } finally {
    await lb.close();
  }
});

test('first hit resolves wait() with the request URL; second hit returns 410 (wrong variant: accepting multiple callbacks)', async () => {
  const lb = await startLoopback({ path: '/auth/callback', timeoutMs: 10_000 });
  try {
    const waitPromise = lb.wait();
    const first = await fetch(`${lb.redirectUri}?state=s1&code=c1`);
    assert.equal(first.status, 200);
    const html = await first.text();
    assert.match(html, /html/i);
    assert.doesNotMatch(html, /c1/);
    assert.doesNotMatch(html, /state=s1/);

    const got = await waitPromise;
    assert.equal(got.searchParams.get('code'), 'c1');
    assert.equal(got.searchParams.get('state'), 's1');

    const second = await fetch(`${lb.redirectUri}?state=s2&code=c2`);
    assert.equal(second.status, 410);
  } finally {
    await lb.close();
  }
});

test('other paths return 404 and do not resolve wait (wrong variant: any path completes the login)', async () => {
  const lb = await startLoopback({ path: '/auth/callback', timeoutMs: 2_000 });
  const waitPromise = lb.wait().then(
    () => 'resolved' as const,
    () => 'rejected' as const,
  );
  try {
    const base = new URL(lb.redirectUri);
    const other = `http://127.0.0.1:${base.port}/other`;
    const res = await fetch(other);
    assert.equal(res.status, 404);

    // wait should still be pending; race against a short timer.
    const winner = await Promise.race([
      waitPromise,
      new Promise<'pending'>((r) => setTimeout(() => r('pending'), 100)),
    ]);
    assert.equal(winner, 'pending');
  } finally {
    await lb.close();
  }
  assert.equal(await waitPromise, 'rejected');
});

test('timeout rejects wait with code timeout (wrong variant: hanging forever)', async () => {
  const lb = await startLoopback({ path: '/auth/callback', timeoutMs: 150 });
  try {
    await assert.rejects(
      () => lb.wait(),
      (err: unknown) => {
        assert.ok(err && typeof err === 'object' && 'code' in err);
        assert.equal((err as { code: string }).code, 'timeout');
        return true;
      },
    );
  } finally {
    await lb.close();
  }
});
