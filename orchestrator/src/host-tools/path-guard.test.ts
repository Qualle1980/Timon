import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { z } from 'zod';
import { classify } from './classify.js';
import { createPathCheck, type PathGuardFs } from './path-guard.js';
import { ToolRegistry } from './registry.js';
import type { PathCheckResult } from './types.js';

const WIN = process.platform === 'win32';
const check = createPathCheck();

/** Fresh temp dir with a real `root` and a sibling `outside`, both resolved to long real names. */
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p11-guard-')));
after(() => { fs.rmSync(base, { recursive: true, force: true }); });
let n = 0;
function sandbox(): { root: string; outside: string } {
  const dir = path.join(base, `s${n++}`);
  const root = path.join(dir, 'root');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  return { root, outside };
}

/** A directory link: an NTFS junction on Windows, a symlink elsewhere. Null when the OS refuses. */
function dirLink(target: string, link: string): string | null {
  try {
    fs.symlinkSync(target, link, WIN ? 'junction' : 'dir');
    return link;
  } catch {
    return null;
  }
}

const okPaths = (r: PathCheckResult): readonly string[] => {
  assert.ok(r.ok, `expected ok, got ${r.ok ? '' : r.detail}`);
  return r.resolved;
};
const refused = (r: PathCheckResult, why: string): void => {
  assert.equal(r.ok, false, `expected refusal: ${why}, got ${r.ok ? r.resolved.join(',') : ''}`);
};
const same = (a: string, b: string): void => {
  assert.equal(WIN ? a.toLowerCase() : a, WIN ? b.toLowerCase() : b);
};

test('relative paths resolve under the real root, same length and order', () => {
  // Wrong variant caught: returning the raw input (or a set) instead of one
  // resolved absolute path per input, in input order.
  const { root } = sandbox();
  fs.mkdirSync(path.join(root, 'src'));
  const got = okPaths(check(['src/b.ts', 'a.txt', 'src/b.ts', '.'], root));
  assert.equal(got.length, 4);
  same(got[0], path.join(root, 'src', 'b.ts'));
  same(got[1], path.join(root, 'a.txt'));
  same(got[2], path.join(root, 'src', 'b.ts'));
  same(got[3], root);
  assert.deepEqual(okPaths(check([], root)), []);
});

test('`..` segments: inside is fine, out of the root is refused', () => {
  // Wrong variant caught: checking the raw string for a root prefix before
  // normalising — `<root>/../outside` starts with the root and passes.
  const { root, outside } = sandbox();
  fs.mkdirSync(path.join(root, 'a'));
  same(okPaths(check(['a/../b.txt'], root))[0], path.join(root, 'b.txt'));
  refused(check(['../outside/secret.txt'], root), 'relative ..');
  refused(check([`${root}${path.sep}..${path.sep}outside${path.sep}secret.txt`], root), 'absolute with ..');
  refused(check(['a/../../outside'], root), 'nested ..');
  refused(check([outside], root), 'absolute outside');
  same(okPaths(check([path.join(root, 'a', 'x')], root))[0], path.join(root, 'a', 'x'));
});

test('string-prefix bug: root .../ab must not admit .../abc', () => {
  // Wrong variant caught: `resolved.startsWith(root)` without a separator —
  // C:\a\b admits C:\a\bc. (Mutation run: see report; this test goes red.)
  const dir = path.join(base, `s${n++}`);
  const root = path.join(dir, 'ab');
  const sibling = path.join(dir, 'abc');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  refused(check([path.join(sibling, 'x.txt')], root), 'sibling with root as string prefix');
  refused(check(['../abc/x.txt'], root), 'relative sibling');
});

test('empty path and NUL byte are refused; a bad root refuses everything', () => {
  // Wrong variant caught: '' resolving to the root itself (a delete of ''
  // would hit the whole worktree), and NUL truncation in native calls.
  const { root } = sandbox();
  refused(check([''], root), 'empty');
  refused(check(['a\0b'], root), 'NUL');
  refused(check(['ok.txt', ''], root), 'one bad path refuses the call');
  refused(check(['a.txt'], path.join(root, 'missing')), 'root does not exist');
  refused(check(['a.txt'], 'relative-root'), 'relative root');
  refused(check(['a.txt'], ''), 'empty root');
});

test('a throwing file system never throws out of the check', () => {
  // Wrong variant caught: an unexpected fs error (EPERM, EIO) escaping as an
  // exception or being treated as "does not exist".
  const boom: PathGuardFs = {
    realpath: (p) => { if (p === '/r') return p; const e = new Error('io') as NodeJS.ErrnoException; e.code = 'EIO'; throw e; },
    lstat: () => { const e = new Error('io') as NodeJS.ErrnoException; e.code = 'EIO'; throw e; },
  };
  const c = createPathCheck({ platform: 'posix', fs: boom });
  refused(c(['a.txt'], '/r'), 'EIO');
});

