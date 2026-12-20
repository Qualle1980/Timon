/**
 * Rebuildable full-text index of one vault.
 *
 * The file lives under the Timon home, never in the main database. It stores
 * folded text and the claims a note makes about itself. Trust is not stored:
 * a search asks the ledgers with the hash of the file it just read. Deleting
 * the file is safe; the next open builds it again.
 */
import { createHash } from 'node:crypto';
import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import Database from 'better-sqlite3';
import {
  FOLD_VERSION,
  QUERY_STOPWORDS,
  type FoldedFields,
  type VaultTier,
  extractNoteLinks,
  foldedFieldsOf,
  groupOccurs,
  lexicalScore,
  parseNoteMeta,
  planRelaxed,
  relaxedCovers,
  relaxedScore,
  relaxedWords,
  resolveVaultLinks,
} from './vault-note-meta.js';

/**
 * 3 adds `note_links`, the resolved wikilinks and markdown links.
 * An older file fails the identity check and is built again.
 */
export const VAULT_INDEX_SCHEMA = 3;
export const VAULT_INDEX_NOTE_CAP = 20_000;

const DEFAULT_MAX_NOTE_BYTES = 1_000_000;
/** Notes the relaxed search ranks per query; the best of them by BM25, before the shared scorer. */
const RELAXED_POOL = 400;
const SYNC_GAP_MS = 2_000;
const STAMP_WINDOW_MS = 3_000;
const TIERS: ReadonlySet<string> = new Set(['observed', 'verified', 'confirmed', 'superseded']);

export class VaultIndexError extends Error {
  constructor(public readonly code: 'open_failed' | 'corrupt' | 'root_missing', message: string) {
    super(message);
    this.name = 'VaultIndexError';
  }
}

export interface VaultIndexOptions {
  /** Resolved vault root. */
  root: string;
  /** Index file under `<TIMON_HOME>/vault/index/`. */
  file: string;
  /** Folder names skipped at every depth. Passed in so this file does not import the vault adapter. */
  skipDirs: ReadonlySet<string>;
  /** Default 1_000_000, the same ceiling the legacy search uses. */
  maxNoteBytes?: number;
  /**
   * Caps how many notes are stored. The shipped ceiling is {@link VAULT_INDEX_NOTE_CAP}.
   * Tests set a small one so the cap stays deterministic without thousands of files.
   */
  noteCap?: number;
  /**
   * Directory listing. The default reads the disk. A test can throw for one
   * folder so the "unreadable directory keeps its rows" rule does not depend
   * on changing operating-system permissions.
   */
  listDir?: (dir: string) => Dirent[];
  now?: () => number;
}

export interface IndexedNote {
  rel: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  title: string;
  claimedTier: VaultTier | null;
  superseded: boolean;
  date: string | null;
  appliesTo: string[];
  noteType: string | null;
  hasEvidence: boolean;
}

export type MatchStage = 'all-terms' | 'prefix' | 'substring' | 'most-terms';

export interface IndexCandidate extends IndexedNote {
  lex: number;
  stage: MatchStage;
}

export interface IndexQuery {
  /** One entry per query word: the folded word and its folded synonyms. */
  terms: readonly (readonly string[])[];
  /** Candidates, not final hits. */
  limit: number;
}

export interface SyncReport {
  scanned: number;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  skippedLarge: number;
  capped: boolean;
  complete: boolean;
  rebuilt: boolean;
  ms: number;
}

/** One FTS5 term and how many notes contain it (`notes_vocab.doc`). */
export interface VocabTerm {
  term: string;
  doc: number;
}

/** One note linked from a seed, and how many distinct notes that neighbor touches. */
export interface NoteNeighbor {
  rel: string;
  seed: string;
  degree: number;
}

export interface VaultIndex {
  /**
   * Size and mtime against the disk. Skipped when the last run is younger than
   * `gapMs` (2 s by default), unless `force`.
   */
  sync(opts?: { force?: boolean; gapMs?: number }): SyncReport;
  /**
   * The same work without holding the thread: the walk and the reads await the
   * disk and yield to the event loop. One runs at a time: a call while one runs
   * gets the running one. Skipped, like `sync`, inside the gap unless `force`.
   */
  syncAsync(opts?: { force?: boolean; gapMs?: number }): Promise<SyncReport>;
  /** `syncAsync` with the 2 s gap, run once after the daemon starts. */
  warm(): Promise<SyncReport>;
  query(q: IndexQuery): IndexCandidate[];
  /**
   * Terms of the full-text index. Cached until a sync or a refresh changes note
   * text: a search must not read the vocabulary table on every question.
   */
  vocabulary(): readonly VocabTerm[];
  /** Re-reads one note now. Null, and the row removed, when the file is gone. */
  refresh(rel: string): IndexedNote | null;
  /**
   * Notes one step from these seeds, outgoing and incoming.
   * `degree` is how many distinct notes that neighbor touches, so a hub
   * can be damped by the caller. At most the first 5 seeds are read.
   */
  neighborsOf(seeds: readonly string[]): NoteNeighbor[];
  /** Resolved edges, and how many note links matched nothing or more than one note. */
  linkStats(): { links: number; unresolved: number };
  rebuild(): SyncReport;
  status(): { file: string; schema: number; notes: number; lastSyncAt: number | null; capped: boolean };
  close(): void;
}

