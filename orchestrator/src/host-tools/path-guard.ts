/**
 * P11 S2: the path guard injected into classify as `ClassifyContext.checkPaths`.
 *
 * A path is admitted only if, after full resolution, it lies inside the real
 * (fully resolved) mission root. Resolution follows the operating system:
 *   - the path is walked segment by segment; `..` steps up from the directory
 *     reached so far — on POSIX from its real path (the kernel follows a
 *     symlink before `..`), on Windows lexically (Win32 collapses `..` before
 *     the kernel sees the path);
 *   - the result goes through realpath (fs.realpathSync.native), which follows
 *     symlinks and junctions and expands 8.3 short names;
 *   - a target that does not exist yet is resolved through its deepest
 *     existing ancestor plus the remaining tail, and that tail may not contain
 *     `..` (it cannot be resolved against real directories);
 *   - a dangling link anywhere on the way is refused (a write would follow it).
 *
 * The returned `resolved` list has one entry per input, in input order, and
 * spells real targets: classify checks `.git` and credential names on it, and
 * the effect (S4/S6) must act on `resolved`, never on the raw input.
 *
 * Windows-only refusals, because Win32 rewrites these names before opening:
 * UNC and device paths (`\\server`, `\\?\`, `\\.\`, `\??\`), drive-relative
 * (`C:x`) and rooted-without-drive (`\x`) paths, any `:` after the drive
 * (alternate data streams), segments ending in a dot or space (stripped by
 * Win32), wildcard/reserved/control characters, and DOS device names (`nul`,
 * `con.txt`, `com1`). Comparison is case-insensitive on Windows only.
 *
 * Never throws: any unexpected error becomes `{ ok: false }`.
 */
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import type { PathCheck, PathCheckResult } from './types.js';

/** The two file system calls the guard needs; injectable for cross-platform tests. */
export interface PathGuardFs {
  /** Full resolution of an existing path (symlinks, junctions, 8.3 names). Throws ENOENT when missing. */
  realpath(p: string): string;
  /** Throws ENOENT/ENOTDIR when nothing (not even a dangling link) is at `p`. */
  lstat(p: string): unknown;
}

export interface PathGuardOptions {
  /** Path semantics; defaults to the host's. */
  readonly platform?: 'win32' | 'posix';
  /** Defaults to the real file system (`fs.realpathSync.native`, `fs.lstatSync`). */
  readonly fs?: PathGuardFs;
}

const realFs: PathGuardFs = {
  realpath: (p) => fs.realpathSync.native(p),
  lstat: (p) => fs.lstatSync(p),
};

