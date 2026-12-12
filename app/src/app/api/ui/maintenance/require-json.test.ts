/**
 * Maintenance app proxies refuse a non-JSON Content-Type with 415 before
 * reading the body.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { requireMaintenanceJson } from './require-json';

test('application/json passes; text/plain is 415', async () => {
  assert.equal(requireMaintenanceJson(new Request('http://x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })), null);

  assert.equal(requireMaintenanceJson(new Request('http://x', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: '{}',
  })), null);

  const refused = requireMaintenanceJson(new Request('http://x', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'x',
  }));
  assert.ok(refused);
  assert.equal(refused!.status, 415);
  const body = await refused!.json() as { code?: string };
  assert.equal(body.code, 'unsupported_media_type');

  const missing = requireMaintenanceJson(new Request('http://x', { method: 'POST', body: '{}' }));
  assert.ok(missing);
  assert.equal(missing!.status, 415);
});
