/**
 * A map of one Obsidian vault for the General: folder counts and the notes
 * other notes link to, then one folder's titles and a single summary line.
 *
 * The picture is cached per vault folder. It stays while the note count and
 * the sum of modification times are unchanged, and while Timon itself has not
 * written (`vaultWriteGeneration`). The disk is re-read at most every 60s; a
 * Timon write drops the picture at once. Note text never leaves this module
 * except as a title and that one line, and the line is dropped when it looks
 * like a secret.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { VAULT_INDEX_NOTE_CAP, walkVaultNotes, walkVaultNotesAsync } from './vault-index.js';
import { parseNoteMeta } from './vault-note-meta.js';
import { VAULT_SKIP_DIRS, pathInsideOrSame } from './vault-root.js';
import { extractWikilinks } from './vault-graph.js';
import {
  VaultError, scanForSecrets, vaultTrustResolver, vaultWriteGeneration, type VaultTrust,
} from './vault.js';

export const VAULT_MAP_BUDGET = 8_000;
export const VAULT_MAP_DEFAULT_LIMIT = 50;
export const VAULT_MAP_MAX_LIMIT = 200;
export const VAULT_MAP_KEY_NOTES = 5;
/** The disk fingerprint is not recomputed more often than this. A Timon write does not wait. */
const CHECK_MS = 60_000;
/** Same byte ceiling as the vault index, so the map and the search see the same notes. */
const MAX_NOTE_BYTES = 1_000_000;
const SUMMARY_CHARS = 140;
const MATTER_LIMIT = 65_536;

export interface VaultMapOptions {
  folder?: string;
  limit?: number;
  offset?: number;
}

export interface VaultMapKeyNote {
  path: string;
  title: string;
  links: number;
}

export interface VaultMapChild {
  path: string;
  notes: number;
}

export interface VaultMapFolder {
  path: string;
  notes: number;
  children: VaultMapChild[];
  keyNotes: VaultMapKeyNote[];
}

export interface VaultMapOverview {
  notes: number;
  truncated: boolean;
  /** Top-level folders left out so the overview stays within {@link VAULT_MAP_BUDGET}. */
  omittedFolders: number;
  /** Notes that sit in those left-out folders. Already included in `notes`. */
  omittedNotes: number;
  folders: VaultMapFolder[];
}

export interface VaultMapListedNote {
  path: string;
  title: string;
  summary: string | null;
  date: string;
  trust: VaultTrust;
  links: number;
}

export interface VaultMapFolderView {
  folder: string;
  notes: VaultMapListedNote[];
  subfolders: VaultMapChild[];
  total: number;
  limit: number;
  offset: number;
}

export type VaultMapResult = VaultMapOverview | VaultMapFolderView;

interface MappedNote {
  rel: string;
  id: string;
  title: string;
  summary: string | null;
  date: string;
  mtimeMs: number;
  trust: VaultTrust;
  links: number;
  parent: string;
}

interface CacheEntry {
  writeGen: number;
  fileCount: number;
  mtimeSum: bigint;
  checkedAt: number;
  /** The walk stopped early or skipped a note, so the picture is not the whole vault. */
  incomplete: boolean;
  notes: MappedNote[];
}

const caches = new Map<string, CacheEntry>();

export function vaultMap(root: string, opts: VaultMapOptions = {}): VaultMapResult {
  const picture = notesFor(root);
  const folder = opts.folder?.trim() ?? '';
  if (!folder || folder === '.') return overview(picture.notes, picture.incomplete);
  const resolved = resolveVaultFolder(root, folder);
  return folderView(picture.notes, resolved, opts.limit, opts.offset);
}

/**
 * Notes changed on disk since `sinceMs`, newest first (the daily briefing). It runs at the first start of
 * a day, on a cold disk: the walk lets other work in between, and only the changed notes are opened.
 */
