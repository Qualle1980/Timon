/**
 * Where `speech_files` may write: inside a registered project folder, or the working folder of the
 * calling mission. The path is resolved to its real form first (links, junctions, case, 8.3 names);
 * a `..` is refused outright because it would be resolved lexically while the disk follows a link.
 * What the path-delete rules protect (disk roots, system and profile folders, the Timon home, the
 * installation, `TIMON_PROTECTED_PATHS`) is refused here too, and so are secret and repository folders.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { dbApi } from '../../db.js';
import { buildProtectionContext } from '../../general-path-delete.js';
import { isWithin, protectionRefusal, type ProtectionContext } from '../../path-delete-rules.js';

/** New folder levels one call may create below the existing part of the path. */
export const MAX_NEW_LEVELS = 4;
/** Folder names never written into, anywhere below the allowed root. */
const SENSITIVE_NAMES: ReadonlySet<string> = new Set(['.git', '.ssh', '.gnupg', '.aws', '.timon', '.env', 'secrets', '.secrets']);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export type SpeechDirDeps = {
  /** Folders of the registered projects. */
  projectDirs: () => string[];
  context: () => ProtectionContext;
};

export const defaultSpeechDirDeps: SpeechDirDeps = {
  projectDirs: () => dbApi.listProjectRows().map((row) => row.cwd).filter((cwd): cwd is string => !!cwd),
  context: () => buildProtectionContext(),
};

export type SpeechDir = { ok: true; dir: string; exists: boolean } | { ok: false; reason: string };

function realOrNull(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

/** Why the text cannot name a folder to write into, or null. Pure: no disk is read. */
export function speechDirSyntax(raw: unknown, platform: NodeJS.Platform = process.platform): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return 'the folder is empty';
  if (raw.length > 4000) return 'the folder path is too long';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(raw)) return 'the folder path holds a control character';
  if (/[*?]/.test(raw)) return 'a wildcard is not a folder';
  if (raw.split(/[\\/]+/).includes('..')) return 'the folder path holds ".."; name the folder exactly';
  if (platform === 'win32') {
    if (raw.startsWith('\\\\') || raw.startsWith('//')) return 'network, device and extended-length paths (\\\\...) are refused';
    if (!/^[A-Za-z]:[\\/]/.test(raw)) return 'the folder must be absolute and start with a drive letter';
    if (/[<>"|]/.test(raw)) return 'the folder path holds a character Windows does not allow';
    if (raw.indexOf(':', 2) !== -1) return 'an alternate data stream (name:stream) is not a folder';
  } else if (!raw.startsWith('/')) {
    return 'the folder must be absolute';
  }
  return null;
}

/**
 * The real folder to write into, or the reason it is refused. `missionCwd` is the working folder of
 * the calling mission (null for the command line, which may write into registered projects only).
 */
export function resolveSpeechDir(raw: unknown, missionCwd: string | null, deps: SpeechDirDeps = defaultSpeechDirDeps): SpeechDir {
  const platform = process.platform;
  const bad = speechDirSyntax(raw, platform);
  if (bad) return { ok: false, reason: bad };
  const wanted = resolve(raw as string);
  if (!isAbsolute(wanted)) return { ok: false, reason: 'the folder must be absolute' };

  // The deepest part that exists; what lies below it would be created.
  let existing = wanted;
  const missing: string[] = [];
  for (;;) {
    try { lstatSync(existing); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { ok: false, reason: 'the folder cannot be read' };
    }
    const parent = dirname(existing);
    if (parent === existing) return { ok: false, reason: 'the drive of the folder does not exist' };
    missing.unshift(basename(existing));
    existing = parent;
  }
  if (missing.length > MAX_NEW_LEVELS) return { ok: false, reason: `at most ${MAX_NEW_LEVELS} new folder levels are created` };
  for (const name of missing) {
    if (name.length > 120) return { ok: false, reason: 'a folder name is too long' };
    if (platform === 'win32' && (/[. ]$/.test(name) || WINDOWS_RESERVED.test(name))) return { ok: false, reason: `the name "${name}" is not usable on Windows` };
  }
  const realExisting = realOrNull(existing);
  if (!realExisting) return { ok: false, reason: 'the folder cannot be resolved' };
  try { if (!statSync(realExisting).isDirectory()) return { ok: false, reason: 'the path is a file, not a folder' }; } catch { return { ok: false, reason: 'the folder cannot be read' }; }
  const full = join(realExisting, ...missing);

  const roots = [...deps.projectDirs(), ...(missionCwd ? [missionCwd] : [])]
    .map((dir) => realOrNull(dir))
    .filter((dir): dir is string => !!dir);
  const root = roots.find((dir) => isWithin(full, dir, platform));
  if (!root) {
    return { ok: false, reason: missionCwd
      ? 'the folder is neither inside a registered project nor in the work folder of this mission'
      : 'the folder is not inside a registered project' };
  }
  const ctx: ProtectionContext = { ...deps.context(), projectRoots: [], workDirs: [], ownWorkDirs: [], ownScratchDirs: [], runtimeDirs: [] };
  const protectedReason = protectionRefusal(full, ctx);
  if (protectedReason) return { ok: false, reason: protectedReason };
  const below = relative(root, full).split(sep).filter(Boolean);
  const hit = below.find((name) => SENSITIVE_NAMES.has(name.toLowerCase()));
  if (hit) return { ok: false, reason: `no audio is written into "${hit}" (repository, keys and secrets stay untouched)` };
  return { ok: true, dir: full, exists: missing.length === 0 };
}