export interface NoteFile {
  rel: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

export interface WalkResult {
  files: NoteFile[];
  capped: boolean;
  complete: boolean;
  skippedLarge: number;
  /** Relative directories whose listing threw. Their rows must stay. */
  unreadable: string[];
  /** Files that could not be stat'd. Their existing rows must stay. */
  failed: string[];
  rootMissing: boolean;
}

/** `<vaultDir>/index/<12 hex of sha256(root)>.sqlite`. The hash is of the root string as given. */
export function vaultIndexFile(vaultDir: string, root: string): string {
  const name = createHash('sha256').update(root).digest('hex').slice(0, 12);
  return join(vaultDir, 'index', `${name}.sqlite`);
}

interface WalkOpts {
  skipDirs: ReadonlySet<string>;
  maxNotes: number;
  maxNoteBytes: number;
  listDir?: (dir: string) => Dirent[];
}

/** What the walk needs of a stat: both `fs.Stats` and the promise variant fit. */
interface WalkStat {
  isDirectory(): boolean;
  isFile(): boolean;
  size: number;
  mtimeMs: number;
}

/** One file-system call the walk asks its driver to make. */
type WalkOp =
  | { kind: 'list'; dir: string }
  | { kind: 'stat'; path: string }
  | { kind: 'real'; path: string };

/** The answer to a {@link WalkOp}: its value, or what it threw. */
type WalkReply =
  | { ok: false; error: unknown }
  | { ok: true; kind: 'list'; entries: Dirent[] }
  | { ok: true; kind: 'stat'; stat: WalkStat }
  | { ok: true; kind: 'real'; path: string };

/** File-system calls of the async walk between two yields to the event loop. */
const WALK_OPS_PER_SLICE = 48;
/** Notes read or classified between two yields of a background sync. */
const NOTES_PER_SLICE = 50;

const yieldToLoop = (): Promise<void> => new Promise((done) => { setImmediate(done); });

/**
 * Markdown notes under `root`, directories sorted by name so a cap always
 * keeps the same set. Symlinks are not followed. A note whose real path
 * leaves the root is dropped.
 *
 * Synchronous: it holds the thread for the whole walk, which on a slow disk is
 * seconds. Only the scan variant and the very first build of an index use it;
 * everything that runs while the daemon serves requests uses
 * {@link walkVaultNotesAsync}.
 */
export function walkVaultNotes(root: string, opts: WalkOpts): WalkResult {
  const listDir = opts.listDir ?? ((dir: string) => readdirSync(dir, { withFileTypes: true }));
  const steps = walkSteps(root, opts);
  let step = steps.next();
  while (!step.done) step = steps.next(runOpSync(step.value, listDir));
  return step.value;
}

/**
 * The same walk with `fs/promises`, yielding to the event loop every few dozen
 * calls. A vault on a slow USB disk took 5 to 30 s to walk; done synchronously
 * that froze every request of the daemon for as long.
 */
export async function walkVaultNotesAsync(root: string, opts: WalkOpts): Promise<WalkResult> {
  const steps = walkSteps(root, opts);
  let step = steps.next();
  let ops = 0;
  while (!step.done) {
    const reply = await runOpAsync(step.value, opts.listDir);
    ops += 1;
    if (ops % WALK_OPS_PER_SLICE === 0) await yieldToLoop();
    step = steps.next(reply);
  }
  return step.value;
}

function runOpSync(op: WalkOp, listDir: (dir: string) => Dirent[]): WalkReply {
  try {
    if (op.kind === 'list') return { ok: true, kind: 'list', entries: listDir(op.dir) };
    if (op.kind === 'stat') return { ok: true, kind: 'stat', stat: statSync(op.path) };
    return { ok: true, kind: 'real', path: realpathSync(op.path) };
  } catch (error) {
    return { ok: false, error };
  }
}

async function runOpAsync(op: WalkOp, listDir: ((dir: string) => Dirent[]) | undefined): Promise<WalkReply> {
  try {
    if (op.kind === 'list') {
      // An injected lister (tests) is synchronous; it still runs after the first await, never in the caller's turn.
      const entries = listDir ? listDir(op.dir) : await readdir(op.dir, { withFileTypes: true });
      return { ok: true, kind: 'list', entries };
    }
    if (op.kind === 'stat') return { ok: true, kind: 'stat', stat: await stat(op.path) };
    return { ok: true, kind: 'real', path: await realpath(op.path) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * The rules of the walk, written once. It yields each file-system call and
 * receives the answer, so the synchronous and the asynchronous driver cannot
 * drift apart.
 */
function* walkSteps(root: string, opts: WalkOpts): Generator<WalkOp, WalkResult, WalkReply> {
  const missing = (): WalkResult => ({ files: [], capped: false, complete: false, skippedLarge: 0, unreadable: [], failed: [], rootMissing: true });
  const rootStat = yield { kind: 'stat', path: root };
  if (!rootStat.ok || rootStat.kind !== 'stat' || !rootStat.stat.isDirectory()) return missing();
  let rootReal = resolve(root);
  const rootRealReply = yield { kind: 'real', path: root };
  if (rootRealReply.ok && rootRealReply.kind === 'real') rootReal = rootRealReply.path;

  const files: NoteFile[] = [];
  let capped = false;
  let complete = true;
  let skippedLarge = 0;
  const unreadable: string[] = [];
  const failed: string[] = [];
  interface Frame { dir: string; rel: string; entries: Dirent[] | null; index: number }
  const stack: Frame[] = [{ dir: root, rel: '', entries: null, index: 0 }];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (!frame.entries) {
      const listed = yield { kind: 'list', dir: frame.dir };
      if (!listed.ok || listed.kind !== 'list') {
        stack.pop();
        const code = listed.ok ? '' : errorCode(listed.error);
        if (frame.rel === '' && (code === 'ENOENT' || code === 'ENOTDIR')) return missing();
        complete = false;
        if (frame.rel) unreadable.push(frame.rel);
        continue;
      }
      const entries = listed.entries.slice();
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      frame.entries = entries;
    }
    if (frame.index >= frame.entries.length) {
      stack.pop();
      continue;
    }
    const entry = frame.entries[frame.index]!;
    frame.index += 1;
    if (entry.isSymbolicLink()) continue;
    const rel = frame.rel ? `${frame.rel}/${entry.name}` : entry.name;
    const abs = join(frame.dir, entry.name);
    if (entry.isDirectory()) {
      if (opts.skipDirs.has(entry.name)) continue;
      stack.push({ dir: abs, rel, entries: null, index: 0 });
      continue;
    }
    if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
    if (files.length >= opts.maxNotes) {
      capped = true;
      break;
    }
    const statReply = yield { kind: 'stat', path: abs };
    if (!statReply.ok || statReply.kind !== 'stat') {
      complete = false;
      failed.push(rel);
      continue;
    }
    const fileStat = statReply.stat;
    if (!fileStat.isFile()) continue;
    if (fileStat.size > opts.maxNoteBytes) {
      skippedLarge += 1;
      continue;
    }
    const realReply = yield { kind: 'real', path: abs };
    if (!realReply.ok || realReply.kind !== 'real') {
      complete = false;
      failed.push(rel);
      continue;
    }
    if (!staysInside(rootReal, realReply.path)) continue;
    files.push({ rel, abs, size: fileStat.size, mtimeMs: Math.round(fileStat.mtimeMs) });
  }
  return { files, capped, complete, skippedLarge, unreadable, failed, rootMissing: false };
}

interface ExistingRow {
  id: number;
  rel: string;
  size: number;
  mtime_ms: number;
  sha256: string;
}

interface StoredNote {
  rel: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  title: string;
  tags: string;
  pathText: string;
  headings: string;
  body: string;
  titleRaw: string;
  claimedTier: VaultTier | null;
  superseded: number;
  noteDate: string | null;
  appliesTo: string;
  noteType: string | null;
  hasEvidence: number;
  /** JSON array of link targets as written, resolved when the link table is rebuilt. */
  linkTargets: string;
}

interface Plan {
  seenIds: number[];
  timeUpdates: Array<{ id: number; rel: string; size: number; mtime: number }>;
  contentUpdates: Array<{ id: number; note: StoredNote }>;
  inserts: StoredNote[];
  added: number;
  updated: number;
  unchanged: number;
  scanned: number;
  skippedLarge: number;
  capped: boolean;
  complete: boolean;
  unreadable: string[];
  failed: string[];
  /** Rows refreshed while a background sync walked: newer than the walk, never removed by it. */
  kept: ReadonlySet<string>;
  /** Note rows a background sync already wrote in slices before the final transaction. */
  prewritten: number;
}

/** One note row to write: an update of row `id`, or an insert when `id` is null. */
interface ContentWrite {
  id: number | null;
  note: StoredNote;
}

interface NoteRow {
  id: number;
  rel: string;
  size: number;
  mtime_ms: number;
  sha256: string;
  title: string;
  tags: string;
  path_text: string;
  headings: string;
  body: string;
  title_raw: string;
  claimed_tier: string | null;
  superseded: number;
  note_date: string | null;
  applies_to: string;
  note_type: string | null;
  has_evidence: number;
  lex?: number;
}

class VaultIndexImpl implements VaultIndex {
  private db: Database.Database | null = null;
  private vocabCache: readonly VocabTerm[] | null = null;
  private readonly maxNoteBytes: number;
  private readonly noteCap: number;
  private readonly clock: () => number;
  /** The background sync in progress. A second caller gets this one instead of a second walk. */
  private inflight: Promise<SyncReport> | null = null;
  /** Rels a refresh wrote while `inflight` runs. Null when no background sync runs. */
  private touched: Set<string> | null = null;

  constructor(private readonly opts: VaultIndexOptions) {
    this.maxNoteBytes = opts.maxNoteBytes ?? DEFAULT_MAX_NOTE_BYTES;
    this.noteCap = opts.noteCap && opts.noteCap > 0 ? Math.floor(opts.noteCap) : VAULT_INDEX_NOTE_CAP;
    this.clock = opts.now ?? Date.now;
    try {
      mkdirSync(dirname(opts.file), { recursive: true });
    } catch {
      throw new VaultIndexError('open_failed', 'the vault index directory could not be created');
    }
    tidySidecars(opts.file);
    this.db = this.openOrRebuild();
  }

  sync(opts?: { force?: boolean; gapMs?: number }): SyncReport {
    return this.syncDatabase(this.handle(), opts?.force ?? false, opts?.gapMs ?? SYNC_GAP_MS);
  }

  query(q: IndexQuery): IndexCandidate[] {
    const limit = Math.max(0, Math.floor(Number(q.limit) || 0));
    if (limit === 0 || q.terms.length === 0) return [];
    // A sentence is ranked by rarity over every note that holds most of its informative words. The
    // strict stages below would let the first one with any hit win, and a huge note that holds every
    // word of the sentence alone would hide the short note it is about.
    const relaxed = this.searchRelaxed(q.terms, limit);
    if (relaxed.length > 0) return relaxed;
    const stages: MatchStage[] = ['all-terms', 'prefix', 'substring', 'most-terms'];
    for (const stage of stages) {
      if (stage === 'most-terms' && mostTermsNeeded(contentGroups(q.terms).length) === null) continue;
      const found = this.searchStage(stage, q.terms, limit);
      if (found.length > 0) return found;
    }
    return [];
  }

  vocabulary(): readonly VocabTerm[] {
    if (this.vocabCache) return this.vocabCache;
    const rows = this.handle().prepare('SELECT term, doc FROM notes_vocab').all() as Array<{ term: unknown; doc: unknown }>;
    const terms: VocabTerm[] = [];
    for (const row of rows) {
      if (typeof row.term !== 'string' || row.term.length === 0) continue;
      const doc = typeof row.doc === 'number' ? row.doc : Number(row.doc);
      if (!Number.isFinite(doc)) continue;
      terms.push({ term: row.term, doc });
    }
    this.vocabCache = terms;
    return terms;
  }

  neighborsOf(seeds: readonly string[]): NoteNeighbor[] {
    const list = [...new Set(seeds.filter((rel) => rel.length > 0))].slice(0, 5);
    if (list.length === 0) return [];
    const marks = list.map(() => '?').join(', ');
    const rows = this.handle().prepare(`
      WITH chosen(rel) AS (
        SELECT rel FROM notes WHERE rel IN (${marks})
      ),
      linked AS (
        SELECT seed.rel AS seed, other.id AS id, other.rel AS rel
        FROM chosen
        JOIN notes seed ON seed.rel = chosen.rel
        JOIN note_links edge ON edge.from_id = seed.id
        JOIN notes other ON other.id = edge.to_id
        UNION
        SELECT seed.rel AS seed, other.id AS id, other.rel AS rel
        FROM chosen
        JOIN notes seed ON seed.rel = chosen.rel
        JOIN note_links edge ON edge.to_id = seed.id
        JOIN notes other ON other.id = edge.from_id
      ),
      span AS (
        SELECT id, COUNT(*) AS degree FROM (
          SELECT from_id AS id, to_id AS other FROM note_links
          UNION
          SELECT to_id AS id, from_id AS other FROM note_links
        )
        GROUP BY id
      )
      SELECT linked.rel AS rel, linked.seed AS seed, span.degree AS degree
      FROM linked
      JOIN span ON span.id = linked.id
    `).all(...list) as Array<{ rel: unknown; seed: unknown; degree: unknown }>;
    const out: NoteNeighbor[] = [];
    for (const row of rows) {
      if (typeof row.rel !== 'string' || typeof row.seed !== 'string' || row.rel === row.seed) continue;
      const degree = typeof row.degree === 'number' ? row.degree : Number(row.degree);
      if (!Number.isFinite(degree)) continue;
      out.push({ rel: row.rel, seed: row.seed, degree });
    }
    return out;
  }

  linkStats(): { links: number; unresolved: number } {
    const db = this.handle();
    const row = db.prepare('SELECT count(*) AS n FROM note_links').get() as { n: number };
    const raw = Number(readMeta(db, 'unresolved_links') ?? '0');
    return { links: row.n, unresolved: Number.isFinite(raw) ? raw : 0 };
  }

  refresh(rel: string): IndexedNote | null {
    if (!this.rootReadable()) {
      const kept = this.readNote(rel);
      return kept ? rowToNote(kept) : null;
    }
    if (!safeRel(rel)) {
      this.deleteRel(rel);
      return null;
    }
    const abs = join(this.opts.root, ...rel.split('/'));
    let lst: ReturnType<typeof lstatSync>;
    try { lst = lstatSync(abs); } catch {
      this.deleteRel(rel);
      return null;
    }
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > this.maxNoteBytes) {
      this.deleteRel(rel);
      return null;
    }
    let real = abs;
    try { real = realpathSync(abs); } catch {
      const kept = this.readNote(rel);
      return kept ? rowToNote(kept) : null;
    }
    let rootReal = resolve(this.opts.root);
    try { rootReal = realpathSync(this.opts.root); } catch { /* resolved path */ }
    if (!staysInside(rootReal, real)) {
      this.deleteRel(rel);
      return null;
    }
    let text: string;
    try { text = readFileSync(abs, 'utf8'); } catch {
      const kept = this.readNote(rel);
      return kept ? rowToNote(kept) : null;
    }
    const note = noteFromFile(rel, text, lst.size, Math.round(lst.mtimeMs));
    this.upsert(note);
    return storedToNote(note);
  }

  rebuild(): SyncReport {
    const opened = this.replaceWithRebuild();
    this.db = opened.db;
    return opened.report;
  }

  status(): { file: string; schema: number; notes: number; lastSyncAt: number | null; capped: boolean } {
    const db = this.handle();
    return {
      file: this.opts.file,
      schema: VAULT_INDEX_SCHEMA,
      notes: this.countNotes(db),
      lastSyncAt: readLastSync(db),
      capped: readMeta(db, 'capped') === '1',
    };
  }

  close(): void {
    if (this.db?.open) this.db.close();
    this.db = null;
  }

  private handle(): Database.Database {
    if (!this.db) throw new VaultIndexError('open_failed', 'the vault index is not open');
    return this.db;
  }

  private openOrRebuild(): Database.Database {
    if (!existsSync(this.opts.file)) return createEmpty(this.opts.file, this.opts.root, this.opts.skipDirs);
    try {
      const db = openConfigured(this.opts.file);
      if (schemaHealthy(db) && identityMatches(db, this.opts.root, this.opts.skipDirs)) return db;
      try { db.close(); } catch { /* already closed */ }
    } catch {
      /* unreadable file: fall through to a rebuild */
    }
    try {
      return this.replaceWithRebuild().db;
    } catch (err) {
      if (err instanceof VaultIndexError) throw err;
      throw new VaultIndexError('open_failed', 'the vault index could not be opened or rebuilt');
    }
  }

  private replaceWithRebuild(): { db: Database.Database; report: SyncReport } {
    this.vocabCache = null;
    const build = `${this.opts.file}.build-${process.pid}`;
    removeSqlite(build);
    const fresh = createEmpty(build, this.opts.root, this.opts.skipDirs);
    let report: SyncReport;
    try {
      report = this.syncDatabase(fresh, true);
    } catch (err) {
      try { fresh.close(); } catch { /* ignore */ }
      removeSqlite(build);
      throw err;
    }
    report.rebuilt = true;
    // The side file has to be one file before the rename. A leftover wal would
    // not travel with it, and the installed index would be missing its rows.
    try {
      fresh.pragma('wal_checkpoint(TRUNCATE)');
      fresh.pragma('journal_mode = DELETE');
      fresh.close();
    } catch (err) {
      try { if (fresh.open) fresh.close(); } catch { /* already closed */ }
      removeSqlite(build);
      throw err;
    }
    if (this.db?.open && this.db.name === this.opts.file) this.db.close();
    this.db = null;
    try {
      replaceDatabase(build, this.opts.file);
    } catch (err) {
      removeSqlite(build);
      throw new VaultIndexError('open_failed', 'the rebuilt vault index could not be installed');
    }
    try {
      return { db: openConfigured(this.opts.file), report };
    } catch {
      throw new VaultIndexError('open_failed', 'the rebuilt vault index could not be opened');
    }
  }

  private syncDatabase(db: Database.Database, force: boolean, gapMs: number = SYNC_GAP_MS): SyncReport {
    const started = Date.now();
    const logical = this.clock();
    const last = readLastSync(db);
    if (!force && last !== null && logical - last < gapMs) return skippedReport(db, started);
    const walk = walkVaultNotes(this.opts.root, this.walkOpts());
    if (walk.rootMissing) throw new VaultIndexError('root_missing', 'the vault root is not a directory');
    const existing = loadExisting(db);
    const plan = emptyPlan(walk);
    for (const file of walk.files) classify(file, existing.get(file.rel), last, plan, readNoteText);
    return this.finishSync(db, plan, logical, started);
  }

  warm(): Promise<SyncReport> {
    return this.syncAsync({ gapMs: SYNC_GAP_MS });
  }

  syncAsync(opts?: { force?: boolean; gapMs?: number }): Promise<SyncReport> {
    if (this.inflight) return this.inflight;
    const started = Date.now();
    let db: Database.Database;
    try { db = this.handle(); } catch (err) { return Promise.reject(err); }
    const logical = this.clock();
    const last = readLastSync(db);
    if (!opts?.force && last !== null && logical - last < (opts?.gapMs ?? SYNC_GAP_MS)) {
      return Promise.resolve(skippedReport(db, started));
    }
    this.touched = new Set();
    const run: Promise<SyncReport> = this.syncInSlices(db, last, logical, started).finally(() => {
      if (this.inflight !== run) return;
      this.inflight = null;
      this.touched = null;
    });
    this.inflight = run;
    return run;
  }

  /**
   * `sync` without holding the thread: the walk and the reads of changed notes
   * await the disk, and a long batch of note writes is split with a yield
   * between slices. Rows a search refreshes meanwhile (`touched`) are newer
   * than what this walk read, so they are left as they are. A sync or a
   * rebuild that finishes meanwhile wrote a newer picture of the disk: this
   * one then stops without writing.
   */
  private async syncInSlices(db: Database.Database, last: number | null, logical: number, started: number): Promise<SyncReport> {
    const generationAtStart = readMeta(db, 'generation');
    const walk = await walkVaultNotesAsync(this.opts.root, this.walkOpts());
    if (walk.rootMissing) throw new VaultIndexError('root_missing', 'the vault root is not a directory');
    if (!this.stillCurrent(db, generationAtStart)) return skippedReport(this.handle(), started);

    // On a cold start every note is new, so reading the changed ones is most of the work.
    const snapshot = loadExisting(db);
    const texts = new Map<string, string | null>();
    let sinceYield = 0;
    for (const file of walk.files) {
      if (needsRead(file, snapshot.get(file.rel), last)) {
        let text: string | null;
        try { text = await readFile(file.abs, 'utf8'); } catch { text = null; }
        texts.set(file.rel, text);
      }
      sinceYield += 1;
      if (sinceYield >= NOTES_PER_SLICE) {
        sinceYield = 0;
        await yieldToLoop();
      }
    }
    if (!this.stillCurrent(db, generationAtStart)) return skippedReport(this.handle(), started);

    // From here to the first yield nothing else runs: the rows read now are the rows written.
    const touched = this.touched ?? new Set<string>();
    const existing = loadExisting(db);
    const plan = emptyPlan(walk);
    plan.kept = touched;
    // A row whose stamp moved after the snapshot was not read above. Only a refresh moves one,
    // and a refreshed rel is skipped, so the disk read here is a fallback that should not run.
    const read = (file: NoteFile): string | null => {
      const text = texts.get(file.rel);
      return text === undefined ? readNoteText(file) : text;
    };
    for (const file of walk.files) {
      if (touched.has(file.rel)) continue;
      classify(file, existing.get(file.rel), last, plan, read);
    }

    const writes = contentWrites(plan);
    if (writes.length > NOTES_PER_SLICE) {
      const generation = nextGeneration(db);
      for (let at = 0; at < writes.length; at += NOTES_PER_SLICE) {
        await yieldToLoop();
        if (!this.stillCurrent(db, generationAtStart)) return skippedReport(this.handle(), started);
        const slice = writes.slice(at, at + NOTES_PER_SLICE).filter((write) => !touched.has(write.note.rel));
        db.transaction(() => { writeContent(db, slice, generation); })();
        plan.prewritten += slice.length;
      }
      plan.contentUpdates = [];
      plan.inserts = [];
      plan.timeUpdates = plan.timeUpdates.filter((row) => !touched.has(row.rel));
      if (!this.stillCurrent(db, generationAtStart)) return skippedReport(this.handle(), started);
    }
    return this.finishSync(db, plan, logical, started);
  }

  private walkOpts(): WalkOpts {
    return {
      skipDirs: this.opts.skipDirs,
      maxNotes: this.noteCap,
      maxNoteBytes: this.maxNoteBytes,
      listDir: this.opts.listDir,
    };
  }

  /** False once the index was closed, rebuilt, or synced by someone else since `generation` was read. */
  private stillCurrent(db: Database.Database, generation: string | null): boolean {
    return this.db === db && db.open && readMeta(db, 'generation') === generation;
  }

  private finishSync(db: Database.Database, plan: Plan, logical: number, started: number): SyncReport {
    const removed = applyPlan(db, plan, logical);
    // A time-only stamp change does not alter tokens. Content does.
    if (plan.inserts.length > 0 || plan.contentUpdates.length > 0 || plan.prewritten > 0 || removed > 0) this.vocabCache = null;
    return {
      scanned: plan.scanned,
      added: plan.added,
      updated: plan.updated,
      removed,
      unchanged: plan.unchanged,
      skippedLarge: plan.skippedLarge,
      capped: plan.capped,
      complete: plan.complete,
      rebuilt: false,
      ms: Date.now() - started,
    };
  }

  private searchStage(stage: MatchStage, terms: readonly (readonly string[])[], limit: number): IndexCandidate[] {
    if (stage === 'all-terms' || stage === 'prefix') return this.searchFts(stage, terms, limit);
    if (stage === 'substring') return this.searchSubstring(terms, limit);
    return this.searchMostTerms(terms, limit);
  }

  private searchFts(stage: 'all-terms' | 'prefix', terms: readonly (readonly string[])[], limit: number): IndexCandidate[] {
    const match = ftsMatch(terms, stage === 'prefix' ? 'prefix' : 'phrase');
    if (!match) return [];
    const rows = this.handle().prepare(`
      SELECT n.id, n.rel, n.size, n.mtime_ms, n.sha256, n.title, n.tags, n.path_text, n.headings, n.body,
             n.title_raw, n.claimed_tier, n.superseded, n.note_date, n.applies_to, n.note_type, n.has_evidence,
             -bm25(notes_fts, 8.0, 5.0, 4.0, 3.0, 1.0) AS lex
      FROM notes_fts
      JOIN notes n ON n.id = notes_fts.rowid
      WHERE notes_fts MATCH ?
      ORDER BY lex DESC, n.rel ASC
      LIMIT ?
    `).all(match, limit) as NoteRow[];
    return rows.map((row) => {
      const lex = typeof row.lex === 'number' && row.lex > 0 ? row.lex : lexicalScore(rowFields(row), terms);
      return rowToCandidate(row, stage, lex);
    });
  }

  /**
   * Sentence-like queries (three or more content words). Words are weighed by
   * how few notes hold them, so the search needs the document frequency of
   * each: one count per word, taken from the index. The candidates are the best
   * notes of an OR over the informative words by FTS5's BM25, which already
   * normalises for length; the shared scorer then ranks them like the scan does.
   */
  private searchRelaxed(terms: readonly (readonly string[])[], limit: number): IndexCandidate[] {
    if (mostTermsNeeded(contentGroups(terms).length) === null) return [];
    const db = this.handle();
    const docs = this.countNotes(db);
    const avg = db.prepare('SELECT avg(size) AS size FROM notes').get() as { size: number | null };
    const frequency = (words: readonly string[]): number => {
      const match = ftsMatch([words], 'prefix');
      if (!match) return 0;
      const row = db.prepare('SELECT count(*) AS n FROM notes_fts WHERE notes_fts MATCH ?').get(match) as { n: number };
      return row.n;
    };
    const plan = planRelaxed(terms, docs, avg.size ?? 0, frequency);
    if (!plan) return [];
    const match = ftsMatch(plan.informative.map((i) => relaxedWords(plan, i)), 'prefix', ' OR ');
    if (!match) return [];
    const rows = db.prepare(`
      SELECT n.id, n.rel, n.size, n.mtime_ms, n.sha256, n.title, n.tags, n.path_text, n.headings, n.body,
             n.title_raw, n.claimed_tier, n.superseded, n.note_date, n.applies_to, n.note_type, n.has_evidence
      FROM notes_fts
      JOIN notes n ON n.id = notes_fts.rowid
      WHERE notes_fts MATCH ?
      ORDER BY bm25(notes_fts, 8.0, 5.0, 4.0, 3.0, 1.0) ASC, n.rel ASC
      LIMIT ?
    `).all(match, RELAXED_POOL) as NoteRow[];
    const hits: IndexCandidate[] = [];
    for (const row of rows) {
      const fields = rowFields(row);
      if (!relaxedCovers(fields, plan)) continue;
      hits.push(rowToCandidate(row, 'most-terms', relaxedScore(fields, row.size, plan)));
    }
    hits.sort((a, b) => b.lex - a.lex || a.rel.localeCompare(b.rel));
    return hits.slice(0, limit);
  }

  private searchSubstring(terms: readonly (readonly string[])[], limit: number): IndexCandidate[] {
    const params: string[] = [];
    const clauses: string[] = [];
    for (const group of terms) {
      const ors: string[] = [];
      for (const term of group) {
        if (!term) continue;
        ors.push('(instr(title, ?) > 0 OR instr(tags, ?) > 0 OR instr(path_text, ?) > 0 OR instr(headings, ?) > 0 OR instr(body, ?) > 0)');
        params.push(term, term, term, term, term);
      }
      if (ors.length === 0) return [];
      clauses.push(`(${ors.join(' OR ')})`);
    }
    if (clauses.length === 0) return [];
    const rows = this.handle().prepare(`
      SELECT id, rel, size, mtime_ms, sha256, title, tags, path_text, headings, body,
             title_raw, claimed_tier, superseded, note_date, applies_to, note_type, has_evidence
      FROM notes
      WHERE ${clauses.join(' AND ')}
    `).all(...params) as NoteRow[];
    return rankRows(rows, 'substring', terms, limit);
  }

  private searchMostTerms(terms: readonly (readonly string[])[], limit: number): IndexCandidate[] {
    const content = contentGroups(terms);
    const needed = mostTermsNeeded(content.length);
    if (needed === null) return [];
    const rows = this.handle().prepare(`
      SELECT id, rel, size, mtime_ms, sha256, title, tags, path_text, headings, body,
             title_raw, claimed_tier, superseded, note_date, applies_to, note_type, has_evidence
      FROM notes
    `).all() as NoteRow[];
    const hits: IndexCandidate[] = [];
    for (const row of rows) {
      const fields = rowFields(row);
      let matched = 0;
      for (const group of content) if (groupOccurs(fields, group, 'substr')) matched += 1;
      if (matched >= needed) hits.push(rowToCandidate(row, 'most-terms', lexicalScore(fields, terms)));
    }
    hits.sort((a, b) => b.lex - a.lex || a.rel.localeCompare(b.rel));
    return hits.slice(0, limit);
  }

  private rootReadable(): boolean {
    try { return statSync(this.opts.root).isDirectory(); } catch { return false; }
  }

  private readNote(rel: string): NoteRow | null {
    const row = this.handle().prepare(`
      SELECT id, rel, size, mtime_ms, sha256, title, tags, path_text, headings, body,
             title_raw, claimed_tier, superseded, note_date, applies_to, note_type, has_evidence
      FROM notes WHERE rel = ?
    `).get(rel) as NoteRow | undefined;
    return row ?? null;
  }

  private deleteRel(rel: string): void {
    const db = this.handle();
    this.touched?.add(rel);
    db.transaction(() => {
      db.prepare('DELETE FROM notes WHERE rel = ?').run(rel);
      syncLinks(db);
    })();
    this.vocabCache = null;
  }

  private upsert(note: StoredNote): void {
    this.vocabCache = null;
    const db = this.handle();
    this.touched?.add(note.rel);
    db.transaction(() => {
      const existing = db.prepare('SELECT id FROM notes WHERE rel = ?').get(note.rel) as { id: number } | undefined;
      if (!existing) {
        const generation = Number(readMeta(db, 'generation') ?? '0') || 0;
        insertNote(db, note, generation);
      } else {
        db.prepare(`
          UPDATE notes SET
            size = ?, mtime_ms = ?, sha256 = ?,
            title = ?, tags = ?, path_text = ?, headings = ?, body = ?,
            title_raw = ?, claimed_tier = ?, superseded = ?, note_date = ?, applies_to = ?, note_type = ?, has_evidence = ?,
            link_targets = ?
          WHERE id = ?
        `).run(
          note.size, note.mtimeMs, note.sha256,
          note.title, note.tags, note.pathText, note.headings, note.body,
          note.titleRaw, note.claimedTier, note.superseded, note.noteDate, note.appliesTo, note.noteType, note.hasEvidence,
          note.linkTargets,
          existing.id,
        );
      }
      syncLinks(db);
    })();
  }

  private countNotes(db: Database.Database): number {
    const row = db.prepare('SELECT count(*) AS n FROM notes').get() as { n: number };
    return row.n;
  }
}

export function openVaultIndex(opts: VaultIndexOptions): VaultIndex {
  return new VaultIndexImpl(opts);
}

function emptyPlan(walk: WalkResult): Plan {
  return {
    seenIds: [],
    timeUpdates: [],
    contentUpdates: [],
    inserts: [],
    added: 0,
    updated: 0,
    unchanged: 0,
    scanned: walk.files.length + walk.skippedLarge,
    skippedLarge: walk.skippedLarge,
    capped: walk.capped,
    complete: walk.complete,
    unreadable: walk.unreadable,
    failed: walk.failed,
    kept: new Set<string>(),
    prewritten: 0,
  };
}

function skippedReport(db: Database.Database, started: number): SyncReport {
  return {
    scanned: 0, added: 0, updated: 0, removed: 0, unchanged: 0,
    skippedLarge: 0, capped: readMeta(db, 'capped') === '1', complete: true, rebuilt: false,
    ms: Date.now() - started,
  };
}

function readNoteText(file: NoteFile): string | null {
  try { return readFileSync(file.abs, 'utf8'); } catch { return null; }
}

/** Whether the bytes must be read: the row is missing, its stamp moved, or the stamp is too recent to trust. */
function needsRead(file: NoteFile, row: ExistingRow | undefined, last: number | null): boolean {
  const sameStamp = !!row && row.size === file.size && row.mtime_ms === file.mtimeMs;
  // A stamp within 3 s of the previous sync is too coarse to trust: the bytes may have changed.
  const recent = last !== null && file.mtimeMs <= last && last - file.mtimeMs < STAMP_WINDOW_MS;
  return !(row && sameStamp && !recent);
}

function classify(
  file: NoteFile,
  row: ExistingRow | undefined,
  last: number | null,
  plan: Plan,
  read: (file: NoteFile) => string | null,
): void {
  if (row && !needsRead(file, row, last)) {
    plan.unchanged += 1;
    plan.seenIds.push(row.id);
    return;
  }
  const sameStamp = !!row && row.size === file.size && row.mtime_ms === file.mtimeMs;
  const text = read(file);
  if (text === null) {
    plan.complete = false;
    plan.failed.push(file.rel);
    if (row) plan.seenIds.push(row.id);
    return;
  }
  const note = noteFromFile(file.rel, text, file.size, file.mtimeMs);
  if (row && row.sha256 === note.sha256) {
    if (sameStamp) {
      plan.unchanged += 1;
      plan.seenIds.push(row.id);
    } else {
      plan.updated += 1;
      plan.timeUpdates.push({ id: row.id, rel: file.rel, size: note.size, mtime: note.mtimeMs });
    }
    return;
  }
  if (row) {
    plan.updated += 1;
    plan.contentUpdates.push({ id: row.id, note });
  } else {
    plan.added += 1;
    plan.inserts.push(note);
  }
}

function nextGeneration(db: Database.Database): number {
  const previous = Number(readMeta(db, 'generation') ?? '0');
  return Number.isFinite(previous) ? previous + 1 : 1;
}

function contentWrites(plan: Plan): ContentWrite[] {
  return [
    ...plan.contentUpdates.map((row) => ({ id: row.id, note: row.note })),
    ...plan.inserts.map((note) => ({ id: null, note })),
  ];
}

/** Writes note rows marked as seen by `generation`. The caller holds the transaction. */
function writeContent(db: Database.Database, writes: readonly ContentWrite[], generation: number): void {
  const content = db.prepare(`
    UPDATE notes SET
      size = ?, mtime_ms = ?, sha256 = ?, seen = ?,
      title = ?, tags = ?, path_text = ?, headings = ?, body = ?,
      title_raw = ?, claimed_tier = ?, superseded = ?, note_date = ?, applies_to = ?, note_type = ?, has_evidence = ?,
      link_targets = ?
    WHERE id = ?
  `);
  for (const write of writes) {
    const note = write.note;
    if (write.id === null) {
      insertNote(db, note, generation);
      continue;
    }
    content.run(
      note.size, note.mtimeMs, note.sha256, generation,
      note.title, note.tags, note.pathText, note.headings, note.body,
      note.titleRaw, note.claimedTier, note.superseded, note.noteDate, note.appliesTo, note.noteType, note.hasEvidence,
      note.linkTargets,
      write.id,
    );
  }
}

function applyPlan(db: Database.Database, plan: Plan, logicalNow: number): number {
  const generation = nextGeneration(db);
  const removed = db.transaction(() => {
    const mark = db.prepare('UPDATE notes SET seen = ? WHERE id = ?');
    for (const id of plan.seenIds) mark.run(generation, id);
    const times = db.prepare('UPDATE notes SET size = ?, mtime_ms = ?, seen = ? WHERE id = ?');
    for (const row of plan.timeUpdates) times.run(row.size, row.mtime, generation, row.id);
    writeContent(db, contentWrites(plan), generation);
    const stale = db.prepare('SELECT id, rel FROM notes WHERE seen != ?').all(generation) as Array<{ id: number; rel: string }>;
    const del = db.prepare('DELETE FROM notes WHERE id = ?');
    let gone = 0;
    for (const row of stale) {
      if (isKept(row.rel, plan)) continue;
      del.run(row.id);
      gone += 1;
    }
    const contentChanged = plan.inserts.length > 0 || plan.contentUpdates.length > 0 || plan.prewritten > 0;
    if (contentChanged || gone > 0) syncLinks(db);
    writeMeta(db, 'generation', String(generation));
    writeMeta(db, 'last_sync_at', String(logicalNow));
    writeMeta(db, 'capped', plan.capped ? '1' : '0');
    return gone;
  })();
  return removed;
}

function isKept(rel: string, plan: Plan): boolean {
  if (plan.kept.has(rel)) return true;
  if (plan.failed.includes(rel)) return true;
  for (const prefix of plan.unreadable) {
    if (rel === prefix || rel.startsWith(`${prefix}/`)) return true; // portability: vault keys always use / as the separator
  }
  return false;
}

function noteFromFile(rel: string, text: string, size: number, mtimeMs: number): StoredNote {
  const meta = parseNoteMeta(rel, text);
  const fields = foldedFieldsOf(rel, meta);
  return {
    rel,
    size,
    mtimeMs,
    sha256: createHash('sha256').update(text).digest('hex'),
    title: fields.title,
    tags: fields.tags,
    pathText: fields.path,
    headings: fields.headings,
    body: fields.body,
    titleRaw: meta.title,
    claimedTier: meta.claimedTier,
    superseded: meta.superseded ? 1 : 0,
    noteDate: meta.date,
    appliesTo: JSON.stringify(meta.appliesTo),
    noteType: meta.noteType,
    hasEvidence: meta.hasEvidence ? 1 : 0,
    linkTargets: JSON.stringify(extractNoteLinks(text)),
  };
}

function insertNote(db: Database.Database, note: StoredNote, generation: number): void {
  db.prepare(`
    INSERT INTO notes (
      rel, size, mtime_ms, sha256, seen,
      title, tags, path_text, headings, body, title_raw,
      claimed_tier, superseded, note_date, applies_to, note_type, has_evidence,
      link_targets
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    note.rel, note.size, note.mtimeMs, note.sha256, generation,
    note.title, note.tags, note.pathText, note.headings, note.body, note.titleRaw,
    note.claimedTier, note.superseded, note.noteDate, note.appliesTo, note.noteType, note.hasEvidence,
    note.linkTargets,
  );
}

/** Rebuild every edge from the targets stored on the notes. One name table for the whole vault. */
function syncLinks(db: Database.Database): void {
  const notes = db.prepare('SELECT id, rel, link_targets FROM notes').all() as Array<{
    id: number;
    rel: string;
    link_targets: string;
  }>;
  const idOf = new Map<string, number>();
  const rels: string[] = [];
  for (const note of notes) {
    idOf.set(note.rel, note.id);
    rels.push(note.rel);
  }
  const resolved = resolveVaultLinks(notes.map((note) => ({
    rel: note.rel,
    targets: parseList(note.link_targets),
  })), rels);
  const insert = db.prepare('INSERT OR IGNORE INTO note_links (from_id, to_id) VALUES (?, ?)');
  db.prepare('DELETE FROM note_links').run();
  for (const edge of resolved.edges) {
    const fromId = idOf.get(edge.from);
    const toId = idOf.get(edge.to);
    if (fromId === undefined || toId === undefined || fromId === toId) continue;
    insert.run(fromId, toId);
  }
  writeMeta(db, 'unresolved_links', String(resolved.unresolved));
}

function loadExisting(db: Database.Database): Map<string, ExistingRow> {
  const rows = db.prepare('SELECT id, rel, size, mtime_ms, sha256 FROM notes').all() as ExistingRow[];
  const map = new Map<string, ExistingRow>();
  for (const row of rows) map.set(row.rel, row);
  return map;
}

function createEmpty(file: string, root: string, skipDirs: ReadonlySet<string>): Database.Database {
  const db = openConfigured(file);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY,
      rel TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      seen INTEGER NOT NULL,
      title TEXT NOT NULL,
      tags TEXT NOT NULL,
      path_text TEXT NOT NULL,
      headings TEXT NOT NULL,
      body TEXT NOT NULL,
      title_raw TEXT NOT NULL,
      claimed_tier TEXT,
      superseded INTEGER NOT NULL DEFAULT 0,
      note_date TEXT,
      applies_to TEXT NOT NULL DEFAULT '[]',
      note_type TEXT,
      has_evidence INTEGER NOT NULL DEFAULT 0,
      link_targets TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE note_links (
      from_id INTEGER NOT NULL,
      to_id INTEGER NOT NULL,
      PRIMARY KEY (from_id, to_id)
    );
    CREATE INDEX note_links_from ON note_links(from_id);
    CREATE INDEX note_links_to ON note_links(to_id);
  `);
  createFts(db);
  db.exec(`
    CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
      INSERT INTO notes_fts(rowid, title, tags, path_text, headings, body)
      VALUES (new.id, new.title, new.tags, new.path_text, new.headings, new.body);
    END;
    CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, tags, path_text, headings, body)
      VALUES ('delete', old.id, old.title, old.tags, old.path_text, old.headings, old.body);
    END;
    CREATE TRIGGER notes_au AFTER UPDATE OF title, tags, path_text, headings, body ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, title, tags, path_text, headings, body)
      VALUES ('delete', old.id, old.title, old.tags, old.path_text, old.headings, old.body);
      INSERT INTO notes_fts(rowid, title, tags, path_text, headings, body)
      VALUES (new.id, new.title, new.tags, new.path_text, new.headings, new.body);
    END;
  `);
  writeMeta(db, 'schema', String(VAULT_INDEX_SCHEMA));
  writeMeta(db, 'fold_version', String(FOLD_VERSION));
  writeMeta(db, 'root', root);
  writeMeta(db, 'skip_signature', skipSignature(skipDirs));
  writeMeta(db, 'capped', '0');
  writeMeta(db, 'generation', '0');
  return db;
}

function createFts(db: Database.Database): void {
  const tokenizers = [
    "tokenize = 'unicode61 remove_diacritics 2'",
    "tokenize = 'unicode61 remove_diacritics 1'",
    'tokenize = unicode61',
  ];
  let last: unknown = null;
  let created = false;
  for (const tokenizer of tokenizers) {
    try {
      db.exec(`
        CREATE VIRTUAL TABLE notes_fts USING fts5(
          title, tags, path_text, headings, body,
          content='notes', content_rowid='id',
          ${tokenizer}
        );
      `);
      created = true;
      break;
    } catch (err) {
      last = err;
    }
  }
  if (!created) {
    const message = last instanceof Error ? last.message : 'fts5 tokenizer rejected';
    throw new VaultIndexError('open_failed', message);
  }
  // A view over the FTS index: it follows inserts and deletes, so it is not
  // rebuilt on its own. 'row' yields one term plus its document frequency.
  try {
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS notes_vocab USING fts5vocab(notes_fts, 'row');");
  } catch (err) {
    const message = err instanceof Error ? err.message : 'fts5 vocabulary table rejected';
    throw new VaultIndexError('open_failed', message);
  }
}

function openConfigured(file: string): Database.Database {
  const db = new Database(file);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 2000');
    return db;
  } catch (err) {
    // sqlite3_open accepts a non-database file and only fails on the first
    // statement. Leaving that handle open keeps the file locked on Windows,
    // so a rebuild cannot replace it.
    try { db.close(); } catch { /* already closed */ }
    throw err;
  }
}

function schemaHealthy(db: Database.Database): boolean {
  try {
    const notes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes'").get();
    const fts = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts'").get();
    const vocab = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes_vocab'").get();
    const links = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'note_links'").get();
    const fromIdx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'note_links_from'").get();
    const toIdx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'note_links_to'").get();
    if (!notes || !fts || !vocab || !links || !fromIdx || !toIdx) return false;
    db.prepare('SELECT count(*) AS n FROM notes').get();
    db.prepare('SELECT count(*) AS n FROM note_links').get();
    return true;
  } catch {
    return false;
  }
}

function identityMatches(db: Database.Database, root: string, skipDirs: ReadonlySet<string>): boolean {
  return readMeta(db, 'schema') === String(VAULT_INDEX_SCHEMA)
    && readMeta(db, 'fold_version') === String(FOLD_VERSION)
    && readMeta(db, 'root') === root
    && readMeta(db, 'skip_signature') === skipSignature(skipDirs);
}

function skipSignature(skipDirs: ReadonlySet<string>): string {
  return createHash('sha256').update([...skipDirs].sort().join('\n')).digest('hex');
}

function readMeta(db: Database.Database, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

function writeMeta(db: Database.Database, key: string, value: string): void {
  db.prepare(`
    INSERT INTO meta(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value);
}

function readLastSync(db: Database.Database): number | null {
  const raw = readMeta(db, 'last_sync_at');
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function removeSqlite(file: string): void {
  rmSync(file, { force: true });
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
}

function replaceDatabase(from: string, to: string): void {
  const holding = `${to}.old-${process.pid}`;
  const wal = `${to}-wal`;
  const shm = `${to}-shm`;
  const heldWal = `${holding}-wal`;
  const heldShm = `${holding}-shm`;
  rmSync(holding, { force: true });
  rmSync(heldWal, { force: true });
  rmSync(heldShm, { force: true });
  if (existsSync(to)) renameSync(to, holding);
  if (existsSync(wal)) renameSync(wal, heldWal);
  if (existsSync(shm)) renameSync(shm, heldShm);
  try {
    renameSync(from, to);
  } catch (err) {
    if (!existsSync(to) && existsSync(holding)) renameSync(holding, to);
    if (!existsSync(wal) && existsSync(heldWal)) renameSync(heldWal, wal);
    if (!existsSync(shm) && existsSync(heldShm)) renameSync(heldShm, shm);
    throw err;
  }
  rmSync(holding, { force: true });
  rmSync(heldWal, { force: true });
  rmSync(heldShm, { force: true });
  rmSync(`${from}-wal`, { force: true });
  rmSync(`${from}-shm`, { force: true });
}

function tidySidecars(file: string): void {
  const dir = dirname(file);
  const base = basename(file);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(`${base}.build-`)) continue;
    rmSync(join(dir, name), { force: true });
  }
  if (!existsSync(file)) {
    const olds = names.filter((name) => name.startsWith(`${base}.old-`) && !name.endsWith('-wal') && !name.endsWith('-shm'));
    const old = olds.sort()[0];
    if (old) {
      try { renameSync(join(dir, old), file); } catch { /* a later rebuild replaces it */ }
    }
  }
}

function ftsMatch(groups: readonly (readonly string[])[], mode: 'phrase' | 'prefix', joiner = ' AND '): string | null {
  const parts: string[] = [];
  for (const group of groups) {
    const options: string[] = [];
    for (const term of group) {
      const pieces = term.split(/[^a-z0-9]+/).filter((piece) => piece.length > 0);
      if (pieces.length === 0) continue;
      if (mode === 'phrase') {
        options.push(pieces.length === 1 ? `"${pieces[0]}"` : `"${pieces.join(' ')}"`);
      } else {
        const prefixed = pieces.map((piece) => `${piece}*`);
        options.push(prefixed.length === 1 ? prefixed[0]! : `(${prefixed.join(' AND ')})`);
      }
    }
    if (options.length === 0) return null;
    parts.push(options.length === 1 ? options[0]! : `(${options.join(' OR ')})`);
  }
  if (parts.length === 0) return null;
  return parts.join(joiner);
}

function contentGroups(terms: readonly (readonly string[])[]): (readonly string[])[] {
  return terms.filter((group) => {
    const head = group[0];
    return !!head && !QUERY_STOPWORDS.has(head);
  });
}

function mostTermsNeeded(contentCount: number): number | null {
  if (contentCount < 3) return null;
  const needed = Math.max(2, Math.ceil(contentCount * 0.6));
  return needed <= contentCount ? needed : null;
}

function rowFields(row: NoteRow): FoldedFields {
  return { title: row.title, tags: row.tags, path: row.path_text, headings: row.headings, body: row.body };
}

function rankRows(rows: NoteRow[], stage: MatchStage, terms: readonly (readonly string[])[], limit: number): IndexCandidate[] {
  const hits = rows.map((row) => rowToCandidate(row, stage, lexicalScore(rowFields(row), terms)));
  hits.sort((a, b) => b.lex - a.lex || a.rel.localeCompare(b.rel));
  return hits.slice(0, limit);
}

function rowToCandidate(row: NoteRow, stage: MatchStage, lex: number): IndexCandidate {
  return { ...rowToNote(row), lex, stage };
}

function rowToNote(row: NoteRow): IndexedNote {
  return {
    rel: row.rel,
    size: row.size,
    mtimeMs: row.mtime_ms,
    sha256: row.sha256,
    title: row.title_raw,
    claimedTier: isTier(row.claimed_tier) ? row.claimed_tier : null,
    superseded: row.superseded === 1,
    date: row.note_date,
    appliesTo: parseList(row.applies_to),
    noteType: row.note_type,
    hasEvidence: row.has_evidence === 1,
  };
}

function storedToNote(note: StoredNote): IndexedNote {
  return {
    rel: note.rel,
    size: note.size,
    mtimeMs: note.mtimeMs,
    sha256: note.sha256,
    title: note.titleRaw,
    claimedTier: note.claimedTier,
    superseded: note.superseded === 1,
    date: note.noteDate,
    appliesTo: parseList(note.appliesTo),
    noteType: note.noteType,
    hasEvidence: note.hasEvidence === 1,
  };
}

function parseList(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function isTier(value: string | null): value is VaultTier {
  return value !== null && TIERS.has(value);
}

function safeRel(rel: string): boolean {
  if (!rel || rel.includes('\0')) return false;
  const parts = rel.split('/');
  return parts.length > 0 && parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

function staysInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).includes('..');
}

function errorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return '';
}

