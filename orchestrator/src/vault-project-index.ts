/**
 * Project index notes in a PARA-style vault: `60-Projekte/<Project>/00_INDEX.md`.
 * Shared by immediate remember (Part A) and the evening note-link step (Part B).
 * Never invents a project folder or an index note.
 */
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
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

/** Vault-relative path of the project's index note, or null when the name is unsafe. */
export function projectIndexRel(project: string): string | null {
  if (!isSafeProjectName(project)) return null;
  return `${VAULT_PROJECTS_DIR}/${project.trim()}/${PROJECT_INDEX_NAME}`;
}

/**
 * Absolute path of an existing project index inside `root`, or null when the
 * name is unsafe, the note is missing, or a junction/symlink leaves the vault.
 */
export function resolveProjectIndex(root: string, project: string): { abs: string; rel: string } | null {
  if (!isSafeProjectName(project)) return null;
  // The folder's own spelling: the graph compares ids exactly (Wrong: a link to `acme` misses `Acme`).
  const wanted = project.trim().toLowerCase();
  let folders: string[];
  try { folders = readdirSync(join(root, VAULT_PROJECTS_DIR)); } catch { return null; }
  const folder = folders.find((name) => name === project.trim()) ?? folders.find((name) => name.toLowerCase() === wanted);
  const rel = folder ? projectIndexRel(folder) : null;
  if (!rel) return null;
  const abs = resolve(root, ...rel.split('/'));
  try {
    if (!statSync(abs).isFile()) return null;
    const real = realpathSync(abs);
    if (!pathInsideOrSame(root, real)) return null;
    // A junction on a parent that leaves the vault is refused.
    const parentReal = realpathSync(dirname(abs));
    if (!pathInsideOrSame(root, parentReal)) return null;
  } catch {
    return null;
  }
  return { abs, rel };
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
