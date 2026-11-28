import assert from 'node:assert/strict';
import test from 'node:test';
import { foreignJsonWriteRefusal, foreignMutation } from './same-origin-mutation';

const h = (init: Record<string, string>) => new Headers(init);

test('a sandboxed document (opaque origin) cannot answer or close a card through the app', () => {
  assert.equal(foreignMutation(h({ 'sec-fetch-site': 'cross-site', origin: 'null', host: 'timon.local:3101' })), true);
  // Without Fetch Metadata (an older browser), the opaque origin is refused on its own.
  assert.equal(foreignMutation(h({ origin: 'null', host: 'timon.local:3101' })), true);
  assert.equal(foreignMutation(h({ 'sec-fetch-site': 'same-site', host: 'timon.local:3101' })), true, 'a sibling subdomain is not the app');
  assert.equal(foreignMutation(h({ origin: 'https://evil.example', host: 'timon.local:3101' })), true);
  assert.equal(foreignMutation(h({ origin: 'not a url', host: 'timon.local:3101' })), true);
});

test('the Timon page itself goes through', () => {
  assert.equal(foreignMutation(h({ 'sec-fetch-site': 'same-origin', origin: 'http://timon.local:3101', host: 'timon.local:3101' })), false);
  assert.equal(foreignMutation(h({ origin: 'http://timon.local:3101', host: 'timon.local:3101' })), false);
  assert.equal(foreignMutation(h({ host: 'timon.local:3101' })), false, 'no browser header: no browser cookie either');
});

test('a General write: JSON only, from the app\'s own origin only (p13s7codex1 H2)', async () => {
  const req = (headers: Record<string, string>) => new Request('http://timon.local:3101/api/ui/general/submit', { method: 'POST', headers, body: '{}' });
  const own = { host: 'timon.local:3101', origin: 'http://timon.local:3101', 'content-type': 'application/json' };
  assert.equal(foreignJsonWriteRefusal(req({ ...own, 'sec-fetch-site': 'same-origin' })), null);
  assert.equal(foreignJsonWriteRefusal(req({ ...own, 'content-type': 'application/json; charset=utf-8' })), null);

  const sibling = foreignJsonWriteRefusal(req({ ...own, 'sec-fetch-site': 'same-site', origin: 'http://other.local:3101' }));
  assert.equal(sibling?.status, 403, 'a same-site sibling is not the app');
  assert.equal((await sibling!.json()).code, 'cross_site_refused');
  assert.equal(foreignJsonWriteRefusal(req({ ...own, origin: 'http://evil.example' }))?.status, 403);

  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', '']) {
    const r = foreignJsonWriteRefusal(req({ ...own, 'sec-fetch-site': 'same-origin', 'content-type': type }));
    assert.equal(r?.status, 415, type || 'no type');
    assert.equal((await r!.json()).code, 'invalid_body');
  }
});
