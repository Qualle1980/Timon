/**
 * Live payload of the vault-graph disc (luke321/vault-graph).
 *
 * Filesystem crawl of the knowledge vault, same shape as `src/build-graph.mjs`:
 * indexed nodes + edges {s,t,w}. Distinct from `vault-graph.ts` (cockpit 3D graph).
 */
import {
  type FSWatcher,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  watch,
} from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { VAULT_SKIP_DIRS, configuredVaultRoot } from './vault-root.js';
import {
  dateTally,
  localDay,
  resolveCreated,
  type DateSource,
  type DateTally,
} from './vault-disc-dates.js';
import {
  type CachedDiscEntry,
  type DiscNotePayload,
  loadDiscNoteCache,
  readNoteText,
  saveNoteCacheKind,
  stampMatches,
  statNotesLimited,
} from './vault-note-cache.js';

/** Notes read between two yields to the event loop (same slice as the cockpit graph). */
const NOTES_PER_SLICE = 25;
const yieldToLoop = (): Promise<void> => new Promise((done) => setImmediate(done));


function vaultRoot(): string {
  return configuredVaultRoot();
}

export interface VaultDiscNode {
  id: string;
  label: string;
  folder: string;
  dirs: string[];
  sub: string;
  type: string;
  tags: string[];
  created: string;
  touched: string;
  words: number;
  deg: number;
  ghost?: boolean;
}

export interface VaultDiscEdge {
  s: number;
  t: number;
  w: number;
}

export interface VaultDiscData {
  vault: string;
  generated: string;
  nodes: VaultDiscNode[];
  edges: VaultDiscEdge[];
  stats: {
    files: number;
    nodes: number;
    edges: number;
    unresolved: number;
    orphans: number;
    dates: DateTally;
    templatesExcluded: boolean;
    ghostsIncluded: boolean;
  };
}

type FmValue = string | string[];
type FrontMatter = Record<string, FmValue>;

const MONTHISH = /^\d{4}(?:[-_ ]?(?:\d{2}|Q[1-4]|W\d{1,2}))?$/i;
const TYPE_ALIAS: Record<string, string> = {
  people: 'person',
  person: 'person',
  'zettel/permanent': 'zettel',
  'zettel/fleeting': 'zettel',
  'zettel/literature': 'zettel',
};
const SKIP_FILES = new Set(['claude.md', 'readme.md', 'license.md']);

