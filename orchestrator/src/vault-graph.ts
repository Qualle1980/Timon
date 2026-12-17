import { existsSync, realpathSync, type FSWatcher, readFileSync, statSync, watch } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { VAULT_SKIP_DIRS, configuredVaultRoot } from './vault-root.js';
import {
  type CachedGraphEntry,
  type GraphNotePayload,
  type NoteStamp,
  loadGraphNoteCache,
  readNoteText,
  saveNoteCacheKind,
  stampMatches,
  statNotesLimited,
} from './vault-note-cache.js';

let VAULT_ROOT = '';
let watcher: FSWatcher | null = null;
function refreshRoot(): void {
  const root = configuredVaultRoot();
  if (root === VAULT_ROOT) return;
  stopWatcher();
  cachedGraph = null;
  building = null;
  generation++;
  VAULT_ROOT = root;
}

export interface NoteNode {
  id: string;
  title: string;
  folder: string;
  tags: string[];
  degree: number;
  mtime: number;
}

interface Link {
  source: string;
  target: string;
}

export interface VaultGraph {
  nodes: NoteNode[];
  links: Link[];
  stats: { noteCount: number; linkCount: number; generatedAt: number };
}

// --- Front matter ---

function parseFrontMatter(content: string): { data: Record<string, string>; body: string } {
  if (!content.startsWith('---\n')) return { data: {}, body: content };
  const end = content.indexOf('\n---\n', 4);
  if (end === -1) return { data: {}, body: content };

  const fm = content.slice(4, end);
  const body = content.slice(end + 5);
  const data: Record<string, string> = {};

  for (const line of fm.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    data[key] = value;
  }

  return { data, body };
}

function parseTags(raw: string): string[] {
  const match = raw.match(/^\[(.*)\]$/);
  if (!match) return [];
  return match[1]!.split(',').map((t) => t.trim()).filter(Boolean);
}

// --- Wikilinks ---

const WIKILINK_RE = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;

export function extractWikilinks(content: string): string[] {
  const targets: string[] = [];
  let match: RegExpExecArray | null;
  WIKILINK_RE.lastIndex = 0;
  while ((match = WIKILINK_RE.exec(content)) !== null) {
    // `[[note#heading]]` / `[[note^blockid]]` point to the same note: without this
    // strip, the basename becomes "note#heading" and the link is dropped.
    const t = match[1]!.split(/[#^]/)[0]!.trim();
    if (t) targets.push(t);
  }
  return targets;
}

// --- Resolution ---

export function resolveWikilink(
  target: string,
  nodeMap: Map<string, NoteNode>,
  basenameIndex: Map<string, string[]>,
  sourceId: string,
): string | null {
  // Exact match on relative path (e.g. "wiki/projects/timon/foo"). Node ids
  // use the platform's separator; Obsidian writes `/`, a note written on
  // Windows may hold `\`, so either one stands for it.
  const native = target.replace(/[\\/]/g, sep);
  if (nodeMap.has(native)) return native;

  // Basename match
  const bn = basename(target);
  if (!bn) return null;

  const candidates = basenameIndex.get(bn);
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0]!;

  // Multiple candidates: prefer same folder as source
  const sourceFolder = dirname(sourceId);
  for (const c of candidates) {
    if (dirname(c) === sourceFolder) return c;
  }

  // Ambiguous: skip
  return null;
}

// --- Graph builder ---

/** Notes read between two yields to the event loop: small enough that a request never waits long. */
const NOTES_PER_SLICE = 25;

const yieldToLoop = (): Promise<void> => new Promise((done) => setImmediate(done));

/** True when a folder holds copies, not notes (`backups`, search mirrors, dot folders). */
function skippedFolder(name: string): boolean {
  return name.startsWith('.') || VAULT_SKIP_DIRS.has(name) || VAULT_SKIP_DIRS.has(name.toLowerCase());
}

/** True when a path relative to the vault lies in a skipped folder (watcher events). */
export function inSkippedFolder(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/);
  parts.pop();
  return parts.some((part) => part !== '' && skippedFolder(part));
}

/** The `.md` files of the vault, relative to it, without descending into skipped folders. */
async function listNotes(root: string): Promise<string[]> {
  const notes: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skippedFolder(entry.name)) stack.push(abs);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        notes.push(relative(root, abs));
      }
    }
  }
  return notes;
}

/** Cache key: vault-relative path with `/` and a `.md` suffix. */
function cacheKeyFromRel(relPath: string): string {
  const posix = relPath.split(/[\\/]/).join('/');
  return posix.endsWith('.md') ? posix : `${posix}.md`;
}