export async function recentVaultNotes(root: string, sinceMs: number): Promise<{ path: string; title: string; mtimeMs: number }[]> {
  const walk = await walkVaultNotesAsync(cacheKey(root), {
    skipDirs: VAULT_SKIP_DIRS,
    maxNotes: VAULT_INDEX_NOTE_CAP,
    maxNoteBytes: MAX_NOTE_BYTES,
  });
  if (walk.rootMissing) throw new VaultError('path_invalid', 'the vault folder is not a directory');
  const recent = walk.files
    .filter((f) => f.mtimeMs >= sinceMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
  const notes: { path: string; title: string; mtimeMs: number }[] = [];
  for (const file of recent) {
    let text: string;
    try { text = await readFile(file.abs, 'utf8'); } catch { continue; }
    notes.push({ path: file.rel, title: parseNoteMeta(file.rel, text).title, mtimeMs: file.mtimeMs });
  }
  return notes;
}

function notesFor(root: string): { notes: MappedNote[]; incomplete: boolean } {
  const key = cacheKey(root);
  const now = Date.now();
  const writeGen = vaultWriteGeneration();
  const hit = caches.get(key);
  if (hit && hit.writeGen === writeGen && now - hit.checkedAt < CHECK_MS) {
    return { notes: hit.notes, incomplete: hit.incomplete };
  }

  const walk = walkVaultNotes(key, {
    skipDirs: VAULT_SKIP_DIRS,
    maxNotes: VAULT_INDEX_NOTE_CAP,
    maxNoteBytes: MAX_NOTE_BYTES,
  });
  if (walk.rootMissing) throw new VaultError('path_invalid', 'the vault folder is not a directory');
  const incomplete = walk.capped || !walk.complete || walk.skippedLarge > 0;
  let mtimeSum = 0n;
  for (const file of walk.files) mtimeSum += BigInt(file.mtimeMs);
  if (hit && hit.writeGen === writeGen && hit.fileCount === walk.files.length && hit.mtimeSum === mtimeSum) {
    hit.checkedAt = now;
    hit.incomplete = incomplete;
    return { notes: hit.notes, incomplete };
  }
  const notes = buildNotes(walk.files);
  caches.set(key, { writeGen, fileCount: walk.files.length, mtimeSum, checkedAt: now, incomplete, notes });
  return { notes, incomplete };
}

function cacheKey(root: string): string {
  try { return realpathSync(root); } catch { return resolve(root); }
}

function buildNotes(files: { rel: string; abs: string; mtimeMs: number }[]): MappedNote[] {
  const trustOf = vaultTrustResolver();
  const notes: MappedNote[] = [];
  const byId = new Map<string, MappedNote>();
  const byBase = new Map<string, string[]>();
  // Text stays only for the link pass. The cache keeps titles and one line.
  const texts = new Map<string, string>();
  for (const file of files) {
    let text: string;
    try { text = readFileSync(file.abs, 'utf8'); } catch { continue; }
    texts.set(file.rel, text);
    const meta = parseNoteMeta(file.rel, text);
    const lines = frontMatterLines(text);
    const id = file.rel.replace(/\.md$/i, '');
    const note: MappedNote = {
      rel: file.rel,
      id,
      title: meta.title,
      summary: summaryOf(fieldText(lines, 'description'), meta.body),
      date: frontDate(lines) ?? fileDay(file.mtimeMs),
      mtimeMs: file.mtimeMs,
      trust: trustOf(file.rel, sha256(text)),
      links: 0,
      parent: parentOf(file.rel),
    };
    notes.push(note);
    byId.set(id, note);
    const base = baseOf(id);
    const list = byBase.get(base);
    if (list) list.push(id);
    else byBase.set(base, [id]);
  }
  for (const note of notes) {
    const text = texts.get(note.rel);
    if (!text) continue;
    for (const target of extractWikilinks(text)) {
      const resolved = resolveLink(target, byId, byBase, note.parent);
      if (!resolved) continue;
      resolved.links += 1;
    }
  }
  return notes;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function parentOf(rel: string): string {
  const slash = rel.lastIndexOf('/');
  return slash < 0 ? '' : rel.slice(0, slash);
}

function baseOf(id: string): string {
  const slash = id.lastIndexOf('/');
  return slash < 0 ? id : id.slice(slash + 1);
}

/**
 * The same rule as the vault graph: an exact path, else one basename, else
 * the note that shares the writer's folder. An ambiguous name counts for no one.
 */
function resolveLink(
  target: string,
  byId: Map<string, MappedNote>,
  byBase: Map<string, string[]>,
  sourceParent: string,
): MappedNote | null {
  let name = target.trim().replace(/\\/g, '/').replace(/\.md$/i, '');
  if (!name || name.split('/').includes('..')) return null;
  const exact = byId.get(name);
  if (exact) return exact;
  const base = baseOf(name);
  const candidates = byBase.get(base);
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return byId.get(candidates[0]!) ?? null;
  const same = candidates.filter((id) => parentOf(`${id}.md`) === sourceParent);
  if (same.length === 1) return byId.get(same[0]!) ?? null;
  return null;
}

function summaryOf(description: string | null, body: string): string | null {
  const chosen = description ?? kurzLine(body) ?? firstSentence(body);
  if (!chosen) return null;
  const flat = chosen.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  // Scan the whole line, then cut. A secret that starts inside the 140 characters
  // would otherwise survive as a prefix.
  if (scanForSecrets(flat).length > 0) return null;
  const cut = flat.slice(0, SUMMARY_CHARS).trim();
  return cut || null;
}

function kurzLine(body: string): string | null {
  const match = /^Kurz:[ \t]*(.*)$/m.exec(body);
  const text = match?.[1]?.trim() ?? '';
  return text || null;
}

function firstSentence(body: string): string | null {
  const parts: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^#{1,6}[ \t]/.test(trimmed)) continue;
    parts.push(trimmed);
  }
  if (parts.length === 0) return null;
  const text = parts.join(' ');
  const match = /^(.+?[.!?])(?:\s|$)/.exec(text);
  return (match?.[1] ?? text).trim() || null;
}

function fileDay(mtimeMs: number): string {
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

/** `date`, then `created`, then `updated`. A search date also reads other keys; the map does not. */
function frontDate(lines: string[] | null): string | null {
  if (!lines) return null;
  for (const key of ['date', 'created', 'updated']) {
    const text = fieldText(lines, key);
    if (!text) continue;
    const day = /^(\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
    if (day && validDay(day)) return day;
  }
  return null;
}

function validDay(day: string): boolean {
  const parsed = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === day;
}

function frontMatterLines(raw: string): string[] | null {
  let text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  for (;;) {
    text = text.replace(/^(?:[ \t]*\r?\n)+/, '');
    if (!text.startsWith('<!--')) break;
    const end = text.indexOf('-->');
    if (end < 0) return null;
    text = text.slice(end + 3);
  }
  text = text.replace(/^(?:[ \t]*\r?\n)+/, '');
  if (!text.startsWith('---')) return null;
  const openerBreak = text.indexOf('\n');
  const opener = (openerBreak < 0 ? text : text.slice(0, openerBreak)).replace(/\r$/, '');
  if (!/^---[ \t]*$/.test(opener)) return null;
  const after = openerBreak < 0 ? '' : text.slice(openerBreak + 1);
  const lines: string[] = [];
  let size = 0;
  for (const line of after.split('\n')) {
    const stripped = line.replace(/\r$/, '');
    if (/^---[ \t]*$/.test(stripped)) return lines;
    size += stripped.length + 1;
    if (size > MATTER_LIMIT) return null;
    lines.push(stripped);
  }
  return null;
}

function fieldText(lines: string[] | null, key: string): string | null {
  if (!lines) return null;
  const head = new RegExp(`^${key}:[ \\t]*(.*)$`);
  for (let i = 0; i < lines.length; i++) {
    const match = head.exec(lines[i] ?? '');
    if (!match) continue;
    const rest = (match[1] ?? '').trim();
    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j] ?? '';
        if (!/^[ \t]/.test(next)) break;
        parts.push(next.trim());
      }
      const joined = parts.join(' ').trim();
      return joined || null;
    }
    if (rest === '' || rest === 'null' || rest === '~' || rest === '[]' || rest === '{}') return null;
    return unquote(rest);
  }
  return null;
}

