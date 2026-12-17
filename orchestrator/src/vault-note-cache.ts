/**
 * Persistent per-note extracts for the vault graph and disc.
 *
 * Lives under the Timon home (`RUN_DIR`), never in the Obsidian vault. A note
 * is re-read only when its size or mtime changed (or the cache entry is missing
 * the payload the caller needs). Link targets are stored raw; each builder
 * resolves them against the current note set on every run.
 *
 * Graph and disc keep separate maps in one file so one builder never drops the
 * other's entries (their file sets differ: templates, README, …).
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { RUN_DIR } from './paths.js';
import type { DateSource } from './vault-disc-dates.js';

/** Bump when the on-disk shape changes; an older file is ignored (full read). */
export const NOTE_CACHE_FORMAT = 1;

const STAT_CONCURRENCY = 8;

export type NoteCacheKind = 'graph' | 'disc';

export interface GraphNotePayload {
  title: string;
  tags: string[];
  linkTargets: string[];
}

export interface DiscNotePayload {
  label: string;
  folder: string;
  dirs: string[];
  sub: string;
  type: string;
  tags: string[];
  created: string;
  touched: string;
  words: number;
  links: string[];
  aliasKeys: string[];
  dateSource: DateSource;
  /** The daily-notes folder set in Obsidian when `type` was derived; another one means a new read. */
  dailyDir: string;
}

export interface CachedGraphEntry {
  size: number;
  mtimeMs: number;
  payload: GraphNotePayload;
}

export interface CachedDiscEntry {
  size: number;
  mtimeMs: number;
  payload: DiscNotePayload;
}

interface CacheFile {
  format: number;
  vaultRoot: string;
  graph: Record<string, CachedGraphEntry>;
  disc: Record<string, CachedDiscEntry>;
}

export interface NoteStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

/** Reads note text. Tests replace this to count content reads. */
export type NoteTextReader = (absPath: string) => Promise<string>;

/** Stats a note. Tests may replace this; default is `fs.promises.stat`. */
export type NoteStatter = (absPath: string) => Promise<NoteStamp>;

let textReader: NoteTextReader = defaultReadText;
let noteStatter: NoteStatter = defaultStat;
let readCount = 0;

async function defaultReadText(absPath: string): Promise<string> {
  return readFile(absPath, 'utf8');
}

async function defaultStat(absPath: string): Promise<NoteStamp> {
  const st = await stat(absPath);
  return {
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    ctimeMs: Math.round(st.ctimeMs),
  };
}

/** Absolute path of the shared cache file (Timon home, rebuildable). */
export function noteCacheFilePath(): string {
  return join(RUN_DIR, 'vault-note-cache.json');
}

/** How many note bodies the reader has loaded since the last reset (tests). */
export function vaultNoteReadCount(): number {
  return readCount;
}

export function resetVaultNoteReadCount(): void {
  readCount = 0;
}

/**
 * Injects the text reader used when a note must be loaded. Pass `null` to
 * restore the filesystem reader. Counting wrappers call through this.
 */
export function setVaultNoteTextReader(reader: NoteTextReader | null): void {
  textReader = reader ?? defaultReadText;
}

export function setVaultNoteStatter(statter: NoteStatter | null): void {
  noteStatter = statter ?? defaultStat;
}

/** Deletes the on-disk cache so the next build does a full read. */
export function clearNoteCacheFile(): void {
  try {
    unlinkSync(noteCacheFilePath());
  } catch {
    // Missing file is the cleared state.
  }
}

export async function readNoteText(absPath: string): Promise<string> {
  readCount++;
  return textReader(absPath);
}

export async function statNote(absPath: string): Promise<NoteStamp> {
  return noteStatter(absPath);
}

/** True when the cached stamp still matches the file on disk. */
export function stampMatches(
  entry: { size: number; mtimeMs: number } | undefined,
  stamp: Pick<NoteStamp, 'size' | 'mtimeMs'>,
): boolean {
  return !!entry && entry.size === stamp.size && entry.mtimeMs === stamp.mtimeMs;
}

function emptyFile(vaultRoot: string): CacheFile {
  return { format: NOTE_CACHE_FORMAT, vaultRoot, graph: {}, disc: {} };
}

/**
 * Loads the whole cache file for `vaultRoot`. Any problem yields an empty
 * structure — never throws.
 */
export function loadNoteCacheFile(vaultRoot: string): CacheFile {
  if (!vaultRoot) return emptyFile(vaultRoot);
  let raw: string;
  try {
    raw = readFileSync(noteCacheFilePath(), 'utf8');
  } catch {
    return emptyFile(vaultRoot);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return emptyFile(vaultRoot);
  }
  if (!isCacheFile(parsed) || parsed.format !== NOTE_CACHE_FORMAT || parsed.vaultRoot !== vaultRoot) {
    return emptyFile(vaultRoot);
  }
  return parsed;
}

