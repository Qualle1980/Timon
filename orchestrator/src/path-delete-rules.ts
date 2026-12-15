/**
 * What the General may ask the person to delete, and what it never may (`path_delete`).
 *
 * Every refusal comes BEFORE the card, with a reason the General can read, and every one of
 * them is checked again when the person clicks Allow (`general-path-delete.ts`). The checks run
 * on the real path (`realpath`: case, 8.3 names, `..` and a junction in a parent are resolved
 * first), compared without case on Windows and macOS. Nothing personal is built in: what is
 * specific to one machine comes from the person's own `TIMON_PROTECTED_PATHS` setting and from
 * the projects registered in Timon.
 */
import { lstatSync, readdirSync, realpathSync, statSync, type Stats } from 'node:fs';
import { posix, win32 } from 'node:path';

type PathApi = typeof posix;

/** The path module of a platform, so the Windows rules can be tested on any machine. */
export function pathApiFor(platform: NodeJS.Platform): PathApi {
  return (platform === 'win32' ? win32 : posix) as PathApi;
}

/** How many entries one check walks, and for how long, before it gives up counting. */
export const COUNT_MAX_ENTRIES = 20_000;
export const COUNT_MAX_MS = 4_000;
/** How many paths one call may name. */
export const MAX_PATHS = 20;

export type ProtectionContext = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** The person's home folder. */
  home: string;
  /** Timon's own home. */
  timonHome: string;
  /** Folders of the running installation. */
  installDirs: string[];
  /** Root folders of the projects registered in Timon. */
  projectRoots: string[];
  /** Folders a running mission works in. */
  workDirs: string[];
  /** `TIMON_PROTECTED_PATHS`. */
  configured: string[];
};

/** Splits the `TIMON_PROTECTED_PATHS` setting: one path per line or separated by semicolons. */
export function parseProtectedPaths(raw: string): string[] {
  return raw.split(/[\r\n;]+/).map((p) => p.trim()).filter(Boolean);
}

/** The comparison form of a path: normalised, no trailing separator, lower case where the disk ignores case. */
export function compareKey(path: string, platform: NodeJS.Platform): string {
  const api = pathApiFor(platform);
  let key = api.normalize(path);
  while (key.length > 1 && key.endsWith(api.sep) && !/^[A-Za-z]:\\$/.test(key)) key = key.slice(0, -1);
  return platform === 'win32' || platform === 'darwin' ? key.toLowerCase() : key;
}