function unquote(value: string): string | null {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === 'string' && parsed.trim() ? parsed.trim() : null;
    } catch { return null; }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    const text = value.slice(1, -1).replace(/''/g, "'").trim();
    return text || null;
  }
  const text = value.trim();
  return text || null;
}

function byLinksDatePath(a: MappedNote, b: MappedNote): number {
  return b.links - a.links || b.date.localeCompare(a.date) || a.rel.localeCompare(b.rel);
}

function byKeyNote(a: MappedNote, b: MappedNote): number {
  return b.links - a.links || b.date.localeCompare(a.date) || b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel);
}

function overview(notes: MappedNote[], incomplete: boolean): VaultMapOverview {
  const folders = foldersOf(notes);
  return packOverview(folders, notes.length, incomplete);
}

function foldersOf(notes: MappedNote[]): VaultMapFolder[] {
  const tops = new Map<string, { notes: number; children: Map<string, number> }>();
  for (const note of notes) {
    const top = note.parent === '' ? '' : (note.parent.split('/')[0] ?? '');
    let acc = tops.get(top);
    if (!acc) {
      acc = { notes: 0, children: new Map() };
      tops.set(top, acc);
    }
    acc.notes += 1;
    const parts = note.parent.split('/');
    if (parts.length >= 2 && parts[0] && parts[1]) {
      const child = `${parts[0]}/${parts[1]}`; // portability: a vault-relative path, '/' on every system
      acc.children.set(child, (acc.children.get(child) ?? 0) + 1);
    }
  }
  const folders: VaultMapFolder[] = [];
  for (const [path, acc] of tops) {
    const children = [...acc.children.entries()]
      .map(([child, count]) => ({ path: child, notes: count }))
      .sort((a, b) => b.notes - a.notes || a.path.localeCompare(b.path));
    const pool = notes.filter((note) => path === ''
      ? note.parent === ''
      : note.parent === path || note.parent.startsWith(`${path}/`)); // portability: vault-relative prefix, '/' on every system
    pool.sort(byKeyNote);
    folders.push({
      path,
      notes: acc.notes,
      children,
      keyNotes: pool.slice(0, VAULT_MAP_KEY_NOTES).map((note) => ({
        path: note.rel, title: note.title, links: note.links,
      })),
    });
  }
  return folders;
}