export function loadGraphNoteCache(vaultRoot: string): Map<string, CachedGraphEntry> {
  const file = loadNoteCacheFile(vaultRoot);
  const out = new Map<string, CachedGraphEntry>();
  for (const [rel, entry] of Object.entries(file.graph)) {
    if (isGraphEntry(entry)) out.set(rel, entry);
  }
  return out;
}

export function loadDiscNoteCache(vaultRoot: string): Map<string, CachedDiscEntry> {
  const file = loadNoteCacheFile(vaultRoot);
  const out = new Map<string, CachedDiscEntry>();
  for (const [rel, entry] of Object.entries(file.disc)) {
    if (isDiscEntry(entry)) out.set(rel, entry);
  }
  return out;
}

/**
 * Writes one builder's map into the shared file, leaving the other builder's
 * map intact. Refuses to overwrite when the vault root is missing.
 */
export function saveNoteCacheKind(
  vaultRoot: string,
  kind: NoteCacheKind,
  notes: Map<string, CachedGraphEntry | CachedDiscEntry>,
): void {
  if (!vaultRoot || !existsSync(vaultRoot)) return;

  const current = loadNoteCacheFile(vaultRoot);
  const body: CacheFile = {
    format: NOTE_CACHE_FORMAT,
    vaultRoot,
    graph: kind === 'graph' ? Object.fromEntries(notes as Map<string, CachedGraphEntry>) : current.graph,
    disc: kind === 'disc' ? Object.fromEntries(notes as Map<string, CachedDiscEntry>) : current.disc,
  };
  // Keep the vault root from this write even when the other section was empty.
  body.vaultRoot = vaultRoot;

  const target = noteCacheFilePath();
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.vault-note-cache.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(body)}\n`);
    try {
      renameSync(tmp, target);
    } catch {
      try {
        rmSync(target, { force: true });
      } catch {
        /* best-effort */
      }
      renameSync(tmp, target);
    }
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Stats many absolute paths with a small fixed concurrency. Results keep input
 * order; a failed stat yields `null` at that index.
 */
export async function statNotesLimited(
  absPaths: readonly string[],
  concurrency = STAT_CONCURRENCY,
): Promise<Array<NoteStamp | null>> {
  const limit = Math.min(Math.max(1, concurrency), STAT_CONCURRENCY);
  const out = new Array<NoteStamp | null>(absPaths.length);
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= absPaths.length) return;
      try {
        out[i] = await statNote(absPaths[i]!);
      } catch {
        out[i] = null;
      }
    }
  }
  const n = Math.min(limit, Math.max(1, absPaths.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

function isCacheFile(value: unknown): value is CacheFile {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.format === 'number'
    && typeof v.vaultRoot === 'string'
    && !!v.graph
    && typeof v.graph === 'object'
    && !Array.isArray(v.graph)
    && !!v.disc
    && typeof v.disc === 'object'
    && !Array.isArray(v.disc)
  );
}

function isGraphPayload(value: unknown): value is GraphNotePayload {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.title === 'string'
    && Array.isArray(v.tags)
    && v.tags.every((t) => typeof t === 'string')
    && Array.isArray(v.linkTargets)
    && v.linkTargets.every((t) => typeof t === 'string')
  );
}

function isDiscPayload(value: unknown): value is DiscNotePayload {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const sources = new Set(['frontmatter', 'filename', 'stamp', 'none']);
  return (
    typeof v.label === 'string'
    && typeof v.folder === 'string'
    && Array.isArray(v.dirs)
    && v.dirs.every((d) => typeof d === 'string')
    && typeof v.sub === 'string'
    && typeof v.type === 'string'
    && Array.isArray(v.tags)
    && v.tags.every((t) => typeof t === 'string')
    && typeof v.created === 'string'
    && typeof v.touched === 'string'
    && typeof v.words === 'number'
    && Array.isArray(v.links)
    && v.links.every((t) => typeof t === 'string')
    && Array.isArray(v.aliasKeys)
    && v.aliasKeys.every((t) => typeof t === 'string')
    && typeof v.dailyDir === 'string'
    && typeof v.dateSource === 'string'
    && sources.has(v.dateSource)
  );
}

function isGraphEntry(value: unknown): value is CachedGraphEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.size === 'number' && typeof v.mtimeMs === 'number' && isGraphPayload(v.payload);
}

function isDiscEntry(value: unknown): value is CachedDiscEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.size === 'number' && typeof v.mtimeMs === 'number' && isDiscPayload(v.payload);
}