test('directory link (junction on Windows) pointing outside is refused, also as an intermediate dir', () => {
  // Wrong variant caught: a purely lexical check — `<root>/link/secret.txt`
  // looks inside but the junction makes it <outside>/secret.txt.
  const { root, outside } = sandbox();
  const link = dirLink(outside, path.join(root, 'link'));
  if (!link) { console.log('SKIP: could not create a directory link'); return; }
  refused(check(['link/secret.txt'], root), 'existing file through link');
  refused(check(['link'], root), 'the link itself');
  refused(check(['link/new/deeper/file.txt'], root), 'not-yet-existing path through link');
  refused(check([path.join(root, 'link', 'secret.txt')], root), 'absolute through link');
});

test('directory link inside the root resolves to its real target', () => {
  // Wrong variant caught: returning the link path — classify checks `.git` and
  // credentials on the resolved path, so it must spell the real target.
  const { root } = sandbox();
  fs.mkdirSync(path.join(root, '.git'));
  const link = dirLink(path.join(root, '.git'), path.join(root, 'innocent'));
  if (!link) { console.log('SKIP: could not create a directory link'); return; }
  const got = okPaths(check(['innocent/config'], root));
  same(got[0], path.join(root, '.git', 'config'));

  // End to end with classify: the junction to .git is blocked.
  const r = new ToolRegistry();
  r.register({
    name: 'file_read', version: 1, description: 'read', input: z.strictObject({ path: z.string() }), effect: 'read', class: 'SAFE',
    target: (i: Record<string, unknown>) => ({ paths: [i.path as string] }),
  } as never);
  const out = classify(r, {
    missionId: 'm1', ownerUserId: 'u1', callId: 'c1', tool: 'file_read', version: 1,
    schemaHash: r.get('file_read', 1)!.schemaHash, input: { path: 'innocent/config' },
  }, { root, conversionMission: false, checkPaths: check });
  assert.equal(out.ok ? `${out.class}:${out.ruleId}` : out.error.code, 'BLOCK:block.git_dir');
});

test('dangling link pointing outside is refused', () => {
  // Wrong variant caught: realpath fails (ENOENT), the leaf is treated as a
  // not-yet-existing file, and a write would follow the link out of the root.
  const { root, outside } = sandbox();
  const link = dirLink(path.join(outside, 'gone'), path.join(root, 'dangling'));
  if (!link) { console.log('SKIP: could not create a directory link'); return; }
  refused(check(['dangling'], root), 'dangling link');
  refused(check(['dangling/x.txt'], root), 'below a dangling link');
});

test('not-yet-existing target: deepest existing ancestor + tail; tail must not hold `..`', () => {
  // Wrong variant caught: realpath on the whole path throws ENOENT and the
  // check either refuses new files or falls back to an unchecked lexical path.
  const { root } = sandbox();
  fs.mkdirSync(path.join(root, 'src'));
  same(okPaths(check(['src/new/dir/file.ts'], root))[0], path.join(root, 'src', 'new', 'dir', 'file.ts'));
  refused(check(['nope/../../outside/secret.txt'], root), '.. after a missing dir, escaping');
  refused(check(['nope/../a.txt'], root), '.. after a missing dir, even if inside');
});

test('root reached through a directory link', () => {
  // Wrong variant caught: comparing against the root as given instead of its
  // real path — every resolved path would look outside, or the link path
  // would be compared against real targets inconsistently.
  const { root, outside } = sandbox();
  const viaLink = dirLink(root, path.join(path.dirname(root), 'rootlink'));
  if (!viaLink) { console.log('SKIP: could not create a directory link'); return; }
  same(okPaths(check(['a.txt'], viaLink))[0], path.join(root, 'a.txt'));
  same(okPaths(check([path.join(viaLink, 'a.txt')], viaLink))[0], path.join(root, 'a.txt'));
  same(okPaths(check([path.join(root, 'a.txt')], viaLink))[0], path.join(root, 'a.txt'));
  refused(check([path.join(outside, 'secret.txt')], viaLink), 'outside via link root');
});

test('Windows: UNC and device paths are refused', { skip: !WIN && 'Windows only' }, () => {
  // Wrong variant caught: path.resolve keeps `\\?\C:\…` / `\\.\` paths
  // absolute, they skip Win32 normalisation and can name devices or shares.
  const { root } = sandbox();
  for (const p of ['\\\\server\\share\\x', '//server/share/x', `\\\\?\\${root}\\a.txt`, `\\\\.\\${root}\\a.txt`,
    '//?/C:/x', '\\\\.\\PhysicalDrive0', '\\??\\C:\\x']) {
    refused(check([p], root), p);
  }
});

test('Windows: alternate data streams, drive-relative and rooted-without-drive paths are refused', { skip: !WIN && 'Windows only' }, () => {
  // Wrong variant caught: `a.txt:evil` writes a hidden stream; `C:x` resolves
  // against the per-drive cwd; `\x` against the current drive.
  const { root } = sandbox();
  for (const p of ['a.txt:stream', 'a.txt::$DATA', 'dir:x\\f', 'C:x.txt', '\\x.txt', `${root}\\a.txt:s`]) {
    refused(check([p], root), p);
  }
});

