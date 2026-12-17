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

/**
 * The folders directly in the asking General's own work folder that hold only leftovers of its jobs:
 * what lies below one of them may be offered on the approval card. The one place for this list.
 */
export const OWN_SCRATCH_NAMES: readonly string[] = ['cache', 'tmp', 'scratch'];
/**
 * Folders of the scratch `cache` that no tool of this code creates but that a tool run there does
 * (a CLI's login). The folders Timon itself creates come from `slotCacheRuntimeNames`, not from here.
 */
export const OWN_CACHE_EXTRA_RUNTIME_NAMES: readonly string[] = ['grok-login'];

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
  /**
   * The folder of the one project `project_delete` was asked to remove with its folder: its own
   * repository (a `.git` folder directly in it) may go with it. Unset everywhere else.
   */
  ownRepo?: string;
  /** Folders another running mission works in (the asking mission's own folder is `ownWorkDirs`). */
  workDirs: string[];
  /**
   * The folder the asking mission works in (a General). Everything in it is refused except what lies
   * strictly below one of its scratch folders (`OWN_SCRATCH_NAMES`, only those in `ownScratchDirs`).
   */
  ownWorkDirs?: string[];
  /** The scratch folders directly in `ownWorkDirs` that exist as real folders (never links). */
  ownScratchDirs?: string[];
  /** Folders Timon's own tools use inside the asking mission's cache (npm, browsers, logins ...). */
  runtimeDirs?: string[];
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
  for (const dir of ctx.workDirs) tree.push({ path: dir, label: 'a folder another running mission works in (it can go once that mission has ended, or by hand)' });
  for (const dir of ctx.projectRoots) whole.push({ path: dir, label: 'a registered Timon project (use project_delete to request project removal)' });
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
  return ownFolderRefusal(real, ctx);
}

const OWN_BY_HAND = 'the person can delete it by hand';

/** The scratch folder of an own work folder that is verified as a real folder, or null. */
function verifiedScratch(dir: string, name: string, ctx: ProtectionContext): string | null {
  const api = pathApiFor(ctx.platform);
  const scratch = api.join(dir, name);
  const key = compareKey(scratch, ctx.platform);
  return (ctx.ownScratchDirs ?? []).some((s) => compareKey(s, ctx.platform) === key) ? scratch : null;
}

/**
 * The asking mission's own work folder: refused whole, except what lies strictly below one of its
 * scratch folders. Even there: the folders Timon's tools run in, registered projects and other
 * running missions stay out of reach (the latter is already refused by `workDirs`).
 */