/** Whether `child` is `parent` or lies below it. */
export function isWithin(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(platform);
  const c = compareKey(child, platform);
  const p = compareKey(parent, platform);
  if (c === p) return true;
  const prefix = p.endsWith(api.sep) ? p : p + api.sep;
  return c.startsWith(prefix);
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Why the text cannot be a path the General may name, or null. Pure: no disk is read. */
export function syntaxRefusal(raw: string, platform: NodeJS.Platform): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return 'the path is empty';
  if (raw.length > 4000) return 'the path is too long';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(raw)) return 'the path holds a control character';
  if (/[*?]/.test(raw)) return 'a wildcard is not a path: name each folder or file exactly';
  if (platform === 'win32') {
    if (raw.startsWith('\\\\') || raw.startsWith('//')) return 'network, device and extended-length paths (\\\\...) are never deleted';
    if (!/^[A-Za-z]:[\\/]/.test(raw)) return 'the path must be absolute and start with a drive letter (a relative or drive-relative path is refused)';
    if (/[<>"|]/.test(raw)) return 'the path holds a character Windows does not allow';
    if (raw.indexOf(':', 2) !== -1) return 'an alternate data stream (name:stream) is not a path';
    const parts = raw.slice(3).split(/[\\/]+/).filter(Boolean);
    if (parts.length === 0) return 'a drive root is never deleted';
    for (const part of parts) {
      if (part === '.' || part === '..') continue;
      if (/[. ]$/.test(part)) return `the name "${part}" ends in a dot or a space, which Windows quietly rewrites`;
      if (WINDOWS_RESERVED.test(part)) return `"${part}" is a reserved device name`;
    }
    return null;
  }
  if (!raw.startsWith('/')) return 'the path must be absolute (a relative path is refused)';
  if (raw.replace(/\/+/g, '/') === '/') return 'the root of the disk is never deleted';
  return null;
}

type Protected = { path: string; label: string };

function addEnv(out: Protected[], env: NodeJS.ProcessEnv, names: string[], label: string): void {
  for (const name of names) {
    const value = env[name];
    if (value && value.trim()) out.push({ path: value, label });
  }
}

/** The paths nobody may delete, below, or around: `tree` entries also protect everything inside them. */
export function protectedPaths(ctx: ProtectionContext, candidate: string): { tree: Protected[]; whole: Protected[] } {
  const api = pathApiFor(ctx.platform);
  const tree: Protected[] = [];
  const whole: Protected[] = [];
  const std = ['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos', 'Movies', 'Public'];
  if (ctx.platform === 'win32') {
    addEnv(tree, ctx.env, ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'CommonProgramFiles', 'CommonProgramFiles(x86)'], 'a Windows system folder');
    addEnv(tree, ctx.env, ['APPDATA', 'LOCALAPPDATA'], 'an application-data folder (AppData)');
    const root = api.parse(candidate).root;
    for (const name of ['$Recycle.Bin', 'System Volume Information', 'Recovery', 'Boot', 'EFI', '$WinREAgent', 'Config.Msi']) {
      tree.push({ path: api.join(root, name), label: 'a Windows system folder' });
    }
    const profile = ctx.env['USERPROFILE'] || ctx.home;
    const users = api.dirname(profile);
    whole.push({ path: users, label: 'the folder that holds the user profiles' });
    whole.push({ path: profile, label: 'the user profile folder' });
    for (const name of [...std, 'Favorites', 'Links', 'Contacts', 'Saved Games', 'Searches', 'OneDrive', '3D Objects']) {
      whole.push({ path: api.join(profile, name), label: `the standard folder ${name}` });
    }
    tree.push({ path: api.join(profile, 'AppData'), label: 'an application-data folder (AppData)' });
    // Any other profile of this machine: the profile itself, its standard folders and its AppData.
    const rel = api.relative(users, candidate);
    const first = rel.split(api.sep)[0];
    if (rel && !rel.startsWith('..') && !api.isAbsolute(rel) && first) {
      const other = api.join(users, first);
      whole.push({ path: other, label: 'a user profile folder' });
      for (const name of [...std, 'Favorites', 'Links', 'Contacts', 'Saved Games', 'Searches', 'OneDrive', '3D Objects']) {
        whole.push({ path: api.join(other, name), label: `the standard folder ${name} of a profile` });
      }
      tree.push({ path: api.join(other, 'AppData'), label: 'an application-data folder (AppData)' });
    }
  } else {
    for (const dir of ['bin', 'boot', 'dev', 'etc', 'lib', 'lib32', 'lib64', 'libx32', 'proc', 'root', 'run', 'sbin', 'sys', 'usr', 'var', 'System', 'Library', 'Applications', 'private', 'snap']) {
      tree.push({ path: `/${dir}`, label: 'a system folder' });
    }
    for (const dir of ['home', 'Users', 'Volumes', 'mnt', 'media', 'opt', 'srv', 'tmp']) whole.push({ path: `/${dir}`, label: 'a folder that holds other folders of the system' });
    const home = ctx.home;
    whole.push({ path: api.dirname(home), label: 'the folder that holds the user homes' });
    whole.push({ path: home, label: 'the home folder' });
    for (const name of std) whole.push({ path: api.join(home, name), label: `the standard folder ${name}` });
    for (const name of ['Library', '.config', '.local', '.ssh', '.gnupg', '.cache']) {
      tree.push({ path: api.join(home, name), label: 'a folder of the home that holds settings or keys' });
    }
  }
  tree.push({ path: ctx.timonHome, label: 'the Timon home folder' });
  for (const dir of ctx.installDirs) tree.push({ path: dir, label: 'the running Timon installation' });
  for (const dir of ctx.configured) tree.push({ path: dir, label: 'a path protected by TIMON_PROTECTED_PATHS' });
  for (const dir of ctx.workDirs) tree.push({ path: dir, label: 'a folder a running mission works in' });
  for (const dir of ctx.projectRoots) whole.push({ path: dir, label: 'a registered Timon project (or a folder that holds one)' });
  return { tree, whole };
}

