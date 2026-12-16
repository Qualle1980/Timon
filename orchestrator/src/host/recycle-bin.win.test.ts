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
import { spawn } from 'node:child_process';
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

test('three items in one call (two folders, one file) all pass the check and all move (Wrong: a list of two or more answers "no answer for this path")', { skip }, async () => {
  const root = scratchRoot();
  const a = join(root, 'multi a');
  const b = join(root, 'multi b');
  const f = join(root, 'multi c.txt');
  for (const d of [a, b]) { mkdirSync(d); writeFileSync(join(d, 'x.txt'), 'x'); }
  writeFileSync(f, 'x');
  const items: TrashItem[] = [
    { path: a, kind: 'directory', bytes: 1, longestPath: join(a, 'x.txt').length },
    { path: b, kind: 'directory', bytes: 1, longestPath: join(b, 'x.txt').length },
    { path: f, kind: 'file', bytes: 1, longestPath: f.length },
  ];
  const pre = await trashPreflight(items);
  assert.deepEqual(pre, items.map((i) => ({ path: i.path, ok: true })), JSON.stringify(pre));
  assert.ok([a, b, f].every((p) => existsSync(p)), 'the check moves nothing');
  const out = await moveToTrash(items);
  assert.deepEqual(out, items.map((i) => ({ path: i.path, ok: true })), JSON.stringify(out));
  for (const p of [a, b, f]) assert.equal(existsSync(p), false, p);
});

test('in a mixed list the refused item stays untouched while the others move (Wrong: one refusal stops the rest or takes the refused one too)', { skip }, async () => {
  const root = scratchRoot();
  const ok1 = join(root, 'mixed ok 1');
  const big = join(root, 'mixed too big');
  const ok2 = join(root, 'mixed ok 2.txt');
  mkdirSync(ok1);
  writeFileSync(join(ok1, 'x.txt'), 'x');
  mkdirSync(big);
  writeFileSync(join(big, 'x.txt'), 'x');
  writeFileSync(ok2, 'x');
  const out = await moveToTrash([
    { path: ok1, kind: 'directory', bytes: 1, longestPath: 60 },
    { path: big, kind: 'directory', bytes: 50 * 1024 ** 4, longestPath: 60 },
    { path: ok2, kind: 'file', bytes: 1, longestPath: ok2.length },
  ]);
  assert.deepEqual(out.map((o) => o.ok), [true, false, true], JSON.stringify(out));
  assert.match(out[1]!.error ?? '', /too big for the Recycle Bin/);
  assert.equal(existsSync(ok1), false);
  assert.equal(existsSync(ok2), false);
  assert.ok(existsSync(join(big, 'x.txt')), 'the refused item is untouched');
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

/** Holds `file` open without sharing for deleting, in another process, until it is killed. */
async function holdOpen(file: string): Promise<{ stop: () => void }> {
  const script = `$f = [IO.File]::Open($env:HOLD_PATH, 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 120`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HOLD_PATH: file }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the holder did not start')), 20_000);
    child.stdout.on('data', (d: Buffer) => { if (String(d).includes('held')) { clearTimeout(timer); resolve(); } });
    child.on('error', reject);
  });
  return { stop: () => { child.kill(); } };
}

test('a folder holding a locked file stays whole, is reported as still there, and ends within the time limit (Wrong: half moved, or a dialog that never ends)', { skip }, async () => {
  const root = scratchRoot();
  const dir = join(root, 'locked folder');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a-free.txt'), 'free');
  writeFileSync(join(dir, 'z-locked.txt'), 'locked');
  const holder = await holdOpen(join(dir, 'z-locked.txt'));
  try {
    const started = Date.now();
    const out = await moveToTrash([{ path: dir, kind: 'directory', bytes: 20, longestPath: dir.length + 20 }], { timeoutMs: 15_000 });
    const took = Date.now() - started;
    assert.equal(out[0]!.ok, false, JSON.stringify(out));
    assert.match(out[0]!.error ?? '', /still there/);
    assert.ok(took < 25_000, `ended within the limit plus the shell start (${took} ms)`);
    assert.ok(existsSync(dir), 'the folder is still there');
    assert.ok(existsSync(join(dir, 'a-free.txt')), 'nothing was partly removed');
    assert.ok(existsSync(join(dir, 'z-locked.txt')));
    console.log(`[locked-file] took ${took} ms, answer: ${JSON.stringify(out)}`);
  } finally {
    holder.stop();
  }
});

test('a move that outlives its time limit is stopped and the state is read from the disk (Wrong: a hung shell is waited for forever)', { skip }, async () => {
  const root = scratchRoot();
  const dir = join(root, 'slow folder');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.txt'), 'x');
  const out = await moveToTrash([{ path: dir, kind: 'directory', bytes: 1, longestPath: dir.length + 6 }], { timeoutMs: 1 });
  assert.equal(out[0]!.ok, false);
  assert.match(out[0]!.error ?? '', /took too long/);
  assert.ok(existsSync(join(dir, 'a.txt')));
});