function ownFolderRefusal(real: string, ctx: ProtectionContext): string | null {
  const api = pathApiFor(ctx.platform);
  for (const dir of ctx.ownWorkDirs ?? []) {
    if (!isWithin(real, dir, ctx.platform)) {
      if (isWithin(dir, real, ctx.platform)) return `it holds the folder this General works in: ${OWN_BY_HAND}`;
      continue;
    }
    if (compareKey(real, ctx.platform) === compareKey(dir, ctx.platform)) {
      return `it is the work folder of this General itself, which stays: only what lies below ${OWN_SCRATCH_NAMES.join(', ')} in it can be offered, or ${OWN_BY_HAND}`;
    }
    const scratchName = OWN_SCRATCH_NAMES.find((name) => isWithin(real, api.join(dir, name), ctx.platform));
    if (!scratchName) {
      return `it is part of this General's own work folder (rules, handbook, memory, missions, notes, tools, repo): only what lies below ${OWN_SCRATCH_NAMES.join(', ')} in it can be offered, or ${OWN_BY_HAND}`;
    }
    const scratch = api.join(dir, scratchName);
    if (compareKey(real, ctx.platform) === compareKey(scratch, ctx.platform)) {
      return `it is the scratch folder "${scratchName}" of this General itself, which stays: name what is inside it, or ${OWN_BY_HAND}`;
    }
    if (!verifiedScratch(dir, scratchName, ctx)) {
      return `the scratch folder "${scratchName}" of this General is missing, is a link or does not resolve to itself, so nothing inside it is offered: ${OWN_BY_HAND}`;
    }
    for (const run of ctx.runtimeDirs ?? []) {
      if (isWithin(real, run, ctx.platform) || isWithin(run, real, ctx.platform)) {
        return `it is, or lies in, a folder Timon's tools use while they run (${api.basename(run)}: package downloads, browsers, a login): it can go once nothing runs, or ${OWN_BY_HAND}`;
      }
    }
    for (const root of ctx.projectRoots) {
      if (isWithin(real, root, ctx.platform)) return 'it lies inside a registered Timon project: use project_delete to request project removal';
    }
    return null; // strictly below a real scratch folder: allowed as far as this rule goes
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

export type Inspection =
  | { ok: true; snapshot: PathSnapshot; sizeMeasured: boolean }
  | { ok: false; reason: string };

/**
 * Extra checks for a path in the asking General's own work folder, which the pure rules cannot
 * make: a link on the way that leads out of it, and a git repository the path sits in.
 */
function ownScratchRefusal(given: string, real: string, ctx: ProtectionContext, disk: DiskApi): string | null {
  const own = ctx.ownWorkDirs ?? [];
  if (own.length === 0) return null;
  const inOwn = (p: string): boolean => own.some((d) => isWithin(p, d, ctx.platform));
  if (inOwn(given) && !inOwn(real)) return `a folder on the way is a link or junction that leads out of the General's own work folder (it resolves to ${real}): a link is never followed`;
  const api = pathApiFor(ctx.platform);
  const scratch = (ctx.ownScratchDirs ?? []).find((s) => isWithin(real, s, ctx.platform) && compareKey(real, ctx.platform) !== compareKey(s, ctx.platform));
  if (!scratch) return null;
  if (api.basename(real) === '.git') return 'it is a git repository folder: repositories are never deleted this way';
  // From the folder holding the path up to the scratch folder: a repository anywhere on the way keeps the path.
  for (let dir = api.dirname(real); ; dir = api.dirname(dir)) {
    let hasGit = true;
    try { disk.lstat(api.join(dir, '.git')); } catch { hasGit = false; }
    if (hasGit) return `it lies inside a git repository (${dir}): repositories are never deleted this way, the person can delete it by hand`;
    if (compareKey(dir, ctx.platform) === compareKey(scratch, ctx.platform) || api.dirname(dir) === dir) break;
  }
  return null;
}

/**
 * Why the `.git` entry in `dir` keeps the folder, or null when it is the repository of the project
 * being removed. A `.git` file (a linked worktree or submodule) and a repository other worktrees
 * still use stay refused: their history lives there.
 */
function repositoryRefusal(dir: string, ctx: ProtectionContext, disk: DiskApi): string | null {
  const api = pathApiFor(ctx.platform);
  const git = api.join(dir, '.git');
  const refusal = `it is or holds a git repository (${git}): repositories are never deleted this way`;
  if (!ctx.ownRepo || compareKey(dir, ctx.platform) !== compareKey(api.resolve(ctx.ownRepo), ctx.platform)) return refusal;
  try {
    const st = disk.lstat(git);
    if (st.isSymbolicLink() || !st.isDirectory()) return `it is a linked git worktree or submodule (${git}): remove it with git, or keep the folder`;
  } catch { return refusal; }
  let linked: string[];
  try { linked = disk.readdir(api.join(git, 'worktrees')); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `its git worktrees could not be checked (${git})`;
  }
  return linked.length > 0 ? `other git worktrees still use its repository (${linked.slice(0, 5).join(', ')}): remove them first, or keep the folder` : null;
}

/**
 * Looks at one path the General named: refuses what must never go, and measures what would.
 * `limits` are the tests' way to see the bound without 20 000 files.
 * `unmeasuredOnTimeout` is for the leftover list only: a count that stops early still returns
 * the path as offerable with `sizeMeasured: false` (path_delete keeps the default refuse).
 */
export function inspectPath(
  raw: string,
  ctx: ProtectionContext,
  disk: DiskApi = nodeDisk,
  limits: { maxEntries: number; maxMs: number; unmeasuredOnTimeout?: boolean } = {
    maxEntries: COUNT_MAX_ENTRIES,
    maxMs: COUNT_MAX_MS,
  },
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
  const own = ownScratchRefusal(given, real, ctx, disk);
  if (own) return { ok: false, reason: own };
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
        if (name === '.git') {
          const repo = repositoryRefusal(dir, ctx, disk);
          if (repo) return { ok: false, reason: repo };
        }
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
  // A count that stopped early leaves size, longest path, repositories and links unchecked.
  // path_delete never cards it. The leftover list may still name it with size unmeasured.
  if (tooMany && !limits.unmeasuredOnTimeout) {
    return { ok: false, reason: `it holds too many files to check safely (more than ${limits.maxEntries} entries, or counting took too long): delete it by hand or in smaller parts` };
  }
  const snapshot: PathSnapshot = {
    path: real,
    ...(compareKey(real, ctx.platform) !== compareKey(given, ctx.platform) ? { resolvedFrom: raw } : {}),
    name: api.basename(real),
    kind,
    files: tooMany ? 0 : files,
    dirs: tooMany ? 0 : dirs,
    bytes: tooMany ? 0 : bytes,
    empty: tooMany ? false : (kind === 'directory' && files === 0 && dirs === 0),
    longestPath: longest,
    identity: identityOf(real),
  };
  return { ok: true, snapshot, sizeMeasured: !tooMany };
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
