/**
 * What the General may never ask to delete (`path-delete-rules.ts`). Each test names the wrong
 * variant it catches. The Windows rules run on any machine (pure strings); the disk checks run
 * on a temporary folder.
 *
 * `npm test -- src/path-delete-rules.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  changedSince, inspectPath, nodeDisk, parseProtectedPaths, protectionRefusal, syntaxRefusal, type DiskApi, type PathSnapshot, type ProtectionContext,
} from './path-delete-rules.js';

const WIN: ProtectionContext = {
  platform: 'win32',
  env: {
    SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData',
    USERPROFILE: 'C:\\Users\\Pat', APPDATA: 'C:\\Users\\Pat\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\Pat\\AppData\\Local',
  },
  home: 'C:\\Users\\Pat',
  timonHome: 'C:\\Users\\Pat\\.timon',
  installDirs: ['C:\\Apps\\timon'],
  projectRoots: ['D:\\Work\\shop'],
  workDirs: ['D:\\Work\\running'],
  configured: ['D:\\Keep'],
};

test('syntax: roots, UNC, device, relative, streams and wildcards are refused (Wrong: a path of any shape is passed on)', () => {
  const bad = ['', 'D:\\', 'D:/', 'D:', 'D:foo', '\\\\server\\share\\x', '\\\\?\\D:\\x', '//server/x', 'foo\\bar', '.\\x', 'D:\\a:stream', 'D:\\a\\*', 'D:\\a\\?.txt',
    'D:\\a\\b.', 'D:\\a\\b ', 'D:\\CON', 'D:\\x\\nul.txt', 'D:\\a\\<b>', 'D:\\a\u0000b'];
  for (const raw of bad) assert.notEqual(syntaxRefusal(raw, 'win32'), null, JSON.stringify(raw));
  for (const raw of ['D:\\a', 'd:/a/b c', "D:\\Dëlta's $HOME\\ü"]) assert.equal(syntaxRefusal(raw, 'win32'), null, raw); // french-ok: umlauts in a path are the case under test
  assert.notEqual(syntaxRefusal('/', 'linux'), null);
  assert.notEqual(syntaxRefusal('rel/path', 'linux'), null);
  assert.equal(syntaxRefusal('/srv/x y', 'linux'), null);
});

test('protection: system, profile, AppData, Timon home and install, with case, `..` and 8.3-free spelling (Wrong: a different spelling slips through)', () => {
  const refused = [
    'C:\\Windows', 'c:\\WINDOWS\\System32', 'C:\\Program Files', 'C:\\Program Files\\App', 'C:\\ProgramData', 'D:\\$Recycle.Bin', 'D:\\System Volume Information\\x',
    'C:\\Users', 'C:\\Users\\Pat', 'C:\\USERS\\pat\\Desktop', 'C:\\Users\\Pat\\Documents', 'C:\\Users\\Pat\\Downloads', 'C:\\Users\\Pat\\AppData', 'C:\\Users\\Pat\\AppData\\Local\\Temp\\x',
    'C:\\Users\\Other', 'C:\\Users\\Other\\Desktop', 'C:\\Users\\Other\\AppData\\Roaming\\y',
    'C:\\Users\\Pat\\.timon', 'C:\\Users\\Pat\\.timon\\agents', 'C:\\Apps\\timon', 'C:\\Apps\\timon\\orchestrator',
    'D:\\Keep', 'D:\\Keep\\inside', 'D:\\Work\\running', 'D:\\Work\\running\\sub',
  ];
  for (const p of refused) assert.notEqual(protectionRefusal(p, WIN), null, p);
  // A folder that holds something protected.
  for (const p of ['C:\\Apps', 'C:\\Users\\Pat\\.', 'D:\\Work', 'C:\\']) assert.notEqual(protectionRefusal(p, WIN), null, p);
  // Inside the standard folders, and a plain folder under a drive root, are fine.
  for (const p of ['C:\\Users\\Pat\\Documents\\old stuff', 'C:\\Users\\Pat\\Desktop\\x.txt', 'D:\\Garantien-old', 'D:\\Work\\shop\\node_modules', 'D:\\Keeper']) {
    assert.equal(protectionRefusal(p, WIN), null, p);
  }
});

test('protection: a registered project and a folder that holds one are refused (Wrong: deleting D:\\Work takes the project with it)', () => {
  assert.match(protectionRefusal('D:\\Work\\shop', WIN) ?? '', /registered/);
  assert.match(protectionRefusal('D:\\Work', WIN) ?? '', /holds/);
});

test('protection on Linux and macOS: system, home and its standard folders (Wrong: only Windows is guarded)', () => {
  const ctx: ProtectionContext = {
    platform: 'linux', env: {}, home: '/home/pat', timonHome: '/home/pat/.timon', installDirs: ['/opt/timon'], projectRoots: [], workDirs: [], configured: [],
  };
  for (const p of ['/usr', '/etc/x', '/home', '/home/pat', '/home/pat/Documents', '/home/pat/.ssh/keys', '/home/pat/.timon', '/opt/timon/bin', '/opt', '/']) {
    assert.notEqual(protectionRefusal(p, ctx), null, p);
  }
  for (const p of ['/home/pat/Documents/old', '/srv/data', '/data/x']) assert.equal(protectionRefusal(p, ctx), null, p);
  assert.deepEqual(parseProtectedPaths('D:\\a; D:\\b\r\n\n /c '), ['D:\\a', 'D:\\b', '/c']);
});

// A disk case: a temporary folder, the machine's own path rules, nothing of the real profile.
const ROOT = mkdtempSync(join(tmpdir(), 'timon-path-delete-rules-'));
const HERE = (over: Partial<ProtectionContext> = {}): ProtectionContext => ({
  platform: process.platform, env: {}, home: join(ROOT, 'users', 'pat'), timonHome: join(ROOT, 'timon-home'), installDirs: [], projectRoots: [], workDirs: [], configured: [], ...over,
});

test('inspect: a folder is counted, a missing path and a relative one are refused', () => {
  const dir = join(ROOT, 'data');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'hello');
  writeFileSync(join(dir, 'sub', 'b.txt'), 'world!');
  const r = inspectPath(dir, HERE());
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.snapshot.kind, 'directory');
    assert.equal(r.snapshot.files, 2);
    assert.equal(r.snapshot.dirs, 1);
    assert.equal(r.snapshot.bytes, 11);
    assert.equal(r.snapshot.empty, false);
  }
  assert.equal(inspectPath(join(ROOT, 'nope'), HERE()).ok, false);
  assert.equal(inspectPath('data', HERE()).ok, false);
  const empty = join(ROOT, 'empty');
  mkdirSync(empty);
  const e = inspectPath(empty, HERE());
  assert.ok(e.ok && e.snapshot.empty);
});

test('inspect: a path with spaces, umlauts, an apostrophe and a dollar sign is handled as the name it is (Wrong: shell-quoting eats it)', () => {
  const odd = join(ROOT, "Ünï cöde's $HOME dir"); // french-ok: umlauts in a path are the case under test
  mkdirSync(odd);
  writeFileSync(join(odd, "it's $x.txt"), 'x');
  const r = inspectPath(odd, HERE());
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.snapshot.files, 1);
});

test('inspect: a git repository, a registered project, a mission folder and a link are refused (Wrong: a repo or a link is followed and deleted)', () => {
  const repo = join(ROOT, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  assert.match((inspectPath(repo, HERE()) as { reason: string }).reason, /git repository/);
  const holder = join(ROOT, 'holder');
  mkdirSync(join(holder, 'inner', '.git'), { recursive: true });
  assert.match((inspectPath(holder, HERE()) as { reason: string }).reason, /git repository/);
  const proj = join(ROOT, 'proj');
  mkdirSync(proj);
  assert.equal(inspectPath(proj, HERE({ projectRoots: [proj] })).ok, false);
  assert.equal(inspectPath(ROOT, HERE({ projectRoots: [proj] })).ok, false, 'the folder that holds a project');
  const busy = join(ROOT, 'busy');
  mkdirSync(join(busy, 'deep'), { recursive: true });
  assert.equal(inspectPath(join(busy, 'deep'), HERE({ workDirs: [busy] })).ok, false, 'inside a running mission folder');
  const target = join(ROOT, 'target');
  mkdirSync(target);
  const link = join(ROOT, 'link');
  symlinkSync(target, link, 'junction');
  assert.match((inspectPath(link, HERE()) as { reason: string }).reason, /link or junction/);
  const withLink = join(ROOT, 'with-link');
  mkdirSync(withLink);
  symlinkSync(target, join(withLink, 'l'), 'junction');
  assert.match((inspectPath(withLink, HERE()) as { reason: string }).reason, /holds a link/);
  // A parent that is a junction resolves to its target, and the target is what is checked.
  mkdirSync(join(target, 'child'));
  const viaLink = inspectPath(join(link, 'child'), HERE({ configured: [target] }));
  assert.equal(viaLink.ok, false);
});

test('inspect: a folder too big to count whole is refused, never carded with a lower bound (Wrong: size, long paths and repositories stay unchecked)', () => {
  const big = join(ROOT, 'big');
  mkdirSync(big);
  for (let i = 0; i < 12; i++) writeFileSync(join(big, `f${i}.txt`), 'x');
  const r = inspectPath(big, HERE(), undefined, { maxEntries: 5, maxMs: 4000 });
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /too many files to check safely/);
  // The time limit refuses the same way.
  let t = 0;
  const slow = inspectPath(big, HERE(), { ...nodeDisk, now: () => (t += 5000) });
  assert.equal(slow.ok, false);
  // Within the limit it passes.
  assert.ok(inspectPath(big, HERE(), undefined, { maxEntries: 50, maxMs: 4000 }).ok);
});

test('inspect: an entry that cannot be read refuses the folder; one that vanished is skipped (Wrong: a hidden link or repository is skipped silently)', () => {
  const dir = join(ROOT, 'unreadable');
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.txt'), 'x');
  writeFileSync(join(dir, 'b.txt'), 'x');
  const failing = (code: string): DiskApi => ({
    ...nodeDisk,
    lstat: (p) => {
      if (p.endsWith('b.txt')) throw Object.assign(new Error(code), { code });
      return nodeDisk.lstat(p);
    },
  });
  const denied = inspectPath(dir, HERE(), failing('EACCES'));
  assert.equal(denied.ok, false);
  assert.match((denied as { reason: string }).reason, /cannot be read/);
  const gone = inspectPath(dir, HERE(), failing('ENOENT'));
  assert.ok(gone.ok && gone.snapshot.files === 1);
});

test('changedSince: a replaced, grown or no longer empty path is not the one shown (Wrong: the yes covers other contents)', () => {
  const base: PathSnapshot = { path: 'D:\\x', name: 'x', kind: 'directory', files: 5, dirs: 1, bytes: 1000, empty: false, longestPath: 20, identity: '1:2:3' };
  assert.equal(changedSince(base, { ...base }), null);
  assert.equal(changedSince(base, { ...base, files: 3, bytes: 500 }), null, 'less is fine');
  assert.match(changedSince(base, { ...base, identity: '1:9:3' }) ?? '', /not the same/);
  assert.match(changedSince(base, { ...base, kind: 'file' }) ?? '', /file/);
  assert.match(changedSince(base, { ...base, files: 6 }) ?? '', /more files/, 'one file more asks again');
  assert.match(changedSince(base, { ...base, dirs: 2 }) ?? '', /more folders/);
  assert.match(changedSince(base, { ...base, bytes: 1001 }) ?? '', /bigger/, 'one byte more asks again');
  const empty = { ...base, files: 0, dirs: 0, bytes: 0, empty: true };
  assert.match(changedSince(empty, { ...empty, files: 1, empty: false }) ?? '', /was empty/);
  assert.match(changedSince(base, { ...base, path: 'D:\\y' }) ?? '', /somewhere else/);
});

// The asking General's own work folder: only what lies strictly below its scratch folders may go.
function ownFixture(): { cwd: string; ctx: (over?: Partial<ProtectionContext>) => ProtectionContext } {
  const cwd = join(ROOT, `wg-${Math.random().toString(36).slice(2, 8)}`);
  for (const dir of ['cache/receipts', 'cache/npm/_cacache', 'cache/grok-login', 'cache/ms-playwright', 'cache/provider-cache', 'cache/tmp/old', 'tmp/job', 'scratch', 'memory', 'missions', 'repo']) {
    mkdirSync(join(cwd, ...dir.split('/')), { recursive: true });
  }
  writeFileSync(join(cwd, 'rules.md'), 'rules');
  writeFileSync(join(cwd, 'cache', 'receipts', 'copy.pdf'), 'x');
  writeFileSync(join(cwd, 'cache', 'tmp', 'old', 'note.txt'), 'x');
  writeFileSync(join(cwd, 'tmp', 'job', 'a.txt'), 'x');
  const runtime = ['npm', 'ms-playwright', 'provider-cache', 'grok-login'].map((n) => join(cwd, 'cache', n));
  const ctx = (over: Partial<ProtectionContext> = {}): ProtectionContext => HERE({
    ownWorkDirs: [cwd], ownScratchDirs: ['cache', 'tmp', 'scratch'].map((n) => join(cwd, n)), runtimeDirs: runtime, ...over,
  });
  return { cwd, ctx };
}

const reasonOf = (r: ReturnType<typeof inspectPath>): string => (r.ok ? '' : r.reason);

test('own scratch: what lies below cache, tmp and scratch is offered (Wrong: the General can never clean up after itself)', () => {
  const { cwd, ctx } = ownFixture();
  for (const p of [join(cwd, 'cache', 'receipts'), join(cwd, 'cache', 'receipts', 'copy.pdf'), join(cwd, 'cache', 'tmp', 'old'), join(cwd, 'tmp', 'job')]) {
    assert.equal(inspectPath(p, ctx()).ok, true, `${p}: ${reasonOf(inspectPath(p, ctx()))}`);
  }
});

test('own scratch: the work folder, the scratch folders and everything else in it stay refused with a reason (Wrong: the exception swallows the rule)', () => {
  const { cwd, ctx } = ownFixture();
  for (const p of [cwd, join(cwd, 'cache'), join(cwd, 'tmp'), join(cwd, 'scratch'), join(cwd, 'rules.md'), join(cwd, 'memory'), join(cwd, 'missions'), join(cwd, 'repo')]) {
    const r = inspectPath(p, ctx());
    assert.equal(r.ok, false, p);
    assert.match(reasonOf(r), /by hand|which stays|holds the folder/, p);
  }
});

test('own scratch: a folder that holds the work folder is refused (Wrong: deleting the parent takes the General with it)', () => {
  const { cwd, ctx } = ownFixture();
  assert.match(reasonOf(inspectPath(join(cwd, '..'), ctx({ env: { LOCALAPPDATA: join(ROOT, 'nowhere') } }))), /holds/);
});

test('own scratch: the runtime folders in cache are refused with everything inside them (Wrong: a login or the npm cache goes)', () => {
  const { cwd, ctx } = ownFixture();
  for (const p of ['npm', 'ms-playwright', 'provider-cache', 'grok-login', 'npm/_cacache']) {
    const r = inspectPath(join(cwd, 'cache', ...p.split('/')), ctx());
    assert.equal(r.ok, false, p);
    assert.match(reasonOf(r), /tools use while they run/, p);
  }
});

test('own scratch: another running mission stays protected inside the scratch folder, and so does a mission in the same folder (Wrong: the exception opens a busy folder)', () => {
  const { cwd, ctx } = ownFixture();
  const helper = join(cwd, 'cache', 'receipts');
  assert.equal(inspectPath(join(helper, 'copy.pdf'), ctx({ workDirs: [helper] })).ok, false);
  assert.match(reasonOf(inspectPath(helper, ctx({ workDirs: [helper] }))), /another running mission/);
  assert.equal(inspectPath(join(cwd, 'cache', 'receipts'), ctx({ workDirs: [cwd] })).ok, false, 'a second mission in the very same folder');
});

test('own scratch: a registered project or a git repository inside the scratch folder is refused (Wrong: a project is deleted as a leftover)', () => {
  const { cwd, ctx } = ownFixture();
  const proj = join(cwd, 'cache', 'receipts');
  assert.equal(inspectPath(join(proj, 'copy.pdf'), ctx({ projectRoots: [proj] })).ok, false, 'a file inside a project');
  assert.match(reasonOf(inspectPath(join(proj, 'copy.pdf'), ctx({ projectRoots: [proj] }))), /registered/);
  const repo = join(cwd, 'tmp', 'clone');
  mkdirSync(join(repo, '.git'), { recursive: true });
  mkdirSync(join(repo, 'src'));
  assert.match(reasonOf(inspectPath(repo, ctx())), /git repository/);
  assert.match(reasonOf(inspectPath(join(repo, 'src'), ctx())), /inside a git repository/);
});

test('own scratch: a link in the scratch folder, and a path through one, is refused (Wrong: a link out of the scratch folder is followed)', () => {
  const { cwd, ctx } = ownFixture();
  const outside = join(ROOT, `outside-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(join(outside, 'inner'), { recursive: true });
  const link = join(cwd, 'cache', 'out-link');
  symlinkSync(outside, link, 'junction');
  assert.match(reasonOf(inspectPath(link, ctx())), /link or junction/);
  const through = inspectPath(join(link, 'inner'), ctx());
  assert.equal(through.ok, false);
  assert.match(reasonOf(through), /leads out/);
});

test('own scratch: a scratch folder that is itself a link offers nothing (Wrong: the exception trusts a link as scratch)', () => {
  const { cwd, ctx } = ownFixture();
  const noScratch = ctx({ ownScratchDirs: [join(cwd, 'tmp')] });
  assert.match(reasonOf(inspectPath(join(cwd, 'cache', 'receipts'), noScratch)), /missing, is a link/);
});

test('own scratch: without an own folder the rules are as before (Wrong: the exception leaks into other contexts)', () => {
  const { cwd } = ownFixture();
  assert.equal(inspectPath(join(cwd, 'cache', 'receipts'), HERE({ workDirs: [cwd] })).ok, false);
  assert.equal(inspectPath(join(cwd, 'cache', 'receipts'), HERE()).ok, true, 'a folder nobody protects');
});
