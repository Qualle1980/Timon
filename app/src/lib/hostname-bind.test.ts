/**
 * HOSTNAME_BIND: unset → loopback; empty or invalid → refuse to start;
 * containers set the variable explicitly when they need every interface.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { resolveHostnameBind } from './hostname-bind';

test('without HOSTNAME_BIND the bind address is loopback', () => {
  assert.equal(resolveHostnameBind({}), '127.0.0.1');
  assert.equal(resolveHostnameBind({ PORT: '3100' }), '127.0.0.1');
});

test('an explicit 0.0.0.0 is kept for containers that set it', () => {
  assert.equal(resolveHostnameBind({ HOSTNAME_BIND: '0.0.0.0' }), '0.0.0.0');
  assert.equal(resolveHostnameBind({ HOSTNAME_BIND: '::' }), '::');
});

test('empty or whitespace HOSTNAME_BIND refuses to start', () => {
  assert.throws(() => resolveHostnameBind({ HOSTNAME_BIND: '' }), /HOSTNAME_BIND/);
  assert.throws(() => resolveHostnameBind({ HOSTNAME_BIND: '   ' }), /HOSTNAME_BIND/);
});

test('an invalid HOSTNAME_BIND refuses to start instead of binding everything', () => {
  for (const bad of ['*', 'not a host', '127.0.0.1:3100', '/run/timon.sock', '0', '0x0', '00000000', '127.1', '0.0.0.0x0', '1.2.3.999']) {
    assert.throws(() => resolveHostnameBind({ HOSTNAME_BIND: bad }), /HOSTNAME_BIND/);
  }
});

test('start without the variable binds loopback (real listen on port 0)', async () => {
  const host = resolveHostnameBind({});
  assert.equal(host, '127.0.0.1');
  const server = createServer();
  server.listen(0, host);
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    assert.equal(address.address, '127.0.0.1');
    assert.ok(address.port > 0);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