/** Why a resolved path is protected, or null. A folder that holds a protected path is protected too. */
export function protectionRefusal(real: string, ctx: ProtectionContext): string | null {
  const api = pathApiFor(ctx.platform);
  if (api.parse(real).root === real || compareKey(api.parse(real).root, ctx.platform) === compareKey(real, ctx.platform)) {
    return 'the root of a disk is never deleted';
  }
  const { tree, whole } = protectedPaths(ctx, real);
  for (const p of tree) {
    if (isWithin(real, p.path, ctx.platform)) return `it is ${p.label} or lies inside it`;
    if (isWithin(p.path, real, ctx.platform)) return `it holds ${p.label}`;
  }
  for (const p of whole) {
    if (isWithin(p.path, real, ctx.platform)) return compareKey(p.path, ctx.platform) === compareKey(real, ctx.platform) ? `it is ${p.label}` : `it holds ${p.label}`;
  }
  return null;
}

/** What a check found of one path. */
export type PathSnapshot = {
  /** The real path that would be moved. */
  path: string;
  /** The path as the General named it, when the real one differs beyond letter case. */
  resolvedFrom?: string;
  name: string;
  kind: 'file' | 'directory';
  files: number;
  dirs: number;
  bytes: number;
  /** True when the folder has nothing inside it. */
  empty: boolean;
  longestPath: number;
  /** Which object it is on disk (volume, file id, creation time). */
  identity: string;
};

export type DiskApi = {
  lstat(path: string): Stats;
  stat(path: string): Stats;
  realpath(path: string): string;
  readdir(path: string): string[];
  now(): number;
};

export const nodeDisk: DiskApi = {
  lstat: (p) => lstatSync(p),
  stat: (p) => statSync(p, { bigint: false }),
  realpath: (p) => realpathSync.native(p),
  readdir: (p) => readdirSync(p),
  now: () => Date.now(),
};

function identityOf(path: string): string {
  const s = statSync(path, { bigint: true });
  return `${s.dev}:${s.ino}:${s.birthtimeMs}`;
}

export type Inspection = { ok: true; snapshot: PathSnapshot } | { ok: false; reason: string };

/**
 * Looks at one path the General named: refuses what must never go, and measures what would.
 * `limits` are the tests' way to see the bound without 20 000 files.
 */