function graphPayloadFromContent(content: string, relPath: string): GraphNotePayload {
  const { data } = parseFrontMatter(content);
  return {
    title: data['title'] ?? basename(relPath, '.md'),
    tags: data['tags'] ? parseTags(data['tags']) : [],
    linkTargets: extractWikilinks(content),
  };
}

/** Path -> size and mtime, to tell whether the vault moved while it was read. */
function stampKeys(files: readonly string[], stamps: readonly (NoteStamp | null)[]): Map<string, string> {
  const out = new Map<string, string>();
  files.forEach((rel, i) => {
    const stamp = stamps[i];
    if (stamp) out.set(rel, `${stamp.size}:${stamp.mtimeMs}`);
  });
  return out;
}

/** True when a note was added, removed or changed since `before` was taken. */
async function vaultMoved(root: string, before: ReadonlyMap<string, string>): Promise<boolean> {
  const files = await listNotes(root);
  const now = stampKeys(files, await statNotesLimited(files.map((rel) => join(root, rel))));
  if (now.size !== before.size) return true;
  for (const [rel, stamp] of now) if (before.get(rel) !== stamp) return true;
  return false;
}

/**
 * Reads changed notes (size/mtime) and links them. Asynchronous and sliced: the walk of a large
 * vault on a USB disk took 75 to 255 s and, done in one synchronous run, froze the daemon for that
 * long (the app lost its requests with ECONNRESET, 14/12/2026). Copy folders are skipped: in a
 * personal vault they held 83 % of the notes. Unchanged notes reuse extracts from the Timon-home
 * cache; wikilink targets are resolved fresh against the current note set.
 */
async function buildGraph(root: string): Promise<{ graph: VaultGraph; stamps: ReadonlyMap<string, string> }> {
  const nodes: NoteNode[] = [];
  const nodeMap = new Map<string, NoteNode>();
  const basenameIndex = new Map<string, string[]>();
  /** Raw link targets per source id — resolved after every node is known. */
  const linkTargetsById = new Map<string, string[]>();

  const files = await listNotes(root);
  const previous = loadGraphNoteCache(root);
  const nextCache = new Map<string, CachedGraphEntry>();

  const absPaths = files.map((rel) => join(root, rel));
  const stamps = await statNotesLimited(absPaths);
  const seen = stampKeys(files, stamps);

  let sinceYield = 0;
  for (let i = 0; i < files.length; i++) {
    if (++sinceYield >= NOTES_PER_SLICE) { sinceYield = 0; await yieldToLoop(); }
    const relPath = files[i]!;
    const absPath = absPaths[i]!;
    const stamp = stamps[i];
    if (!stamp) continue;

    const key = cacheKeyFromRel(relPath);
    const prior = previous.get(key);
    let payload: GraphNotePayload;

    if (stampMatches(prior, stamp) && prior) {
      payload = prior.payload;
      nextCache.set(key, {
        size: stamp.size,
        mtimeMs: stamp.mtimeMs,
        payload: prior.payload,
      });
    } else {
      let content: string;
      try {
        content = await readNoteText(absPath);
      } catch {
        // Unreadable: not cached and not shown as an empty note.
        continue;
      }
      payload = graphPayloadFromContent(content, relPath);
      nextCache.set(key, {
        size: stamp.size,
        mtimeMs: stamp.mtimeMs,
        payload,
      });
    }

    const id = relPath.replace(/\.md$/, '');
    const segments = relPath.split(sep);
    const folder = segments.length > 1 ? (segments[0] ?? '') : '';
    const node: NoteNode = {
      id,
      title: payload.title,
      folder,
      tags: payload.tags,
      degree: 0,
      mtime: stamp.mtimeMs,
    };
    nodes.push(node);
    nodeMap.set(id, node);
    linkTargetsById.set(id, payload.linkTargets);

    const bn = basename(relPath, '.md');
    const existing = basenameIndex.get(bn);
    if (existing) {
      existing.push(id);
    } else {
      basenameIndex.set(bn, [id]);
    }
  }

  if (existsSync(root)) {
    saveNoteCacheKind(root, 'graph', nextCache);
  }

  const links: Link[] = [];
  const linkSet = new Set<string>();

  sinceYield = 0;
  for (const [sourceId, targets] of linkTargetsById) {
    if (++sinceYield >= NOTES_PER_SLICE * 8) { sinceYield = 0; await yieldToLoop(); }
    for (const target of targets) {
      const resolved = resolveWikilink(target, nodeMap, basenameIndex, sourceId);
      if (!resolved) continue;

      const key = `${sourceId}->${resolved}`;
      if (linkSet.has(key)) continue;
      linkSet.add(key);

      links.push({ source: sourceId, target: resolved });
    }
  }

  for (const link of links) {
    const src = nodeMap.get(link.source);
    const tgt = nodeMap.get(link.target);
    if (src) src.degree++;
    if (tgt) tgt.degree++;
  }

  const graph: VaultGraph = {
    nodes,
    links,
    stats: {
      noteCount: nodes.length,
      linkCount: links.length,
      generatedAt: Date.now(),
    },
  };
  return { graph, stamps: seen };
}

