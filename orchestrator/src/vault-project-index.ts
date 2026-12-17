/**
 * Project index notes in a PARA-style vault: `60-Projekte/<Project>/00_INDEX.md`, or else the folder
 * note `60-Projekte/<Project>/<Project>.md`.
 * Shared by immediate remember (Part A) and the evening note-link step (Part B).
 * Never invents a project folder or an index note.
 */
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { VAULT_SKIP_DIRS, pathInsideOrSame } from './vault-root.js';

/** Vault-relative folder that holds one project and its `00_INDEX.md`. */
export const VAULT_PROJECTS_DIR = '60-Projekte';
export const PROJECT_INDEX_NAME = '00_INDEX.md';

/**
 * A project folder name: letters (including Latin-1 `\u00C0-\u00FF`), digits, spaces,
 * `_`, `-`, `.` in the middle. No path separators, no leading dot, no `..`.
 */
const PROJECT_NAME_RE = /^(?!^\.|\.\.)[A-Za-z0-9][A-Za-z0-9 ._\u00C0-\u00FF-]{0,118}$/;

/** True when `name` is a safe single-segment project folder name. */
export function isSafeProjectName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return false;
  if (trimmed === '.' || trimmed === '..' || trimmed.startsWith('.')) return false;
  return PROJECT_NAME_RE.test(trimmed);
}

/** One spelling for `Gie\u00DFplan`, `giessplan`, `Claude Code` and `claude-code`. */
function projectKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase()
    .replace(/\u00E4/g, 'ae').replace(/\u00F6/g, 'oe').replace(/\u00FC/g, 'ue').replace(/\u00DF/g, 'ss')
    .replace(/[\s_.-]+/g, '-');
}

/** The project folders `project` can mean, best first: the same name, then the longest one it extends (`acme-2`). */
function projectFolders(root: string, project: string): string[] {
  let names: string[];
  try { names = readdirSync(join(root, VAULT_PROJECTS_DIR)).filter(isSafeProjectName); } catch { return []; }
  const key = projectKey(project);
  const exact = names.filter((name) => name === project.trim());
  const same = exact.length ? exact : names.filter((name) => projectKey(name) === key);
  if (same.length) return same.slice(0, 1);
  return names.filter((name) => key.startsWith(`${projectKey(name)}-`))
    .sort((x, y) => projectKey(y).length - projectKey(x).length).slice(0, 1);
}

/**
 * The existing index note of a project inside `root`, spelled like on disk because the graph compares
 * ids exactly (Wrong: a link to `acme` misses `Acme`). Null when the name is unsafe, there is no such
 * note, or a junction/symlink leaves the vault.
 */
export function resolveProjectIndex(root: string, project: string): { abs: string; rel: string } | null {
  if (!isSafeProjectName(project)) return null;
  for (const folder of projectFolders(root, project)) {
    for (const file of [PROJECT_INDEX_NAME, `${folder}.md`]) {
      const abs = join(root, VAULT_PROJECTS_DIR, folder, file);
      try {
        if (!statSync(abs).isFile()) continue;
        // The note or a parent may be a link that leaves the vault.
        if (!pathInsideOrSame(root, realpathSync(abs)) || !pathInsideOrSame(root, realpathSync(dirname(abs)))) continue;
      } catch { continue; }
      return { abs, rel: `${VAULT_PROJECTS_DIR}/${folder}/${file}` }; // portability: a vault-relative id, always with /
    }
  }
  return null;
}

/** Wikilink target (no `.md`) of the project's existing index, spelled like its folder; null when there is none. */
export function projectIndexWikilink(root: string, project: string): string | null {
  return resolveProjectIndex(root, project)?.rel.replace(/\.md$/i, '') ?? null;
}

/**
 * Project name inferred from a vault-relative note path under `60-Projekte/`,
 * or null when the path is not a project note (or is the index itself).
 */
export function projectFromNotePath(rel: string): string | null {
  const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length < 2) return null;
  if (parts[0] !== VAULT_PROJECTS_DIR) return null;
  const name = parts[1]!;
  if (!isSafeProjectName(name)) return null;
  if (parts.length === 3 && parts[2]!.toLowerCase() === PROJECT_INDEX_NAME.toLowerCase()) return null;
  return name;
}

/** True when any path segment is a skipped, hidden or tool folder. */
export function notePathForbidden(rel: string): boolean {
  const parts = rel.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.some((p) => VAULT_SKIP_DIRS.has(p) || p.startsWith('.') || p.startsWith('_'));
}

/** Front-matter project claim: `gilt_fuer` or `project`, plain string only. */
export function projectFromFrontMatter(data: Record<string, string>): string | null {
  for (const key of ['gilt_fuer', 'project']) {
    const raw = data[key];
    if (typeof raw !== 'string') continue;
    let value = raw.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    // YAML list form is not a single project claim.
    if (!value || value.startsWith('[') || value.startsWith('-')) continue;
    if (isSafeProjectName(value)) return value.trim();
  }
  return null;
}

/** Basename without extension, for matching a named note in text. */
export function noteBasename(rel: string): string {
  return basename(rel.replace(/\\/g, '/'), '.md');
}

/** Platform-native relative id as the vault graph uses it (no `.md`). */
export function noteIdFromRel(rel: string): string {
  const native = rel.replace(/\\/g, sep).replace(/\.md$/i, '');
  return native;
}

/** Vault-relative path with `/`, from a graph node id. */
export function relFromNoteId(id: string): string {
  return `${id.replace(/\\/g, '/')}.md`;
}

/** Relative path of `abs` under `root` with `/`, or null when outside. */
export function vaultRelOf(root: string, abs: string): string | null {
  const rel = relative(root, abs);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) return null;
  return rel.split(sep).join('/');
}