const WIKILINK = /!?\[\[([^\[\]|#^]+)(?:[#^][^\[\]|]*)?(?:\|[^\[\]]*)?\]\]/g;
const MDLINK = /\[[^\]]*\]\(([^)\s]+\.md)(?:\s[^)]*)?\)/g;

function emptyDisc(): VaultDiscData {
  return {
    vault: 'vault',
    generated: formatGenerated(new Date()),
    nodes: [],
    edges: [],
    stats: {
      files: 0,
      nodes: 0,
      edges: 0,
      unresolved: 0,
      orphans: 0,
      dates: dateTally(),
      templatesExcluded: true,
      ghostsIncluded: false,
    },
  };
}

function formatGenerated(d: Date): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function readJson(rel: string): unknown {
  try {
    return JSON.parse(readFileSync(join(vaultRoot(), rel), 'utf8')) as unknown;
  } catch {
    return null;
  }
}

function asFolder(value: unknown): string {
  return typeof value === 'string' && value.trim() ? norm(value) : '';
}

function templateDirs(): string[] {
  const out = new Set<string>();
  const core = readJson('.obsidian/templates.json');
  if (core && typeof core === 'object' && 'folder' in core) {
    const folder = asFolder((core as { folder?: unknown }).folder);
    if (folder) out.add(folder);
  }
  const templater = readJson('.obsidian/plugins/templater-obsidian/data.json');
  if (templater && typeof templater === 'object' && 'templates_folder' in templater) {
    const folder = asFolder((templater as { templates_folder?: unknown }).templates_folder);
    if (folder) out.add(folder);
  }
  if (out.size === 0 && existsSync(join(vaultRoot(), 'templates'))) {
    out.add('templates');
  }
  return [...out];
}

function dailyDir(): string {
  const dn = readJson('.obsidian/daily-notes.json');
  if (dn && typeof dn === 'object' && 'folder' in dn) {
    return asFolder((dn as { folder?: unknown }).folder);
  }
  return '';
}

export function norm(s: string): string {
  return String(s).split(/[\\/]/).filter(Boolean).join('/');
}

export function under(rel: string, dir: string): boolean {
  return Boolean(dir) && (rel === dir || rel.startsWith(`${dir}/`)); // portability: vault-relative posix path (relativePosix)
}

function unquote(s: string): string {
  return String(s).trim().replace(/^["']|["']$/g, '').trim();
}

export function parseFrontmatter(raw: string): { fm: FrontMatter; body: string } {
  const text = raw.replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return { fm: {}, body: text };
  const fm: FrontMatter = {};
  const block = m[1] ?? '';
  const lines = block.split(/\r?\n/);
  let key: string | null = null;
  for (const line of lines) {
    const li = /^\s*-\s+(.*)$/.exec(line);
    if (li && key) {
      const cur = fm[key];
      const item = unquote(li[1] ?? '');
      if (Array.isArray(cur)) cur.push(item);
      else fm[key] = [item];
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    key = kv[1] ?? null;
    if (!key) continue;
    const v = (kv[2] ?? '').trim();
    if (v === '') {
      fm[key] = [];
      continue;
    }
    if (v.startsWith('[') && v.endsWith(']')) {
      fm[key] = v
        .slice(1, -1)
        .split(',')
        .map(unquote)
        .filter(Boolean);
    } else {
      fm[key] = unquote(v);
    }
  }
  return { fm, body: text.slice(m[0].length) };
}

function stripCode(s: string): string {
  return s
    .replace(/^```[\s\S]*?^```/gm, '\n')
    .replace(/^~~~[\s\S]*?^~~~/gm, '\n')
    .replace(/`[^`\n]*`/g, ' ');
}

function scan(text: string, re: RegExp, out: string[]): void {
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1] ?? '';
    try {
      const decoded = decodeURIComponent(raw).trim();
      if (decoded) out.push(decoded);
    } catch {
      const t = raw.trim();
      if (t) out.push(t);
    }
  }
}

export function mineLinks(body: string, fm: FrontMatter): string[] {
  const out: string[] = [];
  const clean = stripCode(body);
  scan(clean, WIKILINK, out);
  scan(clean, MDLINK, out);
  for (const v of Object.values(fm)) {
    const values = Array.isArray(v) ? v : [v];
    for (const s of values) {
      if (typeof s === 'string' && s.includes('[[')) scan(s, WIKILINK, out);
    }
  }
  return out;
}

function deNumber(s: string): string {
  return String(s).replace(/^[\s\d._)\-]+/, '').trim();
}

function slug(s: string): string {
  return deNumber(s).toLowerCase().replace(/[\s_]+/g, '-');
}

function singular(s: string): string {
  return s.replace(/ies$/, 'y').replace(/([^aeious])s$/, '$1');
}

const VAULT_ROOT_FOLDER = '(vault root)';
const WIKI_NS = 'wiki';
/** Universes that, in a PARA vault, would be root folders. In
 *  this layout they live under `wiki/`: without lifting them up, ~90% of the notes
 *  share the colour of the first segment and the disc is monochrome. */
const WIKI_PROMOTED = new Set(['projects', 'perso']);
/** Bucket whose every subfolder becomes a group of its own. The disc only
 *  colours the root groups — a subfolder only inherits a shade of
 *  its parent, over four steps shared beyond that. Without this lift, the 24
 *  projects share four shades of the same colour. */
const OWN_GROUP_BUCKET = 'projects';

/** Index of the path segment that carries the group, 0 = first segment. */
function promoDepth(seg: string[]): number {
  if (seg[0] !== WIKI_NS) return 0;
  const bucket = seg[1];
  if (!bucket || !WIKI_PROMOTED.has(bucket) || seg.length <= 2) return 0;
  // `wiki/projects/timon.md` has no folder of its own: it stays in `projects`.
  if (bucket === OWN_GROUP_BUCKET && seg.length > 3) return 2;
  return 1;
}

export function paraFolder(relPath: string): string {
  const seg = relPath.split('/');
  if (seg.length <= 1) return VAULT_ROOT_FOLDER;
  return seg[promoDepth(seg)] ?? VAULT_ROOT_FOLDER;
}

export function paraDirs(relPath: string, flatMonths = false): string[] {
  const parts = relPath.split('/');
  const seg = parts.slice(promoDepth(parts) + 1, -1);
  const out: string[] = [];
  for (let i = 0; i < seg.length; i++) {
    const part = seg[i] ?? '';
    if (MONTHISH.test(part)) {
      if (i === 0 && !flatMonths) out.push(part);
      break;
    }
    out.push(part);
  }
  return out;
}

export function inferType(
  fm: FrontMatter,
  relPath: string,
  tags: string[],
  daily: string,
  isTpl: (rel: string) => boolean,
): string {
  const raw = typeof fm.type === 'string' ? fm.type.toLowerCase() : '';
  if (raw) return TYPE_ALIAS[raw] ?? raw;
  if (tags.includes('daily-note')) return 'daily';
  if (under(relPath, daily)) return 'daily';
  if (isTpl(relPath)) return 'template';

  const dirs = relPath.split('/').slice(0, -1).filter(Boolean);
  const named = dirs.filter((d) => !MONTHISH.test(d));
  const pick = named.length ? named[named.length - 1] : dirs[0];
  const type = pick ? singular(slug(pick)) : '';
  return type || 'note';
}

function skippedDir(name: string): boolean {
  return name.startsWith('.') || VAULT_SKIP_DIRS.has(name);
}

/** Absolute `.md` paths under `dir`, using Dirent so the walk needs no extra lstat. */
function walkSync(dir: string, acc: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skippedDir(entry.name)) walkSync(p, acc);
    } else if (
      entry.isFile()
      && entry.name.toLowerCase().endsWith('.md')
      && !SKIP_FILES.has(entry.name.toLowerCase())
    ) {
      acc.push(p);
    }
  }
  return acc;
}

async function walkAsync(dir: string, acc: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skippedDir(entry.name)) await walkAsync(p, acc);
    } else if (
      entry.isFile()
      && entry.name.toLowerCase().endsWith('.md')
      && !SKIP_FILES.has(entry.name.toLowerCase())
    ) {
      acc.push(p);
    }
  }
  return acc;
}

function flattenFmList(v: FmValue | undefined): string[] {
  if (v === undefined) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr
    .flatMap((t) => String(t).split(/[,\s]+/))
    .map((t) => t.replace(/^#/, '').trim())
    .filter(Boolean);
}

function relativePosix(abs: string): string {
  const root = vaultRoot();
  const rel = abs.startsWith(root + sep)
    ? abs.slice(root.length + 1)
    : abs;
  return rel.split('\\').join('/');
}

interface RawNote {
  id: string;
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
}

function noteFromRaw(
  abs: string,
  raw: string,
  ctimeMs: number,
  mtimeMs: number,
  daily: string,
  isTpl: (rel: string) => boolean,
  dates: ReturnType<typeof dateTally>,
): { note: RawNote; aliasKeys: string[]; dateSource: DateSource } {
  const relPath = relativePosix(abs);
  const { fm, body } = parseFrontmatter(raw);
  const name = basename(abs, '.md');
  const dated = resolveCreated(fm, name, ctimeMs, mtimeMs);
  dates[dated.source]++;
  const tags = [...flattenFmList(fm.tags), ...flattenFmList(fm.tag)].filter(
    (t, i, a) => a.indexOf(t) === i,
  );
  const dirs = paraDirs(relPath);
  return {
    note: {
      id: relPath,
      label: name,
      folder: paraFolder(relPath),
      dirs,
      sub: dirs[0] ?? '',
      type: inferType(fm, relPath, tags, daily, isTpl),
      tags,
      created: dated.day,
      touched: localDay(mtimeMs),
      words: body.split(/\s+/).filter(Boolean).length,
      links: mineLinks(body, fm),
    },
    aliasKeys: [...flattenFmList(fm.aliases), ...flattenFmList(fm.alias)],
    dateSource: dated.source,
  };
}

function discPayloadFromRaw(
  abs: string,
  raw: string,
  ctimeMs: number,
  mtimeMs: number,
  daily: string,
  isTpl: (rel: string) => boolean,
): DiscNotePayload {
  const dates = dateTally();
  const { note, aliasKeys, dateSource } = noteFromRaw(abs, raw, ctimeMs, mtimeMs, daily, isTpl, dates);
  return {
    label: note.label,
    folder: note.folder,
    dirs: note.dirs,
    sub: note.sub,
    type: note.type,
    tags: note.tags,
    created: note.created,
    touched: note.touched,
    words: note.words,
    links: note.links,
    aliasKeys,
    dateSource,
    dailyDir: daily,
  };
}

function rawNoteFromDiscPayload(relPath: string, payload: DiscNotePayload): RawNote {
  return {
    id: relPath,
    label: payload.label,
    folder: payload.folder,
    dirs: payload.dirs,
    sub: payload.sub,
    type: payload.type,
    tags: payload.tags,
    created: payload.created,
    touched: payload.touched,
    words: payload.words,
    links: payload.links,
  };
}

function indexNote(byKey: Map<string, number>, note: RawNote, idx: number, aliasKeys: string[]): void {
  for (const k of [note.label, note.id, note.id.replace(/\.md$/, ''), ...aliasKeys]) {
    const kk = String(k).toLowerCase().trim();
    if (kk && !byKey.has(kk)) byKey.set(kk, idx);
  }
}

function finalizeDisc(
  root: string,
  fileCount: number,
  notes: RawNote[],
  dates: ReturnType<typeof dateTally>,
  edgeWeight: Map<string, number>,
  unresolved: number,
): VaultDiscData {
  const edges: VaultDiscEdge[] = [...edgeWeight].map(([k, w]) => {
    const [a, b] = k.split(' ').map(Number);
    return { s: a ?? 0, t: b ?? 0, w };
  });

  const degree = new Array<number>(notes.length).fill(0);
  for (const e of edges) {
    const ds = degree[e.s];
    const dt = degree[e.t];
    if (ds !== undefined) degree[e.s] = ds + 1;
    if (dt !== undefined) degree[e.t] = dt + 1;
  }

  const nodes: VaultDiscNode[] = notes.map((n, i) => ({
    id: n.id,
    label: n.label,
    folder: n.folder,
    dirs: n.dirs,
    sub: n.sub,
    type: n.type,
    tags: n.tags,
    created: n.created,
    touched: n.touched,
    words: n.words,
    deg: degree[i] ?? 0,
  }));

  return {
    // The folder's own name: the product has no name of its own for a user's notes.
    vault: basename(root) || 'vault',
    generated: formatGenerated(new Date()),
    nodes,
    edges,
    stats: {
      files: fileCount,
      nodes: nodes.length,
      edges: edges.length,
      unresolved,
      orphans: degree.filter((d) => d === 0).length,
      dates,
      templatesExcluded: true,
      ghostsIncluded: false,
    },
  };
}

function linkNotes(notes: RawNote[], byKey: Map<string, number>): { edgeWeight: Map<string, number>; unresolved: number } {
  const resolve = (target: string): number => {
    const t = target.toLowerCase().trim().replace(/\.md$/, '');
    const exact = byKey.get(t);
    if (exact !== undefined) return exact;
    const base = t.split('/').pop();
    if (!base) return -1;
    return byKey.get(base) ?? -1;
  };
  const edgeWeight = new Map<string, number>();
  let unresolved = 0;
  const addEdge = (i: number, j: number): void => {
    if (i === j) return;
    const key = i < j ? `${i} ${j}` : `${j} ${i}`;
    edgeWeight.set(key, (edgeWeight.get(key) ?? 0) + 1);
  };
  for (let i = 0; i < notes.length; i++) {
    for (const target of notes[i]!.links) {
      const j = resolve(target);
      if (j < 0) {
        unresolved++;
        continue;
      }
      addEdge(i, j);
    }
  }
  return { edgeWeight, unresolved };
}

async function linkNotesCooperative(
  notes: RawNote[],
  byKey: Map<string, number>,
): Promise<{ edgeWeight: Map<string, number>; unresolved: number }> {
  const resolve = (target: string): number => {
    const t = target.toLowerCase().trim().replace(/\.md$/, '');
    const exact = byKey.get(t);
    if (exact !== undefined) return exact;
    const base = t.split('/').pop();
    if (!base) return -1;
    return byKey.get(base) ?? -1;
  };
  const edgeWeight = new Map<string, number>();
  let unresolved = 0;
  const addEdge = (i: number, j: number): void => {
    if (i === j) return;
    const key = i < j ? `${i} ${j}` : `${j} ${i}`;
    edgeWeight.set(key, (edgeWeight.get(key) ?? 0) + 1);
  };
  let sinceYield = 0;
  for (let i = 0; i < notes.length; i++) {
    if (++sinceYield >= NOTES_PER_SLICE * 8) {
      sinceYield = 0;
      await yieldToLoop();
    }
    for (const target of notes[i]!.links) {
      const j = resolve(target);
      if (j < 0) {
        unresolved++;
        continue;
      }
      addEdge(i, j);
    }
  }
  return { edgeWeight, unresolved };
}

/**
 * Synchronous disc build kept for the identity test against the cooperative path.
 * One `stat` per note (the walk uses Dirent — no second lstat).
 */
export function buildVaultDiscSync(): VaultDiscData {
  const root = vaultRoot();
  if (!existsSync(root)) return emptyDisc();

  const tplDirs = templateDirs();
  const daily = dailyDir();
  const isTpl = (rel: string) => tplDirs.some((d) => under(rel, d));
  const files = walkSync(root).filter((abs) => !isTpl(relativePosix(abs)));

  const notes: RawNote[] = [];
  const byKey = new Map<string, number>();
  const dates = dateTally();

  for (const abs of files) {
    let raw: string;
    let st;
    try {
      // One filesystem stamp per note: read + single stat (no walk-time lstat).
      st = statSync(abs);
      raw = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const { note, aliasKeys } = noteFromRaw(abs, raw, st.ctimeMs, st.mtimeMs, daily, isTpl, dates);
    const idx = notes.push(note) - 1;
    indexNote(byKey, note, idx, aliasKeys);
  }

  const linked = linkNotes(notes, byKey);
  return finalizeDisc(root, files.length, notes, dates, linked.edgeWeight, linked.unresolved);
}

interface NoteStamp {
  mtimeMs: number;
  size: number;
}

function stampsEqual(a: Map<string, NoteStamp>, b: Map<string, NoteStamp>): boolean {
  if (a.size !== b.size) return false;
  for (const [rel, left] of a) {
    const right = b.get(rel);
    if (!right || right.mtimeMs !== left.mtimeMs || right.size !== left.size) return false;
  }
  return true;
}

/** Fresh path → mtime/size listing; yields like the note walk so the check does not stall the daemon. */
async function listNoteStamps(
  root: string,
  isTpl: (rel: string) => boolean,
): Promise<Map<string, NoteStamp>> {
  const listed = await walkAsync(root);
  const out = new Map<string, NoteStamp>();
  let sinceYield = 0;
  for (const abs of listed) {
    if (++sinceYield >= NOTES_PER_SLICE) {
      sinceYield = 0;
      await yieldToLoop();
    }
    const rel = relativePosix(abs);
    if (isTpl(rel)) continue;
    try {
      const st = await stat(abs);
      out.set(rel, { mtimeMs: Math.round(st.mtimeMs), size: st.size });
    } catch {
      // Gone while listing — omit; the walk's stamp set will disagree if it had the path.
    }
  }
  return out;
}

/**
 * Reads changed notes (size/mtime) and links them. Asynchronous and sliced like the cockpit graph:
 * a sync walk of ~2500 notes blocked the daemon for many seconds (no chat, no request answered).
 * Unchanged notes reuse extracts from the Timon-home cache; link targets are resolved fresh.
 * Returns the disc and the path/mtime/size set actually used (watcher is closed during the walk).
 */
async function buildDisc(): Promise<{ disc: VaultDiscData; stamps: Map<string, NoteStamp> }> {
  const root = vaultRoot();
  if (!existsSync(root)) return { disc: emptyDisc(), stamps: new Map() };

  const tplDirs = templateDirs();
  const daily = dailyDir();
  const isTpl = (rel: string) => tplDirs.some((d) => under(rel, d));
  const listed = await walkAsync(root);
  const files = listed.filter((abs) => !isTpl(relativePosix(abs)));

  const previous = loadDiscNoteCache(root);
  const nextCache = new Map<string, CachedDiscEntry>();
  const notes: RawNote[] = [];
  const byKey = new Map<string, number>();
  const dates = dateTally();
  const stamps = new Map<string, NoteStamp>();

  const fileStamps = await statNotesLimited(files);

  let sinceYield = 0;
  for (let i = 0; i < files.length; i++) {
    if (++sinceYield >= NOTES_PER_SLICE) {
      sinceYield = 0;
      await yieldToLoop();
    }
    const abs = files[i]!;
    const stamp = fileStamps[i];
    if (!stamp) continue;

    const rel = relativePosix(abs);
    const prior = previous.get(rel);
    let payload: DiscNotePayload;

    if (prior && stampMatches(prior, stamp) && prior.payload.dailyDir === daily) {
      payload = prior.payload;
      nextCache.set(rel, {
        size: stamp.size,
        mtimeMs: stamp.mtimeMs,
        payload: prior.payload,
      });
    } else {
      let raw: string;
      try {
        raw = await readNoteText(abs);
      } catch {
        // Unreadable: not cached and not shown as an empty note.
        continue;
      }
      payload = discPayloadFromRaw(abs, raw, stamp.ctimeMs, stamp.mtimeMs, daily, isTpl);
      nextCache.set(rel, {
        size: stamp.size,
        mtimeMs: stamp.mtimeMs,
        payload,
      });
    }

    stamps.set(rel, { mtimeMs: stamp.mtimeMs, size: stamp.size });
    dates[payload.dateSource]++;
    const note = rawNoteFromDiscPayload(rel, payload);
    const idx = notes.push(note) - 1;
    indexNote(byKey, note, idx, payload.aliasKeys);
  }

  saveNoteCacheKind(root, 'disc', nextCache);

  const linked = await linkNotesCooperative(notes, byKey);
  return {
    disc: finalizeDisc(root, files.length, notes, dates, linked.edgeWeight, linked.unresolved),
    stamps,
  };
}

let cachedDisc: VaultDiscData | null = null;
/** The walk in progress, shared by every caller that asks meanwhile: one walk at a time. */
let building: Promise<VaultDiscData> | null = null;
/** Bumped when the vault changes: a walk that started before must not refill the cache with old notes. */
let generation = 0;
/** True when the vault changed since the cached disc was built — serve the previous disc while a new one builds. */
let dirty = false;
let watchedRoot = '';
let watcher: FSWatcher | null = null;
let watchInitialized = false;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
/** Spaced automatic rebuild after a walk that finished while the vault had moved. */
let followUpTimer: ReturnType<typeof setTimeout> | null = null;
let lastBuildEndedAt = 0;
let buildsStarted = 0;

/**
 * Minimum idle time after a walk before an automatic follow-up rebuild.
 * A request may start a rebuild sooner; constant vault edits must not chain walks back to back.
 */
export const DISC_FOLLOW_UP_GAP_MS = 2_000;

/** How many disc walks have been started (tests prove follow-ups are spaced). */
export function vaultDiscBuildsStarted(): number {
  return buildsStarted;
}

function clearFollowUp(): void {
  if (!followUpTimer) return;
  clearTimeout(followUpTimer);
  followUpTimer = null;
}

function scheduleFollowUp(root: string): void {
  if (followUpTimer) return;
  const wait = Math.max(0, DISC_FOLLOW_UP_GAP_MS - (Date.now() - lastBuildEndedAt));
  followUpTimer = setTimeout(() => {
    followUpTimer = null;
    if (vaultRoot() !== root || building || !dirty) return;
    startBuild(root);
  }, wait);
}

function invalidateCache(): void {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    // Keep cachedDisc so a request can still get the previous disc while the next walk runs.
    dirty = true;
    generation++;
  }, 2000);
}

/**
 * Drops the in-memory disc so the next get rebuilds. The on-disk note cache
 * still applies (tests prove a second walk reads no unchanged note).
 */
export function dropVaultDiscMemory(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  clearFollowUp();
  cachedDisc = null;
  building = null;
  dirty = true;
  generation++;
}

function stopWatcher(): void {
  watcher?.close();
  watcher = null;
  watchInitialized = false;
}

function initWatcher(): void {
  if (watchInitialized) return;
  try {
    watcher = watch(vaultRoot(), { recursive: true }, () => {
      invalidateCache();
    });
    watchInitialized = true;
  } catch {
    // Vault inaccessible — disc stays empty, no crash
  }
}

async function resetRoot(root: string): Promise<void> {
  if (root === watchedRoot) return;
  clearFollowUp();
  stopWatcher();
  cachedDisc = null;
  const previous = building;
  building = null;
  dirty = false;
  generation++;
  watchedRoot = root;
  // Finish the orphaned walk before the caller deletes the old vault (Windows fs.watch aborts otherwise).
  if (previous) await previous.catch(() => {});
}

function startBuild(root: string): Promise<VaultDiscData> {
  clearFollowUp();
  buildsStarted++;
  const startedAt = generation;
  // Watching while a cooperative walk reads thousands of notes aborts libuv on Windows
  // (`fs-event.c` path assertion). The graph path could block the loop; we close instead.
  stopWatcher();
  const walk = buildDisc().then(async ({ disc, stamps }) => {
    if (generation === startedAt && root === vaultRoot()) {
      if (disc.stats.nodes > 0) cachedDisc = disc;
      dirty = false;
    }

    // Stamp check while the watcher is still closed: a cooperative listing under an open
    // recursive watch aborts libuv on Windows (`fs-event.c`). Re-arm immediately after so
    // the unwatched window is only the sync initWatcher call that follows the compare.
    if (generation === startedAt && root === vaultRoot()) {
      const tplDirs = templateDirs();
      const isTpl = (rel: string) => tplDirs.some((d) => under(rel, d));
      const fresh = await listNoteStamps(root, isTpl);
      if (generation === startedAt && root === vaultRoot() && !stampsEqual(stamps, fresh)) {
        // Serve the disc just built; a spaced follow-up picks up what the closed watcher missed.
        dirty = true;
      }
    }
    if (vaultRoot() === root) initWatcher();
    return disc;
  }).finally(() => {
    lastBuildEndedAt = Date.now();
    if (building === walk) building = null;
    if (vaultRoot() === root) initWatcher();
    // Stamp mismatch or a generation bump: exactly one spaced follow-up (or the next request).
    if (generation !== startedAt) dirty = true;
    if (dirty && vaultRoot() === root && !building) scheduleFollowUp(root);
  });
  building = walk;
  return walk;
}

export async function getVaultDisc(): Promise<VaultDiscData> {
  const root = vaultRoot();
  await resetRoot(root);
  if (!root) return emptyDisc();
  if (cachedDisc && !dirty) {
    initWatcher();
    return cachedDisc;
  }
  if (!building) startBuild(root);
  // Previous disc while a rebuild runs; cold path waits on the shared walk.
  if (cachedDisc) return cachedDisc;
  return building ?? emptyDisc();
}

/**
 * Builds and caches the Brain disc in the background after the daemon starts, so the first
 * open of `/brain` reads the cache instead of walking every note on the request path.
 * Returns the number of notes; 0 without a vault. Always waits for the walk in progress (or
 * starts one), never returns a stale previous disc as "warm".
 */
export async function warmVaultDisc(): Promise<number> {
  const started = Date.now();
  const root = vaultRoot();
  await resetRoot(root);
  if (!root) return 0;
  if (cachedDisc && !dirty) {
    initWatcher();
    console.log(`[vault] disc ready: notes=${cachedDisc.stats.nodes} ms=${Date.now() - started}`);
    return cachedDisc.stats.nodes;
  }
  if (!building) startBuild(root);
  const disc = await (building ?? emptyDisc());
  if (disc.stats.nodes > 0) {
    console.log(`[vault] disc ready: notes=${disc.stats.nodes} ms=${Date.now() - started}`);
  }
  return disc.stats.nodes;
}