function packOverview(folders: VaultMapFolder[], total: number, forceTruncated: boolean): VaultMapOverview {
  const sorted = folders
    .map((folder) => ({ ...folder, children: [...folder.children], keyNotes: [...folder.keyNotes] }))
    .sort((a, b) => b.notes - a.notes || a.path.localeCompare(b.path));
  if (jsonSize(sorted, total, forceTruncated, 0, 0) <= VAULT_MAP_BUDGET) {
    return body(sorted, total, forceTruncated, 0, 0);
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (jsonSize(sorted, total, true, 0, 0) <= VAULT_MAP_BUDGET) return body(sorted, total, true, 0, 0);
    sorted[i]!.keyNotes = [];
  }
  for (let i = sorted.length - 1; i >= 0; i--) {
    if (jsonSize(sorted, total, true, 0, 0) <= VAULT_MAP_BUDGET) return body(sorted, total, true, 0, 0);
    sorted[i]!.children = [];
  }
  let omittedFolders = 0;
  let omittedNotes = 0;
  while (sorted.length > 0 && jsonSize(sorted, total, true, omittedFolders, omittedNotes) > VAULT_MAP_BUDGET) {
    const dropped = sorted.pop();
    if (!dropped) break;
    omittedFolders += 1;
    omittedNotes += dropped.notes;
  }
  return body(sorted, total, true, omittedFolders, omittedNotes);
}

function body(
  folders: VaultMapFolder[],
  notes: number,
  truncated: boolean,
  omittedFolders: number,
  omittedNotes: number,
): VaultMapOverview {
  return { notes, truncated, omittedFolders, omittedNotes, folders };
}

function jsonSize(
  folders: VaultMapFolder[],
  notes: number,
  truncated: boolean,
  omittedFolders: number,
  omittedNotes: number,
): number {
  return JSON.stringify(body(folders, notes, truncated, omittedFolders, omittedNotes)).length;
}

