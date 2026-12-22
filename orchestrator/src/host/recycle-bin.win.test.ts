/**
 * The Recycle Bin on a real Windows: a throw-away folder made here goes into the real bin, is
 * gone afterwards, and the script found its record in the bin (the `$I` file) before saying so.
 * Skipped off Windows. Nothing but the folders this file creates is ever named, and at the end
 * the file takes out of the bin again exactly what it put there: the entries whose recorded
 * path lies in one of its own folders.
 *
 * Two things this machine cannot show are played by changing the script on its way to the real
 * PowerShell: a drive where the account has no bin (the folder of the bin is looked for where
 * none is), and an item whose record never appears. Everything else in those runs is the real
 * script, the real shell and the real bin.
 *
 * `TIMON_TEST_RECYCLE_ROOT` names a folder to work in, to try the bin of another drive.
 *
 * `npm test -- src/host/recycle-bin.win.test.ts`
 */
import '../test-home.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { moveToTrash, trashPreflight, WINDOWS_RECYCLE_MAX_PATH, WINDOWS_TRASH_SCRIPT, type TrashDeps, type TrashItem } from './recycle-bin.js';

const skip = process.platform !== 'win32' ? 'Windows only' : false;

/** Every scratch folder this file made. */
const roots: string[] = [];

function scratchRoot(): string {
  const chosen = process.env.TIMON_TEST_RECYCLE_ROOT;
  const preferred = 'D:\\tmp-timon-tests';
  const base = chosen && existsSync(chosen) ? chosen : existsSync(preferred) ? preferred : tmpdir();
  const root = realpathSync.native(mkdtempSync(join(base, base === tmpdir() ? 'timon-recycle-' : 'recycle-')));
  roots.push(root);
  return root;
}

type BinEntry = { record: string; content: string; original: string };

/** The entries of the real bin whose recorded path lies in one of this file's own scratch folders. */
function ownBinEntries(): BinEntry[] {
  const out: BinEntry[] = [];
  const inOwnRoot = (path: string): boolean => roots.some((root) => path.toLowerCase().startsWith(`${root.toLowerCase()}\\`));
  for (const drive of new Set(roots.map((root) => parse(root).root))) {
    const bin = join(drive, '$Recycle.Bin');
    let accounts: string[] = [];
    try { accounts = readdirSync(bin); } catch { continue; }
    for (const account of accounts) {
      let names: string[] = [];
      // Another account's folder cannot be read: nothing of ours is in it.
      try { names = readdirSync(join(bin, account)); } catch { continue; }
      for (const name of names) {
        if (!name.startsWith('$I')) continue;
        const record = join(bin, account, name);
        let original: string;
        try {
          const bytes = readFileSync(record);
          original = (bytes.readBigInt64LE(0) === 2n
            ? bytes.toString('utf16le', 28, 28 + bytes.readInt32LE(24) * 2)
            : bytes.toString('utf16le', 24)).replace(/\0+$/, '');
        } catch { continue; }
        if (inOwnRoot(original)) out.push({ record, content: join(bin, account, `$R${name.slice(2)}`), original });
      }
    }
  }
  return out;
}

