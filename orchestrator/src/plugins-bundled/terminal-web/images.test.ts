/**
 * Pictures for the assistant: only a person with a shell may send one, only a
 * real picture of a bounded size is kept, under a name and in a folder the
 * client has no say in, and the cleanup touches our own files only.
 */
import { createTestAccount } from '../../../tests/helpers/accounts.js';
import '../../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import express from 'express';

await import('../../../tests/helpers/paid-license.js');
for (const key of ['TIMON_TERMINAL_WEB_ENABLED', 'TIMON_TERMINAL_ASSISTANT_SCRIPT']) delete process.env[key];

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { createBodyParser } = await import('../../kernel/body-parser.js');
const { ASSISTANT_IMAGE_KEEP_MS, ASSISTANT_IMAGE_MAX_BYTES, pruneAssistantImages, registerAssistantImageRoute } = await import('./images.js');
const { dbApi } = await import('../../db.js');
const { hashSessionToken } = await import('../../users/session.js');
const { invalidateSettingsCache, setSetting } = await import('../../settings.js');

function signIn(email: string, isSuperadmin: boolean): string {
  const user = createTestAccount(dbApi, { email, name: email, passwordHash: 'x', isSuperadmin });
  dbApi.createSession({ tokenHash: hashSessionToken(`cookie-${email}`), userId: user.id, expiresAt: Date.now() + 3_600_000 });
  return `timon_session=cookie-${email}`;
}
const admin = signIn('pictures@example.com', true);
const plain = signIn('no-shell@example.com', false);

/** Not created yet: the route makes it on the first picture. */
const dir = join(mkdtempSync(join(tmpdir(), 'assistant-images-')), 'kept');

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'images-daemon', required: true }));
// The daemon's own parser: it must leave the bytes to the route.
app.use(createBodyParser());
registerAssistantImageRoute(app, dir);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
test.after(() => { server.closeAllConnections(); server.close(); });
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

function configure(configured: boolean): void {
  if (configured) process.env.TIMON_TERMINAL_ASSISTANT_SCRIPT = join(dirname(dir), 'assistant.ps1');
  else delete process.env.TIMON_TERMINAL_ASSISTANT_SCRIPT;
  invalidateSettingsCache();
}
configure(true);

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const upload = (body: Buffer, headers: Record<string, string> = { cookie: admin }, query = '') =>
  fetch(`${origin}/api/terminal/web/assistant/images${query}`, {
    method: 'POST', headers: { 'content-type': 'application/octet-stream', ...headers }, body,
  });
const kept = () => (existsSync(dir) ? readdirSync(dir) : []);
const codeOf = async (res: Response) => (await res.json() as { code?: string }).code;

test.describe('assistant images', { concurrency: false }, () => {
  test('every caller without a shell of their own is refused, and nothing is written', async (t) => {
    assert.equal((await upload(PNG, {})).status, 401, 'anonymous');
    assert.equal((await upload(PNG, { authorization: 'Bearer images-daemon' })).status, 403, 'daemon token');
    assert.equal((await upload(PNG, { cookie: plain })).status, 403, 'no terminal:open');
    assert.equal((await upload(PNG, { cookie: admin, 'sec-fetch-site': 'cross-site' })).status, 403, 'another site');
    setSetting('TIMON_TERMINAL_WEB_ENABLED', 'false');
    t.after(() => setSetting('TIMON_TERMINAL_WEB_ENABLED', 'true'));
    assert.equal(await codeOf(await upload(PNG)), 'terminal_disabled');
    assert.deepEqual(kept(), []);
  });

  test('no configured assistant, no upload', async (t) => {
    configure(false);
    t.after(() => configure(true));
    const res = await upload(PNG);
    assert.equal(res.status, 409);
    assert.deepEqual(kept(), []);
  });

  test('bytes that are no accepted picture, and other content types, are refused', async () => {
    for (const body of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from('MZ program'), Buffer.alloc(0)]) {
      const res = await upload(body);
      assert.equal(res.status, 415);
      assert.equal(await codeOf(res), 'terminal_image_unsupported');
    }
    assert.equal((await upload(PNG, { cookie: admin, 'content-type': 'image/png' })).status, 415);
    assert.equal((await upload(PNG, { cookie: admin, 'content-type': 'text/plain' })).status, 415);
    assert.deepEqual(kept(), []);
  });

  test('a picture over 10 MB is refused', async () => {
    const big = Buffer.alloc(ASSISTANT_IMAGE_MAX_BYTES + 1);
    PNG.copy(big);
    const res = await upload(big);
    assert.equal(res.status, 413);
    assert.equal(await codeOf(res), 'terminal_image_too_large');
    assert.deepEqual(kept(), []);
  });

  test('a picture is kept under our own name in our own folder, whatever the client says', async () => {
    const res = await upload(PNG, { cookie: admin, 'x-filename': '../../evil.ps1' }, '?path=../../evil&name=evil.ps1');
    assert.equal(res.status, 201);
    const { path } = await res.json() as { path: string };
    assert.equal(dirname(path), dir);
    assert.match(path.slice(dir.length + 1), /^paste-[0-9a-f-]{36}\.png$/);
    assert.deepEqual(readFileSync(path), PNG);
  });

  test('the cleanup removes only old files wearing our name', () => {
    const old = new Date(Date.now() - ASSISTANT_IMAGE_KEEP_MS - 60_000);
    const ours = 'paste-0f8fad5b-d9cb-469f-a165-70867728950e.png';
    const recent = 'paste-1f8fad5b-d9cb-469f-a165-70867728950e.jpg';
    const others = ['holiday.png', 'paste-notes.txt', `${ours}.bak`];
    for (const name of [ours, recent, ...others]) writeFileSync(join(dir, name), 'x');
    for (const name of [ours, ...others]) utimesSync(join(dir, name), old, old);
    pruneAssistantImages(dir);
    assert.equal(kept().includes(ours), false);
    for (const name of [recent, ...others]) assert.ok(kept().includes(name), name);
  });
});