function folderView(notes: MappedNote[], folder: string, limit: number | undefined, offset: number | undefined): VaultMapFolderView {
  const direct = notes.filter((note) => note.parent === folder).sort(byLinksDatePath);
  const pageLimit = clampLimit(limit);
  const pageOffset = clampOffset(offset);
  const subfolders = new Map<string, number>();
  const prefix = folder === '' ? '' : `${folder}/`; // portability: vault-relative prefix, '/' on every system
  for (const note of notes) {
    if (folder === '') {
      if (note.parent === '') continue;
      const child = note.parent.split('/')[0] ?? '';
      if (!child) continue;
      subfolders.set(child, (subfolders.get(child) ?? 0) + 1);
      continue;
    }
    if (!note.parent.startsWith(prefix)) continue;
    const rest = note.parent.slice(prefix.length);
    const child = rest.split('/')[0] ?? '';
    if (!child) continue;
    const path = `${folder}/${child}`; // portability: a vault-relative path, '/' on every system
    subfolders.set(path, (subfolders.get(path) ?? 0) + 1);
  }
  return {
    folder,
    notes: direct.slice(pageOffset, pageOffset + pageLimit).map((note) => ({
      path: note.rel,
      title: note.title,
      summary: note.summary,
      date: note.date,
      trust: note.trust,
      links: note.links,
    })),
    subfolders: [...subfolders.entries()]
      .map(([path, count]) => ({ path, notes: count }))
      .sort((a, b) => b.notes - a.notes || a.path.localeCompare(b.path)),
    total: direct.length,
    limit: pageLimit,
    offset: pageOffset,
  };
}

function clampLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return VAULT_MAP_DEFAULT_LIMIT;
  const whole = Math.floor(value);
  if (whole < 1) return VAULT_MAP_DEFAULT_LIMIT;
  return Math.min(VAULT_MAP_MAX_LIMIT, whole);
}

function clampOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

/**
 * A folder inside the vault: relative, no `..`, no absolute path, no skipped
 * folder. On Windows the name matches regardless of case; the returned path
 * keeps the casing stored on disk.
 */
function resolveVaultFolder(root: string, folder: string): string {
  if (folder.includes('\0')) throw new VaultError('path_invalid', 'a folder path is required');
  const norm = folder.trim().replace(/\\/g, '/');
  if (isAbsolute(norm) || /^[A-Za-z]:/.test(norm) || norm.startsWith('/')) {
    throw new VaultError('path_outside_vault', 'the path must be relative to the vault');
  }
  const parts = norm.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) return '';
  if (parts.some((part) => part === '..')) throw new VaultError('path_outside_vault', 'the path leaves the vault');
  const fold = process.platform === 'win32';
  if (parts.some((part) => VAULT_SKIP_DIRS.has(fold ? part.toLowerCase() : part))) {
    throw new VaultError('path_protected', 'that folder of the vault is protected');
  }
  let dir: string;
  try { dir = realpathSync(root); } catch { throw new VaultError('path_invalid', 'the vault folder is not a directory'); }
  const resolved: string[] = [];
  for (const part of parts) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch {
      throw new VaultError('path_invalid', 'that folder is not in the vault');
    }
    const hit = entries.find((entry) => !entry.isSymbolicLink() && entry.isDirectory()
      && (fold ? entry.name.toLowerCase() === part.toLowerCase() : entry.name === part));
    if (!hit) throw new VaultError('path_invalid', 'that folder is not in the vault');
    if (VAULT_SKIP_DIRS.has(hit.name) || (fold && VAULT_SKIP_DIRS.has(hit.name.toLowerCase()))) {
      throw new VaultError('path_protected', 'that folder of the vault is protected');
    }
    dir = join(dir, hit.name);
    resolved.push(hit.name);
  }
  let real: string;
  try { real = realpathSync(dir); } catch { throw new VaultError('path_invalid', 'the path cannot be resolved'); }
  let rootReal: string;
  try { rootReal = realpathSync(root); } catch { rootReal = resolve(root); }
  if (!pathInsideOrSame(rootReal, real)) throw new VaultError('path_outside_vault', 'the path leaves the vault through a link');
  return resolved.join('/'); // portability: a vault-relative path, '/' on every system
}
