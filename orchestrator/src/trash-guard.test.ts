/**
 * The one door to the trash: what the disk shows decides, a loss stops the drive for every
 * caller and reaches the person, and no other file hands a path to the trash.
 *
 * `npm test -- src/trash-guard.test.ts`
 */
import './test-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbApi } from './db.js';
import { nodeDisk, type DiskApi, type PathSnapshot } from './path-delete-rules.js';
import type { TrashFn, TrashOutcome } from './host/recycle-bin.js';
import { driveOf, moveToTrashChecked, resetTrashGuardForTest, trashPreflightChecked, trashStoppedOn } from './trash-guard.js';

const ROOT = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-trash-guard-')));

beforeEach(() => resetTrashGuardForTest());

function file(name: string): PathSnapshot {
  const path = join(ROOT, `${name}-${Math.random().toString(36).slice(2, 8)}.txt`);
  writeFileSync(path, 'x');
  return { path, name, kind: 'file', files: 1, dirs: 0, bytes: 1, empty: false, longestPath: path.length, identity: name };
}

function folder(name: string, files: number): PathSnapshot {
  const path = join(ROOT, `${name}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(path);
  for (let i = 0; i < files; i++) writeFileSync(join(path, `f${i}.txt`), 'x');
  return { path, name, kind: 'directory', files, dirs: 0, bytes: files, empty: files === 0, longestPath: path.length + 8, identity: name };
}

/** A trash that answers what the test says, after doing to the disk what the test says. */
function trashThat(act: (path: string) => TrashOutcome, calls: string[][] = []): TrashFn {
  return async (items) => {
    calls.push(items.map((i) => i.path));
    return items.map((i) => act(i.path));
  };
}

const alerts = () => dbApi.listNotifications({ limit: 200 }).filter((n) => n.source === 'trash');
/** The alerts raised since `seen` was taken. */
const known = (): Set<string> => new Set(alerts().map((n) => n.id));
const raisedSince = (seen: Set<string>) => alerts().filter((n) => !seen.has(n.id));
const audited = (path: string) => dbApi.listAuditLog(500).filter((row) => row.action === 'trash.lost' && row.target === path).length;

test('a path that is gone with the trash confirming it is trashed, and nobody is alarmed', async () => {
  const seen = known();
  const a = file('fine');
  const out = await moveToTrashChecked([a], { disk: nodeDisk, trash: trashThat((path) => { rmSync(path); return { path, ok: true }; }) });
  assert.deepEqual(out, [{ path: a.path, outcome: 'trashed' }]);
  assert.equal(raisedSince(seen).length, 0);
  assert.equal(trashStoppedOn(a.path), null);
});

test('a path that is gone without the trash confirming it is lost: the drive is stopped for every later call and the person gets an urgent alert with the path (Wrong: a line of text nobody reads, and the next move follows)', async () => {
  const seen = known();
  const gone = file('gone');
  const next = file('next');
  const calls: string[][] = [];
  const trash = trashThat((path) => { rmSync(path); return { path, ok: false, error: 'the path is gone but the Recycle Bin holds no record of it: it may have been deleted for good' }; }, calls);
  const first = await moveToTrashChecked([gone], { disk: nodeDisk, trash });
  assert.equal(first[0]!.outcome, 'lost');
  assert.match(first[0]!.detail ?? '', /holds no record of it/);

  const raised = raisedSince(seen);
  assert.equal(raised.length, 1, 'one alert');
  const alert = raised[0]!;
  assert.equal(alert.type, 'alert');
  assert.equal(alert.urgent, 1);
  assert.ok(alert.title.includes(driveOf(gone.path)));
  assert.ok(alert.body?.includes(gone.path), 'the alert names the path');
  const message = JSON.parse(alert.message_code ?? '{}') as { code?: string; params?: Record<string, unknown> };
  assert.equal(message.code, 'trash_lost');
  assert.deepEqual(Object.keys(message.params ?? {}).sort(), ['count', 'drive', 'more', 'paths']);
  assert.equal(message.params?.count, 1);
  assert.equal(message.params?.more, 0);
  assert.equal(message.params?.paths, gone.path);
  assert.equal(audited(gone.path), 1);

  // The drive is stopped: the next item never reaches the trash, and a card for it is refused.
  const second = await moveToTrashChecked([next], { disk: nodeDisk, trash });
  assert.deepEqual(calls, [[gone.path]], 'the trash was not called again');
  assert.equal(second[0]!.outcome, 'failed');
  assert.equal(second[0]!.noBin, true);
  assert.match(second[0]!.detail ?? '', /moves nothing more on that drive until it is restarted/);
  assert.ok(second[0]!.detail?.includes(gone.path));
  assert.equal(readFileSync(next.path, 'utf8'), 'x');
  let asked = 0;
  const pre = await trashPreflightChecked([{ path: next.path, kind: 'file', bytes: 1, longestPath: next.path.length }], async (items) => { asked++; return items.map((i) => ({ path: i.path, ok: true })); });
  assert.equal(asked, 0);
  assert.deepEqual([pre[0]!.ok, pre[0]!.noBin], [false, true]);
  assert.equal(raisedSince(seen).length, 1, 'a refusal on a stopped drive raises no second alert');
});

test('several losses in one call make one alert that lists them all', async () => {
  const seen = known();
  const a = file('a');
  const b = file('b');
  const out = await moveToTrashChecked([a, b], { disk: nodeDisk, trash: trashThat((path) => { rmSync(path); return { path, ok: false, lost: true, error: 'gone' }; }) });
  assert.deepEqual(out.map((o) => o.outcome), ['lost', 'lost']);
  const raised = raisedSince(seen);
  assert.equal(raised.length, 1);
  assert.ok(raised[0]!.body?.includes(a.path) && raised[0]!.body?.includes(b.path));
  assert.equal((JSON.parse(raised[0]!.message_code ?? '{}') as { params: { count: number } }).params.count, 2);
});

test('a trash that reports success and leaves the path is a failure, never a loss or a success', async () => {
  const seen = known();
  const a = file('lie');
  const out = await moveToTrashChecked([a], { disk: nodeDisk, trash: trashThat((path) => ({ path, ok: true })) });
  assert.equal(out[0]!.outcome, 'failed');
  assert.match(out[0]!.detail ?? '', /still there/);
  assert.equal(raisedSince(seen).length, 0);
  assert.equal(trashStoppedOn(a.path), null);
});

test('a refusal leaves the path and is passed on with its reason; a refusal for the whole drive says so', async () => {
  const a = file('refused');
  const b = file('no-bin');
  const out = await moveToTrashChecked([a, b], {
    disk: nodeDisk,
    trash: trashThat((path) => path === a.path
      ? { path, ok: false, error: 'too big for the Recycle Bin of this drive' }
      : { path, ok: false, noBin: true, error: 'this drive has no working Recycle Bin for this account: Windows would delete for good' }),
  });
  assert.deepEqual(out, [
    { path: a.path, outcome: 'failed', detail: 'too big for the Recycle Bin of this drive' },
    { path: b.path, outcome: 'failed', detail: 'this drive has no working Recycle Bin for this account: Windows would delete for good', noBin: true },
  ]);
  assert.equal(trashStoppedOn(a.path), null, 'a refusal stops nothing: nothing was lost');
});

test('a folder that stayed but holds less than before lost a part of itself (Wrong: "failed, still there" hides what is missing)', async () => {
  const dir = folder('partly', 4);
  const out = await moveToTrashChecked([dir], {
    disk: nodeDisk,
    trash: trashThat((path) => { rmSync(join(path, 'f0.txt')); rmSync(join(path, 'f1.txt')); return { path, ok: false, error: 'a file inside is in use (it is still there)' }; }),
  });
  assert.equal(out[0]!.outcome, 'lost');
  assert.match(out[0]!.detail ?? '', /part of it is gone: 2 of its 4 entries are missing/);
  assert.notEqual(trashStoppedOn(dir.path), null);
});

test('a folder that stayed whole after a failed move is a plain failure', async () => {
  const dir = folder('whole', 3);
  const out = await moveToTrashChecked([dir], { disk: nodeDisk, trash: trashThat((path) => ({ path, ok: false, error: 'a file inside is in use (it is still there)' })) });
  assert.deepEqual(out, [{ path: dir.path, outcome: 'failed', detail: 'a file inside is in use (it is still there)' }]);
});

test('a path someone else removed before its turn is not Timon\'s loss', async () => {
  const seen = known();
  const a = file('taken');
  const out = await moveToTrashChecked([a], { disk: nodeDisk, trash: trashThat((path) => { rmSync(path); return { path, ok: false, missing: true, error: 'it is no longer there: nothing was moved' }; }) });
  assert.deepEqual(out, [{ path: a.path, outcome: 'failed', detail: 'it is no longer there: nothing was moved' }]);
  assert.equal(raisedSince(seen).length, 0);
});

test('a trash that throws leaves everything in place and is a failure', async () => {
  const a = file('throws');
  const out = await moveToTrashChecked([a], { disk: nodeDisk, trash: async () => { throw new Error('boom'); } });
  assert.equal(out[0]!.outcome, 'failed');
  assert.match(out[0]!.detail ?? '', /unexpected error/);
});

test('a preflight that gives no answer for an item refuses it (Wrong: silence counts as a yes)', async () => {
  const pre = await trashPreflightChecked([{ path: join(ROOT, 'x.txt'), kind: 'file', bytes: 1, longestPath: 10 }], async () => []);
  assert.equal(pre.length, 1);
  assert.equal(pre[0]!.ok, false);
  assert.match(pre[0]!.error ?? '', /gave no answer/);
});

/** A Windows disk made of a list of paths, to try drive letters on any machine. */
function windowsDisk(paths: Set<string>, deadRoots: string[] = []): DiskApi {
  const lstat = (path: string): Stats => {
    if (deadRoots.some((root) => path.toUpperCase().startsWith(root))) throw Object.assign(new Error('the device is not ready'), { code: 'ENOENT' });
    if (/^[A-Za-z]:\\$/.test(path) || paths.has(path)) return { isDirectory: () => /^[A-Za-z]:\\$/.test(path), isSymbolicLink: () => false, isFile: () => true } as Stats;
    throw Object.assign(new Error('not found'), { code: 'ENOENT' });
  };
  return { lstat, stat: lstat, realpath: (p) => p, readdir: () => [], now: () => 0 };
}
const winFile = (path: string): PathSnapshot => ({ path, name: 'x', kind: 'file', files: 1, dirs: 0, bytes: 1, empty: false, longestPath: path.length, identity: path });

test('the stop holds for the drive of the loss and no other (Wrong: one bad drive stops the whole machine, or the stop misses a path written in small letters)', async () => {
  const paths = new Set(['E:\\work\\tmp\\a.txt', 'e:\\work\\tmp\\b.txt', 'C:\\scratch\\c.txt']);
  const disk = windowsDisk(paths);
  const calls: string[][] = [];
  const trash = trashThat((path) => { paths.delete(path); return path.toUpperCase().startsWith('E:') ? { path, ok: false, lost: true, error: 'gone' } : { path, ok: true }; }, calls);
  const first = await moveToTrashChecked([winFile('E:\\work\\tmp\\a.txt')], { disk, trash }, 'win32');
  assert.equal(first[0]!.outcome, 'lost');
  const second = await moveToTrashChecked([winFile('e:\\work\\tmp\\b.txt'), winFile('C:\\scratch\\c.txt')], { disk, trash }, 'win32');
  assert.deepEqual(second.map((r) => [r.outcome, r.noBin]), [['failed', true], ['trashed', undefined]]);
  assert.deepEqual(calls, [['E:\\work\\tmp\\a.txt'], ['C:\\scratch\\c.txt']], 'the stopped drive never reached the trash again');
  assert.ok(paths.has('e:\\work\\tmp\\b.txt'));
});

test('a path that only gives an error after an unconfirmed move is lost, not a quiet failure (Wrong: a file deleted under an open handle reads as "failed, cannot be read")', async () => {
  const seen = known();
  const path = 'C:\\scratch\\held-open.txt';
  const base = windowsDisk(new Set([path]));
  let moved = false;
  // Windows answers "no access" for a file that is being deleted while a program still holds it.
  const disk: DiskApi = { ...base, lstat: (p) => { if (moved && p === path) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); return base.lstat(p); } };
  const trash: TrashFn = async (items) => { moved = true; return items.map((i) => ({ path: i.path, ok: false, error: 'the path is still there after the move' })); };
  const out = await moveToTrashChecked([winFile(path)], { disk, trash }, 'win32');
  assert.equal(out[0]!.outcome, 'lost');
  assert.match(out[0]!.detail ?? '', /cannot be read any more/);
  assert.equal(raisedSince(seen).length, 1);
  // The same error on a path the trash confirmed, or never touched, alarms nobody.
  resetTrashGuardForTest();
  moved = false;
  const confirmed = await moveToTrashChecked([winFile(path)], { disk, trash: async (items) => { moved = true; return items.map((i) => ({ path: i.path, ok: true })); } }, 'win32');
  assert.equal(confirmed[0]!.outcome, 'failed');
  moved = false;
  const refused = await moveToTrashChecked([winFile(path)], { disk, trash: async (items) => { moved = true; return items.map((i) => ({ path: i.path, ok: false, noBin: true as const, error: 'no bin' })); } }, 'win32');
  assert.deepEqual([refused[0]!.outcome, refused[0]!.noBin], ['failed', true]);
  assert.equal(raisedSince(seen).length, 1, 'no second alert');
});

test('a drive that stopped answering is out of sight, not lost (Wrong: an unplugged disk raises the alarm)', async () => {
  const seen = known();
  const paths = new Set(['F:\\data\\a.txt']);
  const out = await moveToTrashChecked([winFile('F:\\data\\a.txt')], { disk: windowsDisk(paths, ['F:']), trash: trashThat((path) => ({ path, ok: false, error: 'the drive is not ready' })) }, 'win32');
  assert.equal(out[0]!.outcome, 'failed');
  assert.match(out[0]!.detail ?? '', /the drive does not answer now/);
  assert.equal(raisedSince(seen).length, 0);
  assert.equal(trashStoppedOn('F:\\data\\a.txt', 'win32'), null);
});

test('the drive is named as the person knows it', () => {
  assert.equal(driveOf('e:\\work\\tmp\\x', 'win32'), 'E:');
  assert.equal(driveOf('\\\\server\\share\\x', 'win32'), '\\\\SERVER\\SHARE');
  assert.equal(driveOf('/home/pat/x', 'linux'), '/');
});

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) { if (name !== 'node_modules') out.push(...sources(path)); }
    else if (/\.(ts|mjs)$/.test(name) && !/\.test\.(ts|mjs)$/.test(name)) out.push(path);
  }
  return out;
}

test('no other file hands a path to the trash (Wrong: a new caller moves things past the checks of this door)', () => {
  const src = dirname(fileURLToPath(import.meta.url));
  const hits: string[] = [];
  for (const path of [...sources(src), ...sources(join(src, '..', 'bin'))]) {
    const rel = relative(src, path).split(sep).join('/');
    const text = readFileSync(path, 'utf8');
    text.split('\n').forEach((line, i) => {
      if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
      // The move itself: only this door calls the injected trash, only the default wiring names the host's.
      if (/\.trash\(/.test(line) && rel !== 'trash-guard.ts') hits.push(`${rel}:${i + 1} calls the trash`);
      if (/\.preflight\(/.test(line)) hits.push(`${rel}:${i + 1} asks the trash without this door`);
      if (/\b(moveToTrash|trashPreflight)\(/.test(line) && rel !== 'host/recycle-bin.ts' && !(rel === 'general-path-delete.ts' && /^\s*(trash|preflight): \(items\) => (moveToTrash|trashPreflight)\(items\),$/.test(line))) {
        hits.push(`${rel}:${i + 1} calls the host's trash`);
      }
    });
  }
  assert.deepEqual(hits, []);
});