after(() => {
  for (const entry of ownBinEntries()) {
    rmSync(entry.content, { recursive: true, force: true, maxRetries: 3 });
    rmSync(entry.record, { force: true });
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

/** The real PowerShell, with the script changed on its way: the change must apply, or the test would prove nothing. */
function withScript(change: (script: string) => string): NonNullable<TrashDeps['execFile']> {
  const changed = ((file: string, args: string[], options: object, callback: (...answer: unknown[]) => void) => {
    const at = args.indexOf('-EncodedCommand') + 1;
    const script = Buffer.from(args[at]!, 'base64').toString('utf16le');
    const next = change(script);
    assert.notEqual(next, script, 'the change to the script did not apply');
    const sent = [...args];
    sent[at] = Buffer.from(next, 'utf16le').toString('base64');
    return (execFile as unknown as (...call: unknown[]) => unknown)(file, sent, options, callback);
  }) as unknown;
  return changed as NonNullable<TrashDeps['execFile']>;
}

/** Plays a drive where the account has no bin: its folder is looked for where there is none. */
const noBin = (script: string): string => script.split("'$Recycle.Bin\\'").join("'timon-test-no-such-bin\\'");

/** Plays an item whose record never appears in the bin: the lookup answers "none" for the path in `TIMON_TEST_LOSE`. */
const loseRecord = (script: string): string => script.replace(
  /function (?:Find|Test)-BinRecord\(\$path, \$since\) \{/,
  (header) => `${header}\n  if ($path -ieq $env:TIMON_TEST_LOSE) { return $null }`,
);

const fileItem = (path: string, bytes = 1): TrashItem => ({ path, kind: 'file', bytes, longestPath: path.length });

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
  const out = await moveToTrash([fileItem(file)]);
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
  assert.equal(out[1]!.noBin, undefined, 'too big is about this item, not about the drive');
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

test('a drive where this account has no Recycle Bin is refused before the card and at the move, and the item stays (Wrong: the shell deletes for good and the check only notices afterwards)', { skip }, async () => {
  const root = scratchRoot();
  const file = join(root, 'keep me.txt');
  const dir = join(root, 'keep this folder');
  writeFileSync(file, 'precious');
  mkdirSync(dir);
  writeFileSync(join(dir, 'inside.txt'), 'precious too');
  const items: TrashItem[] = [fileItem(file, 8), { path: dir, kind: 'directory', bytes: 12, longestPath: join(dir, 'inside.txt').length }];
  const deps = { execFile: withScript(noBin) };
  const pre = await trashPreflight(items, deps);
  assert.deepEqual(pre.map((o) => [o.ok, o.noBin]), [[false, true], [false, true]], JSON.stringify(pre));
  assert.match(pre[0]!.error ?? '', /no working Recycle Bin for this account/);
  const out = await moveToTrash(items, deps);
  assert.deepEqual(out.map((o) => [o.ok, o.noBin, o.lost]), [[false, true, undefined], [false, true, undefined]], JSON.stringify(out));
  assert.match(out[0]!.error ?? '', /no working Recycle Bin for this account/);
  assert.equal(readFileSync(file, 'utf8'), 'precious');
  assert.equal(readFileSync(join(dir, 'inside.txt'), 'utf8'), 'precious too');
  assert.deepEqual(readdirSync(root).sort(), ['keep me.txt', 'keep this folder'], 'nothing else is left next to the items');
});

test('a path that vanishes without a record is reported as lost and nothing more is moved on that drive (Wrong: the loss is a line of text and the next items follow it)', { skip }, async () => {
  const root = scratchRoot();
  const gone = join(root, 'vanishes.txt');
  const next = join(root, 'next.txt');
  const dir = join(root, 'next folder');
  writeFileSync(gone, 'x');
  writeFileSync(next, 'still needed');
  mkdirSync(dir);
  writeFileSync(join(dir, 'x.txt'), 'still needed');
  const out = await moveToTrash(
    [fileItem(gone), fileItem(next, 12), { path: dir, kind: 'directory', bytes: 12, longestPath: join(dir, 'x.txt').length }],
    { execFile: withScript(loseRecord), env: { ...process.env, TIMON_TEST_LOSE: gone } },
  );
  assert.equal(out[0]!.ok, false, JSON.stringify(out));
  assert.equal(out[0]!.lost, true, JSON.stringify(out));
  assert.match(out[0]!.error ?? '', /holds no record of it/);
  assert.deepEqual(out.slice(1).map((o) => [o.ok, o.stopped, o.lost]), [[false, true, undefined], [false, true, undefined]], JSON.stringify(out));
  assert.equal(readFileSync(next, 'utf8'), 'still needed');
  assert.equal(readFileSync(join(dir, 'x.txt'), 'utf8'), 'still needed');
});

test('the proof leaves nothing behind and takes nothing else out of the bin (Wrong: test files pile up, or their cleanup removes another entry)', { skip }, async () => {
  const root = scratchRoot();
  const first = join(root, 'first.txt');
  const second = join(root, 'second.txt');
  writeFileSync(first, 'one');
  writeFileSync(second, 'two');
  assert.deepEqual(await moveToTrash([fileItem(first, 3)]), [{ path: first, ok: true }]);
  // The second run proves the bin again and cleans up after itself, with the first entry lying in the bin.
  assert.deepEqual(await moveToTrash([fileItem(second, 3)]), [{ path: second, ok: true }]);
  const mine = ownBinEntries().filter((e) => e.original.toLowerCase().startsWith(`${root.toLowerCase()}\\`));
  console.log(`[bin-entries] ${mine.map((e) => `${e.record} holds ${e.original}`).join('; ')}`);
  assert.deepEqual(mine.map((e) => e.original).sort(), [first, second].sort(), 'the two items are in the bin and no test file of the proof is');
  for (const entry of mine) assert.ok(statSync(entry.content).size > 0, `the content of ${entry.original} is still in the bin`);
  assert.deepEqual(readdirSync(root), [], 'no test file is left next to the items');
});

/** A folder on a real drive where this account has no Recycle Bin (it may not write to the root of the drive). */
const noBinDir = process.env.TIMON_TEST_NO_BIN_DIR;

test('on a real drive where this account has no Recycle Bin, an empty file made here is refused before the card and at the move, and is still there (Wrong: Windows deletes it for good)', { skip: skip || (noBinDir ? false : 'set TIMON_TEST_NO_BIN_DIR to a folder on such a drive') }, async () => {
  const file = join(noBinDir!, `timon-no-bin-proof-${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(file, '', { flag: 'wx' });
  try {
    const pre = await trashPreflight([fileItem(file, 0)]);
    assert.deepEqual([pre[0]!.ok, pre[0]!.noBin], [false, true], JSON.stringify(pre));
    assert.match(pre[0]!.error ?? '', /no working Recycle Bin for this account/);
    assert.ok(existsSync(file), 'the check leaves the file where it is');
    const out = await moveToTrash([fileItem(file, 0)]);
    assert.deepEqual([out[0]!.ok, out[0]!.noBin, out[0]!.lost], [false, true, undefined], JSON.stringify(out));
    assert.ok(existsSync(file), 'the file is still there after the refused move');
    assert.deepEqual(readdirSync(noBinDir!).filter((name) => name.startsWith('timon-bin-probe-')), [], 'the proof left no test file behind');
    console.log(`[no-bin-drive] ${file}: check ${JSON.stringify(pre)}; move ${JSON.stringify(out)}; still there: ${existsSync(file)}`);
  } finally {
    rmSync(file, { force: true });
  }
});

test('the check before a card leaves no trace where the account has a bin on the drive (Wrong: every look at a card writes a file next to the item)', { skip }, async () => {
  const root = scratchRoot();
  const file = join(root, 'only looked at.txt');
  writeFileSync(file, 'x');
  // Make sure this account's bin folder exists on the drive: one real move creates it.
  const first = join(root, 'first.txt');
  writeFileSync(first, 'x');
  await moveToTrash([fileItem(first)]);
  const before = statSync(root).mtimeMs;
  const pre = await trashPreflight([fileItem(file)]);
  assert.deepEqual(pre, [{ path: file, ok: true }], JSON.stringify(pre));
  assert.equal(statSync(root).mtimeMs, before, 'nothing was created in the folder, not even for a moment');
});

test('the script carries no path: paths travel in the environment (Wrong: a path pasted into the command text)', () => {
  assert.doesNotMatch(WINDOWS_TRASH_SCRIPT, /D:\\|C:\\Users/);
  assert.match(WINDOWS_TRASH_SCRIPT, /\$env:TIMON_TRASH_ITEMS/);
});

test('the script deletes nothing for good but its own empty test file (Wrong: a delete that is not a move to the bin reaches an item)', () => {
  assert.doesNotMatch(WINDOWS_TRASH_SCRIPT, /Remove-Item|\.Delete\(|rmdir|\bdel\b|Move-Item|::Move\(|\.MoveTo\(/i);
  const lines = WINDOWS_TRASH_SCRIPT.split('\n');
  const start = lines.findIndex((line) => line.startsWith('function Remove-BinProbe('));
  const end = lines.findIndex((line, i) => i > start && line === '}');
  assert.ok(start > 0 && end > start, 'the cleanup of the test file is one function');
  let moves = 0;
  lines.forEach((line, i) => {
    if (!/Delete\w*\(/.test(line)) return;
    if (i > start && i < end) { assert.match(line, /\[IO\.File\]::Delete\(/, line); return; }
    assert.match(line, /::Delete(File|Directory)\(\$(probe|path), 'OnlyErrorDialogs', 'SendToRecycleBin'\)/, `line ${i + 1} deletes without the bin: ${line}`);
    moves += 1;
  });
  assert.equal(moves, 3, 'the test file, a folder, a file: three moves to the bin and no other');
  // The cleanup takes an empty file only: each of its deletes sits behind a length check.
  const cleanup = lines.slice(start, end).join('\n');
  assert.equal(cleanup.match(/\[IO\.File\]::Delete\(/g)?.length, 3);
  assert.match(cleanup, /\$own\.Exists -and \$own\.Length -eq 0\) \{ \[IO\.File\]::Delete\(\$own\.FullName\) \}/);
  assert.match(cleanup, /if \(-not \$kept\.Exists -or \$kept\.Length -ne 0\) \{ return \}\n\s+\[IO\.File\]::Delete\(\$kept\.FullName\)\n\s+\[IO\.File\]::Delete\(\(Join-Path \$dir \$record\)\)/);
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
    assert.equal(out[0]!.lost, undefined, 'a folder that is still there is not lost');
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
  assert.equal(out[0]!.lost, undefined);
  assert.ok(existsSync(join(dir, 'a.txt')));
});
