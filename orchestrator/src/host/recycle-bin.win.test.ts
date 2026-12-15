/**
 * The Recycle Bin on a real Windows: a throw-away folder made here goes into the real bin, is
 * gone afterwards, and the script found its record in the bin (the `$I` file) before saying so.
 * Skipped off Windows. Nothing but the folder this test creates is ever named.
 *
 * The recycled test folder stays in the bin (a few bytes); empty it from Explorer if it bothers.
 *
 * `npm test -- src/host/recycle-bin.win.test.ts`
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveToTrash, trashPreflight, WINDOWS_RECYCLE_MAX_PATH, WINDOWS_TRASH_SCRIPT, type TrashItem } from './recycle-bin.js';

const skip = process.platform !== 'win32' ? 'Windows only' : false;

function scratchRoot(): string {
  const preferred = 'D:\\tmp-timon-tests';
  if (existsSync(preferred)) return realpathSync.native(mkdtempSync(join(preferred, 'recycle-')));
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-recycle-')));
}

test('a folder with an odd name goes to the real Recycle Bin: gone, and recorded in the bin (Wrong: deleted for good or never moved)', { skip }, async () => {
  const root = scratchRoot();
  const dir = join(root, "Ünï cöde's $HOME dir"); // french-ok: umlauts in a path are the case under test
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'hello');
  writeFileSync(join(dir, 'sub', "it's b.txt"), 'world');
  const item: TrashItem = { path: dir, kind: 'directory', bytes: 10, longestPath: join(dir, 'sub', "it's b.txt").length };
  const pre = await trashPreflight([item]);
  assert.deepEqual(pre, [{ path: dir, ok: true }], JSON.stringify(pre));
  const out = await moveToTrash([item]);
  assert.deepEqual(out, [{ path: dir, ok: true }], JSON.stringify(out));
  assert.equal(existsSync(dir), false);
});

test('a single file goes the same way', { skip }, async () => {
  const root = scratchRoot();
  const file = join(root, 'single file.txt');
  writeFileSync(file, 'x');
  const out = await moveToTrash([{ path: file, kind: 'file', bytes: 1, longestPath: file.length }]);
  assert.deepEqual(out, [{ path: file, ok: true }], JSON.stringify(out));
  assert.equal(existsSync(file), false);
});

test('what the bin cannot hold is refused and left where it is (Wrong: the shell deletes it for good)', { skip }, async () => {
  const root = scratchRoot();
  const big = join(root, 'pretend-huge');
  mkdirSync(big);
  writeFileSync(join(big, 'x.txt'), 'x');
  const huge = await moveToTrash([{ path: big, kind: 'directory', bytes: 50 * 1024 ** 4, longestPath: 60 }]);
  assert.equal(huge[0]!.ok, false);
  assert.match(huge[0]!.error ?? '', /too big for the Recycle Bin/);
  const long = await moveToTrash([{ path: big, kind: 'directory', bytes: 1, longestPath: WINDOWS_RECYCLE_MAX_PATH + 1 }]);
  assert.equal(long[0]!.ok, false);
  assert.match(long[0]!.error ?? '', /too long/);
  assert.ok(existsSync(join(big, 'x.txt')), 'refused means untouched');
});

test('the script carries no path: paths travel in the environment (Wrong: a path pasted into the command text)', () => {
  assert.doesNotMatch(WINDOWS_TRASH_SCRIPT, /D:\\|C:\\Users/);
  assert.match(WINDOWS_TRASH_SCRIPT, /\$env:TIMON_TRASH_ITEMS/);
  assert.match(WINDOWS_TRASH_SCRIPT, /SendToRecycleBin/);
  assert.doesNotMatch(WINDOWS_TRASH_SCRIPT, /Remove-Item|\.Delete\(|rmdir|\bdel\b/i);
});