// --- Cache + invalidation ---

let cachedGraph: VaultGraph | null = null;
/** The walk in progress, shared by every caller that asks meanwhile: one walk at a time. */
let building: Promise<VaultGraph> | null = null;
/** Bumped when the cache is dropped: a walk that started before must not refill it with old notes. */
let generation = 0;
let watchInitialized = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;

function invalidateCache(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    cachedGraph = null;
    building = null;
    generation++;
  }, 2000);
}

/**
 * Drops the in-memory graph so the next get rebuilds. The on-disk note cache
 * still applies (tests prove a second walk reads no unchanged note).
 */
export function dropVaultGraphMemory(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  cachedGraph = null;
  building = null;
  generation++;
}

function stopWatcher(): void {
  watcher?.close();
  watcher = null;
  watchInitialized = false;
}

function initWatcher(): void {
  if (watchInitialized) return;
  if (!VAULT_ROOT) return;
  try {
    watcher = watch(VAULT_ROOT, { recursive: true }, (_event, filename) => {
      // A backup written into the vault is not a note of the graph: no new walk for it.
      if (filename && inSkippedFolder(String(filename))) return;
      invalidateCache();
    });
    // Flag set only on success: if the vault is missing at the first
    // call, the next call retries the watch instead of staying deaf for life.
    watchInitialized = true;
  } catch {
    // Vault inaccessible — graph stays empty, no crash
  }
}

export interface VaultNote {
  id: string;
  title: string;
  folder: string;
  content: string;
  mtime: number;
}

/**
 * Reads a vault note by its id (= relative path without `.md`).
 * Returns null if the note does not exist or if the id leaves the vault.
 */
export function getVaultNote(id: string): VaultNote | null {
  refreshRoot();
  if (!VAULT_ROOT) return null;
  // The id comes from the URL: without this bound, `../../.ssh/id_rsa` would be readable.
  let absPath: string;
  try { absPath = realpathSync(resolve(VAULT_ROOT, `${id}.md`)); } catch { return null; }
  if (absPath !== join(VAULT_ROOT, `${id}.md`) || !absPath.startsWith(VAULT_ROOT + sep)) {
    return null;
  }

  let content: string;
  let mtime: number;
  try {
    content = readFileSync(absPath, 'utf8');
    mtime = statSync(absPath).mtimeMs;
  } catch {
    return null;
  }

  const { data } = parseFrontMatter(content);
  const segments = id.split(sep);
  return {
    id,
    title: data['title'] ?? basename(id),
    folder: segments.length > 1 ? (segments[0] ?? '') : '',
    content,
    mtime,
  };
}

/**
 * Builds and caches the graph in the background after the daemon starts, so the Brain view's
 * first open reads the cached graph. Returns the number of notes; 0 without a vault.
 */
export async function warmVaultGraph(): Promise<number> {
  const started = Date.now();
  const graph = await getVaultGraph();
  if (graph.stats.noteCount > 0) console.log(`[vault] graph ready: notes=${graph.stats.noteCount} ms=${Date.now() - started}`);
  return graph.stats.noteCount;
}

export async function getVaultGraph(): Promise<VaultGraph> {
  refreshRoot();
  if (!VAULT_ROOT) return { nodes: [], links: [], stats: { noteCount: 0, linkCount: 0, generatedAt: Date.now() } };
  if (cachedGraph) {
    initWatcher();
    return cachedGraph;
  }
  if (!building) {
    const root = VAULT_ROOT;
    const startedAt = generation;
    // Watching while a cooperative walk stats/reads many notes aborts libuv on
    // Windows (`fs-event.c`). The disc path closes for the same reason.
    stopWatcher();
    const walk = buildGraph(root).then(async ({ graph, stamps }) => {
      // An empty graph almost always comes from an unavailable vault: we do not
      // cache it, otherwise the orchestrator has to be restarted to get out of it.
      if (generation === startedAt && root === VAULT_ROOT && graph.stats.noteCount > 0) {
        cachedGraph = graph;
        // Nobody watched during the walk: a note changed meanwhile drops this graph like a watcher event would.
        if (await vaultMoved(root, stamps).catch(() => false) && generation === startedAt) invalidateCache();
      }
      return graph;
    }).finally(() => {
      if (building === walk) building = null;
      if (VAULT_ROOT === root) initWatcher();
    });
    building = walk;
  }
  return building;
}