/** Win32 DOS device names; reserved with any extension (`nul.txt`). */
const WIN_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\..*)?$/i;
/** Characters Win32 forbids in names (some APIs expand wildcards) and control characters. */
const WIN_BAD_CHARS = /[<>"|?*\u0001-\u001f]/;

class Refusal extends Error {}

function isMissing(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function createPathCheck(options: PathGuardOptions = {}): PathCheck {
  const win = (options.platform ?? (process.platform === 'win32' ? 'win32' : 'posix')) === 'win32';
  const p = win ? nodePath.win32 : nodePath.posix;
  const io = options.fs ?? realFs;
  const key = (s: string): string => (win ? s.toLowerCase() : s);

  /** Splits a raw path into its absolute start (null when relative) and its segments. */
  function parse(raw: string): { start: string | null; segs: string[] } {
    if (typeof raw !== 'string' || raw.length === 0) throw new Refusal('empty path');
    if (raw.includes('\0')) throw new Refusal('path contains a NUL byte');
    if (!win) {
      // POSIX: a backslash is an ordinary file name character.
      return { start: raw.startsWith('/') ? '/' : null, segs: raw.split('/').filter((s) => s.length > 0) };
    }
    // `\\server\share`, `\\?\…`, `\\.\…` in either slash spelling; `\??\` NT paths.
    if (/^[\\/]{2}/.test(raw) || /^[\\/]\?\?[\\/]/.test(raw)) throw new Refusal('UNC or device path');
    let start: string | null = null;
    let rest = raw;
    const drive = /^([a-zA-Z]):/.exec(raw);
    if (drive) {
      if (!/^[a-zA-Z]:[\\/]/.test(raw)) throw new Refusal('drive-relative path');
      start = `${raw.charAt(0).toUpperCase()}:\\`;
      rest = raw.slice(3);
    } else if (/^[\\/]/.test(raw)) {
      throw new Refusal('rooted path without a drive');
    }
    if (rest.includes(':')) throw new Refusal('alternate data stream or stray colon');
    const segs = rest.split(/[\\/]+/).filter((s) => s.length > 0);
    for (const s of segs) {
      if (s === '.' || s === '..') continue;
      if (/[. ]$/.test(s)) throw new Refusal('segment ends in a dot or space');
      if (WIN_BAD_CHARS.test(s)) throw new Refusal('reserved character in path');
      if (WIN_DEVICE.test(s)) throw new Refusal('DOS device name');
    }
    return { start, segs };
  }

  /** realpath, or null when nothing is there; a dangling link or another error is a refusal. */
  function realOrNull(path: string): string | null {
    try {
      return io.realpath(path);
    } catch (e) {
      if (!isMissing(e)) throw new Refusal('path could not be resolved');
    }
    // realpath says missing: make sure no dangling link sits there.
    try {
      io.lstat(path);
    } catch (e) {
      if (isMissing(e)) return null;
      throw new Refusal('path could not be inspected');
    }
    throw new Refusal('dangling link');
  }

  /** Real path of the deepest existing ancestor of `path`, plus the missing tail. */
  function resolveExisting(path: string): { real: string; missing: boolean } {
    const tail: string[] = [];
    let cur = path;
    for (;;) {
      const real = realOrNull(cur);
      if (real !== null) return { real: tail.length ? p.join(real, ...tail.reverse()) : real, missing: tail.length > 0 };
      const parent = p.dirname(cur);
      if (parent === cur) throw new Refusal('no existing ancestor');
      tail.push(p.basename(cur));
      cur = parent;
    }
  }

  function inside(real: string, realRoot: string): boolean {
    const r = key(real);
    const root = key(realRoot);
    if (r === root) return true;
    // Separator-terminated prefix: root C:\a\b must not admit C:\a\bc.
    return r.startsWith(root.endsWith(p.sep) ? root : root + p.sep);
  }

  function checkOne(raw: string, realRoot: string): string {
    const { start, segs } = parse(raw);
    let cur = start ?? realRoot;
    let missing = false;
    for (const s of segs) {
      if (s === '.') continue;
      if (s === '..') {
        if (missing) throw new Refusal('`..` after a path that does not exist');
        cur = win ? p.dirname(cur) : p.dirname(resolveExisting(cur).real);
        continue;
      }
      cur = p.join(cur, s);
      if (!missing) missing = realOrNull(cur) === null;
    }
    const real = resolveExisting(cur).real;
    if (!inside(real, realRoot)) throw new Refusal('path resolves outside the mission root');
    return real;
  }

  return (paths, root): PathCheckResult => {
    try {
      if (typeof root !== 'string' || root.length === 0 || root.includes('\0') || !p.isAbsolute(root)) {
        return { ok: false, detail: 'mission root is not an absolute path' };
      }
      const realRoot = realOrNull(root);
      if (realRoot === null) return { ok: false, detail: 'mission root does not exist' };
      const resolved: string[] = [];
      for (let i = 0; i < paths.length; i++) {
        try {
          resolved.push(checkOne(paths[i] as string, realRoot));
        } catch (e) {
          // Index only: the raw path is not echoed back.
          const why = e instanceof Refusal ? e.message : 'path check failed';
          return { ok: false, detail: `path #${i + 1}: ${why}` };
        }
      }
      return { ok: true, resolved };
    } catch {
      return { ok: false, detail: 'path check failed' };
    }
  };
}