test('Windows: trailing dots/spaces and reserved device names are refused', { skip: !WIN && 'Windows only' }, () => {
  // Wrong variant caught: Win32 strips trailing dots/spaces (`.git.` is `.git`,
  // `.. ` is `..`) and maps `nul`/`con` to devices, so the string seen by the
  // check differs from the file the OS opens.
  const { root } = sandbox();
  for (const p of ['a.', 'a ', 'dir./x', '.. \\x', '...\\x', 'nul', 'CON.txt', 'sub\\com1', 'conin$', 'a*b', 'a?b', 'a<b']) {
    refused(check([p], root), JSON.stringify(p));
  }
});

test('Windows: mixed separators and drive-letter case', { skip: !WIN && 'Windows only' }, () => {
  // Wrong variant caught: splitting on one separator only (`a/..\..\x`), or a
  // case-sensitive comparison refusing `c:\…` for root `C:\…`.
  const { root } = sandbox();
  fs.mkdirSync(path.join(root, 'a'));
  refused(check(['a/..\\..\\outside\\secret.txt'], root), 'mixed separators escape');
  same(okPaths(check(['a/b\\c.txt'], root))[0], path.join(root, 'a', 'b', 'c.txt'));
  const flipped = root[0] === root[0].toUpperCase() ? root[0].toLowerCase() + root.slice(1) : root[0].toUpperCase() + root.slice(1);
  same(okPaths(check([`${flipped}\\a\\x.txt`], root))[0], path.join(root, 'a', 'x.txt'));
  same(okPaths(check([`${root.toUpperCase()}\\A\\x.txt`], root))[0], path.join(root, 'a', 'x.txt'));
  // The resolved path spells the real case of existing parts.
  assert.ok(okPaths(check([`${root.toUpperCase()}\\A\\x.txt`], root))[0].includes(`${path.sep}a${path.sep}`));
});

test('Windows: 8.3 short names expand to long names', { skip: !WIN && 'Windows only' }, () => {
  // Wrong variant caught: no expansion — `LONGDI~1\…` stays a short name, and
  // `GIT~1`-style aliases or a root given in short form compare as different
  // strings (classify only sees the alias, the containment check fails).
  const { root } = sandbox();
  fs.mkdirSync(path.join(root, 'longdirectoryname'));
  const short = path.join(root, 'LONGDI~1');
  if (!fs.existsSync(short)) {
    console.log('SKIP: 8.3 short names are not generated on this volume');
    return;
  }
  same(okPaths(check(['LONGDI~1\\f.txt'], root))[0], path.join(root, 'longdirectoryname', 'f.txt'));
  // The root itself given in short form.
  same(okPaths(check(['f.txt'], short))[0], path.join(root, 'longdirectoryname', 'f.txt'));
});

test('case: insensitive on Windows only', () => {
  // Wrong variant caught: lower-casing everywhere — on POSIX /r/Root and /r/root
  // are different directories, so a case-folded compare would admit a sibling.
  const files = new Set(['/r', '/r/root', '/r/Root']);
  const fakeFs: PathGuardFs = {
    realpath: (p) => { if (files.has(p)) return p; const e = new Error('no') as NodeJS.ErrnoException; e.code = 'ENOENT'; throw e; },
    lstat: (p) => { if (files.has(p)) return; const e = new Error('no') as NodeJS.ErrnoException; e.code = 'ENOENT'; throw e; },
  };
  const posix = createPathCheck({ platform: 'posix', fs: fakeFs });
  refused(posix(['/r/Root/x'], '/r/root'), 'POSIX case differs');
  assert.deepEqual(okPaths(posix(['/r/root/x'], '/r/root')), ['/r/root/x']);
  // POSIX: a backslash is a file name character, not a separator.
  assert.deepEqual(okPaths(posix(['a\\..\\..\\x'], '/r/root')), ['/r/root/a\\..\\..\\x']);

  const winFiles = new Set(['C:\\r', 'C:\\r\\root']);
  const winFs: PathGuardFs = {
    realpath: (p) => { for (const f of winFiles) if (f.toLowerCase() === p.toLowerCase()) return f; const e = new Error('no') as NodeJS.ErrnoException; e.code = 'ENOENT'; throw e; },
    lstat: (p) => { for (const f of winFiles) if (f.toLowerCase() === p.toLowerCase()) return; const e = new Error('no') as NodeJS.ErrnoException; e.code = 'ENOENT'; throw e; },
  };
  const win = createPathCheck({ platform: 'win32', fs: winFs });
  assert.deepEqual(okPaths(win(['c:\\R\\ROOT\\x'], 'C:\\r\\root')), ['C:\\r\\root\\x']);
  refused(win(['C:\\r\\rootx\\y'], 'C:\\r\\root'), 'string prefix, win32');
});
