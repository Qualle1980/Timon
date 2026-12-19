/**
 * The Timon home may be reached through a link (a junction on Windows: `D:\timon-live-home` leads to
 * `C:\timon-live-home`). The CLI refuses to read a path whose real place it cannot determine, so
 * the announced path of an upload is the real one; the fence grants the folder under its real name
 * too, and nothing else of the home.
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// The whole home is reached through a link, as on the live install: set before any module reads it.
const REAL_HOME = process.env.TIMON_HOME!;
const HOME = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-home-link-'))), 'home');
symlinkSync(REAL_HOME, HOME, 'junction');
process.env.TIMON_HOME = HOME;

const { persistChatAttachments, attachmentParts, ensureChatAttachmentsDir } = await import('./chat-attachments.js');
const { resolveFence, fenceAccess } = await import('./host/isolation.js');
const { TimonConfigSchema } = await import('./config/schema.js');

test('an upload reached through a link is announced under its real path', () => {
  const files = persistChatAttachments('m-junction', [{ name: 'brief.txt', data: Buffer.from('x').toString('base64') }]);
  assert.equal(files.length, 1);
  const lexical = files[0]!.path;
  assert.ok(lexical.startsWith(join(HOME, 'uploads')), 'the stored path stays the one under the home');
  const real = realpathSync.native(lexical);
  assert.notEqual(real, lexical, 'the test needs a path that is reached through a link');
  assert.equal(files[0]!.realPath, real);
  const text = attachmentParts(files).map((part) => part.text).join('\n');
  assert.ok(text.includes(`\`${real}\``), 'the real path is announced');
  assert.ok(!text.includes(`\`${lexical}\``), 'the path through the link is not');
});

test('the fence opens the real upload folder of this mission and no other', () => {
  const missionId = 'bbbbbbbb-0000-4000-8000-0000000000b1';
  const dir = ensureChatAttachmentsDir(missionId);
  const other = join('uploads', 'chat', 'other-mission');
  mkdirSync(join(REAL_HOME, other), { recursive: true });
  const config = TimonConfigSchema.parse({ host: { isolation: { filesystem: 'auto' } } });
  const policy = resolveFence(config, { timonHome: HOME, platform: process.platform, missionId, timonRead: [dir] });
  const [saved] = persistChatAttachments(missionId, [{ name: 'a.txt', data: Buffer.from('x').toString('base64') }]);
  assert.equal(fenceAccess(policy, saved!.realPath!).read, true, 'the announced path is readable');
  assert.equal(fenceAccess(policy, saved!.realPath!).write, false);
  assert.equal(fenceAccess(policy, join(REAL_HOME, other, 'a.txt')).read, false, 'another mission stays closed');
  assert.equal(fenceAccess(policy, join(REAL_HOME, 'timon.db')).read, false, 'the rest of the home too');
});