export function inspectPath(
  raw: string,
  ctx: ProtectionContext,
  disk: DiskApi = nodeDisk,
  limits: { maxEntries: number; maxMs: number } = { maxEntries: COUNT_MAX_ENTRIES, maxMs: COUNT_MAX_MS },
): Inspection {
  const bad = syntaxRefusal(raw, ctx.platform);
  if (bad) return { ok: false, reason: bad };
  const api = pathApiFor(ctx.platform);
  const given = api.resolve(raw);
  const early = protectionRefusal(given, ctx);
  if (early) return { ok: false, reason: early };
  let link: Stats;
  try { link = disk.lstat(given); } catch { return { ok: false, reason: 'it does not exist' }; }
  if (link.isSymbolicLink()) return { ok: false, reason: 'it is a link or junction: a link is never followed or deleted' };
  let real: string;
  try { real = disk.realpath(given); } catch { return { ok: false, reason: 'its real location could not be resolved' }; }
  const again = syntaxRefusal(real, ctx.platform);
  if (again) return { ok: false, reason: `its real location is not allowed: ${again}` };
  const late = protectionRefusal(real, ctx);
  if (late) return { ok: false, reason: late };
  let st: Stats;
  try { st = disk.lstat(real); } catch { return { ok: false, reason: 'it does not exist' }; }
  if (st.isSymbolicLink()) return { ok: false, reason: 'it is a link or junction: a link is never followed or deleted' };
  const kind = st.isDirectory() ? 'directory' : st.isFile() ? 'file' : null;
  if (!kind) return { ok: false, reason: 'it is neither a file nor a folder' };
  let files = kind === 'file' ? 1 : 0;
  let dirs = 0;
  let bytes = kind === 'file' ? st.size : 0;
  let longest = real.length;
  let tooMany = false;
  if (kind === 'directory') {
    const started = disk.now();
    const stack: string[] = [real];
    let seen = 0;
    while (stack.length > 0 && !tooMany) {
      const dir = stack.pop()!;
      let names: string[];
      try { names = disk.readdir(dir); } catch { return { ok: false, reason: `a folder inside it cannot be read: ${dir}` }; }
      for (const name of names) {
        if (name === '.git') return { ok: false, reason: `it is or holds a git repository (${api.join(dir, name)}): repositories are never deleted this way` };
        const full = api.join(dir, name);
        let s: Stats;
        try { s = disk.lstat(full); } catch (err) {
          // Gone since the listing: nothing to count. Anything else (access denied, a broken name)
          // hides what is inside, and a hidden entry could be a link or a repository.
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return { ok: false, reason: `an entry inside it cannot be read (${full}): it cannot be checked safely` };
        }
        if (s.isSymbolicLink()) return { ok: false, reason: `it holds a link or junction (${full}): a link is never followed or deleted` };
        seen += 1;
        if (full.length > longest) longest = full.length;
        if (s.isDirectory()) { dirs += 1; stack.push(full); } else { files += 1; bytes += s.size; }
        if (seen >= limits.maxEntries || disk.now() - started > limits.maxMs) { tooMany = true; break; }
      }
    }
  }
  // A count that stopped early leaves size, longest path, repositories and links unchecked:
  // never a card for it, on any system.
  if (tooMany) return { ok: false, reason: `it holds too many files to check safely (more than ${limits.maxEntries} entries, or counting took too long): delete it by hand or in smaller parts` };
  const snapshot: PathSnapshot = {
    path: real,
    ...(compareKey(real, ctx.platform) !== compareKey(given, ctx.platform) ? { resolvedFrom: raw } : {}),
    name: api.basename(real),
    kind,
    files,
    dirs,
    bytes,
    empty: kind === 'directory' && files === 0 && dirs === 0,
    longestPath: longest,
    identity: identityOf(real),
  };
  return { ok: true, snapshot };
}

/**
 * Why a click on an older card no longer covers the path, or null when what is there is still
 * what the person was shown: the same object, the same kind, and nothing added (no more files,
 * folders or bytes than on the card; less is fine).
 */
export function changedSince(before: PathSnapshot, now: PathSnapshot): string | null {
  if (before.path !== now.path) return 'the path resolves somewhere else now';
  if (before.identity !== now.identity) return 'it is not the same folder or file any more (it was replaced)';
  if (before.kind !== now.kind) return 'it changed from a file to a folder or back';
  if (before.empty && !now.empty) return 'it was empty when the person was asked and holds something now';
  if (now.files > before.files) return `it holds more files than the person was shown (${before.files}, now ${now.files})`;
  if (now.dirs > before.dirs) return `it holds more folders than the person was shown (${before.dirs}, now ${now.dirs})`;
  if (now.bytes > before.bytes) return 'it is bigger than when the person was asked';
  return null;
}
