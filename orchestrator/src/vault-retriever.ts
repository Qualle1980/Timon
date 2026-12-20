/**
 * Search over a vault: the legacy walk, a ranked scan, or the full-text index.
 *
 * Trust comes from the caller, which reads the ledgers and the hash of the
 * note. Front matter can only lower or hide a note. The index is disposable:
 * if it cannot be opened or searched, it is rebuilt once, and after that the
 * scan answers with `degraded` set.
 *
 * The index path ranks from the stored row. One lstat checks that the file
 * still has the stored size and modification time. The file is opened only
 * for a note that can be returned, or when that lstat says the bytes changed.
 */
import { createHash } from 'node:crypto';
import { type Dirent, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type { VaultHit, VaultSearchResult, VaultTrust } from './vault.js';
import {
  type FoldedFields,
  type NoteMeta,
  QUERY_STOPWORDS,
  type VaultTier,
  foldMapped,
  foldText,
  foldedFieldsOf,
  groupOccurs,
  lexicalScore,
  parseNoteMeta,
  planRelaxed,
  relaxedCovers,
  relaxedScore,
} from './vault-note-meta.js';
import {
  type IndexCandidate,
  type MatchStage,
  type NoteNeighbor,
  type SyncReport,
  VAULT_INDEX_NOTE_CAP,
  type VaultIndex,
  VaultIndexError,
  type VocabTerm,
  openVaultIndex,
  walkVaultNotes,
} from './vault-index.js';

export type VaultSearchVariant = 'legacy' | 'scan' | 'index';

export interface VaultSearchOptions {
  limit?: number;
  includeSuperseded?: boolean;
  scope?: { project?: string };
  /**
   * Notes Timon itself wrote since the last search (vault-relative). Indexed
   * one by one before this search, so the very next search finds them without
   * a walk of the whole vault.
   */
  written?: readonly string[];
  /**
   * Start the background sync now instead of after the one-minute gap: the
   * caller lost track of some writes and `written` is not the full list.
   */
  syncNow?: boolean;
}

/** Additive: the four old fields stay, so today's callers keep working unchanged. */
export interface VaultHitV2 extends VaultHit {
  title: string;
  tier: VaultTier | null;
  superseded: boolean;
  date: string | null;
  /** Set only when this hit was added from a link. A direct hit leaves it off. */
  via?: 'link';
  /** Vault path of the seed hit the link was read from. */
  viaFrom?: string;
}

/**
 * A typed piece that was not in the index, and the vocabulary terms searched
 * in its place. Note text is not included: `to` is terms only.
 */
export interface VaultSearchCorrection {
  from: string;
  to: readonly string[];
}

export interface VaultSearchResultV2 extends VaultSearchResult {
  hits: VaultHitV2[];
  /** The variant that actually answered. Scan, when the index could not. */
  variant: VaultSearchVariant;
  degraded: boolean;
  stage: MatchStage | null;
  /** Matched but hidden. A count only: paths of hidden notes are not returned. */
  hiddenSuperseded: number;
  /**
   * Set only by the index variant, and only when a piece was rewritten.
   * Scan and legacy leave it absent.
   */
  corrections?: VaultSearchCorrection[];
}

/** Trust of one note from the ledgers. Built once per search by the caller. */
export type TrustResolver = (rel: string, sha256: string) => VaultTrust;
/** Tier vouched for by Timon's own record. Absent until that record exists. */
export type TierResolver = (rel: string, sha256: string) => 'verified' | 'confirmed' | null;

export interface RetrieverDeps {
  variant: () => VaultSearchVariant;
  loadTrust: () => TrustResolver;
  loadTier?: () => TierResolver;
  legacy: (root: string, query: string, opts?: { limit?: number }) => VaultSearchResult;
  indexFile: string;
  skipDirs: ReadonlySet<string>;
  folderWeights?: readonly { prefix: string; weight: number }[];
  synonyms?: ReadonlyMap<string, readonly string[]>;
  now?: () => number;
  /** Counts and durations only. Never a query, a path or note text. */
  log?: (line: string) => void;
  /**
   * Open every candidate before ranking. Tests set this to compare with the
   * previous search. A normal search leaves it unset.
   */
  readEveryCandidate?: boolean;
  /**
   * Fires once a note file is opened. `candidate` is a query hit being checked.
   * `neighbor` is a link read and stays outside that count.
   */
  onNoteRead?: (kind: 'candidate' | 'neighbor') => void;
  /** Directory listing of the index walk. Tests count walks with it; the default reads the disk. */
  listDir?: (dir: string) => Dirent[];
}

export interface VaultRetriever {
  search(query: string, opts?: VaultSearchOptions): VaultSearchResultV2;
  warm(): Promise<void>;
  /** Resolves once no background sync of the index runs. */
  idle(): Promise<void>;
  status(): { variant: VaultSearchVariant; degraded: boolean; notes: number | null; lastSyncAt: number | null };
  close(): void;
}

/** Pure, so the ranking can be checked without a disk. */
export interface RankInput {
  rel: string;
  lex: number;
  trust: VaultTrust;
  ledgerTier: 'verified' | 'confirmed' | null;
  meta: Pick<NoteMeta, 'claimedTier' | 'superseded' | 'date' | 'appliesTo'>;
}

export interface RankContext {
  maxLex: number;
  nowMs: number;
  scopeProject?: string;
  folderWeights: readonly { prefix: string; weight: number }[];
}

const CANDIDATE_CAP = 200;
const MAX_NOTE_BYTES = 1_000_000;
const SNIPPET_CHARS = 240;
const SNIPPET_BEFORE = 60;

/**
 * Ordinary folder names only. A caller's own vault paths stay in the setting
 * (`folderWeights`); every folder that matches nothing here stays at 1.
 */
const GENERIC_PARTS: ReadonlyArray<{ name: string; weight: number }> = [
  { name: 'inbox', weight: 0.9 },
  { name: 'eingang', weight: 0.9 },
  { name: 'archiv', weight: 0.7 },
  { name: 'archive', weight: 0.7 },
];

type Groups = readonly (readonly string[])[];

interface RankedHit {
  hit: VaultHitV2;
  date: string | null;
  sha256: string;
  /** The snippet already comes from the file, so a later pass must not open it again. */
  bodyReady: boolean;
}

interface Prepared {
  rel: string;
  /** Null when the row was ranked from the index and the file is still closed. */
  text: string | null;
  meta: NoteMeta;
  fields: FoldedFields;
  sha256: string;
  lex: number;
}

const EMPTY_FIELDS: FoldedFields = Object.freeze({
  title: '',
  tags: '',
  path: '',
  headings: '',
  body: '',
});

/**
 * What the note is allowed to count as. A forged header can only make this
 * worse: a self-set verified or confirmed claim is ignored unless a person
 * accepted that exact text, or the tier record says so.
 */
export function effectiveTier(input: RankInput): VaultTier | null {
  if (input.meta.superseded || input.meta.claimedTier === 'superseded') return 'superseded';
  if (input.ledgerTier === 'verified' || input.ledgerTier === 'confirmed') return input.ledgerTier;
  if (
    input.trust === 'agent-approved'
    && (input.meta.claimedTier === 'verified' || input.meta.claimedTier === 'confirmed')
  ) return input.meta.claimedTier;
  if (input.meta.claimedTier === 'observed') return 'observed';
  if (input.trust === 'agent') return 'observed';
  return null;
}

/** How old the last walk of the whole vault may be before a search starts another in the background. */
export const SEARCH_SYNC_GAP_MS = 60_000;
/** A background sync slower than this is logged, so a slow disk shows in the daemon log. */
const SLOW_SYNC_MS = 2_000;

const LINK_SEED_CAP = 5;
const LINK_NEIGHBOR_CAP = 5;

/**
 * Seed score times one half, divided by log2(2 + how many notes the neighbor
 * touches). A hub is linked from everywhere, so it must not outrank a note
 * a person actually pointed at. The result stays below the seed score.
 */
export function linkNeighborScore(seedScore: number, degree: number): number {
  if (!Number.isFinite(seedScore) || seedScore <= 0) return 0;
  const links = Number.isFinite(degree) && degree > 0 ? degree : 0;
  const span = Math.log2(2 + links);
  if (!Number.isFinite(span) || span <= 0) return 0;
  const rounded = Math.round((seedScore * 0.5 / span) * 10_000) / 10_000;
  if (rounded < seedScore) return rounded;
  const nudged = Math.round((seedScore - 0.0001) * 10_000) / 10_000;
  return nudged > 0 ? nudged : 0;
}

/** `(lex / maxLex) × tier × trust × folder × age × scope`, rounded to 4 places. */
export function rankScore(input: RankInput, ctx: RankContext): number {
  const ratio = ctx.maxLex > 0 ? input.lex / ctx.maxLex : 0;
  const raw = ratio
    * tierFactor(effectiveTier(input))
    * trustFactor(input.trust)
    * folderWeight(input.rel, ctx.folderWeights)
    * ageFactor(input.meta.date, ctx.nowMs)
    * scopeFactor(input.meta.appliesTo, ctx.scopeProject);
  if (!Number.isFinite(raw)) return 0;
  return Math.round(raw * 10_000) / 10_000;
}

export function createVaultRetriever(root: string, deps: RetrieverDeps): VaultRetriever {
  return new Retriever(root, deps);
}

class Retriever implements VaultRetriever {
  private index: VaultIndex | null = null;
  private degraded = false;
  /** The array `vocabulary()` returned. A new array means the index reloaded. */
  private vocabSource: readonly VocabTerm[] | null = null;
  private prepared: SearchVocabulary | null = null;
  /** The background sync this retriever waits on, so a burst of searches starts one walk. */
  private background: Promise<SyncReport> | null = null;

  constructor(
    private readonly root: string,
    private readonly deps: RetrieverDeps,
  ) {}

  search(raw: string, opts?: VaultSearchOptions): VaultSearchResultV2 {
    const started = Date.now();
    const result = this.dispatch(raw, opts);
    this.writeLog(result, Date.now() - started);
    return result;
  }

  async warm(): Promise<void> {
    if (knownVariant(this.deps.variant()) !== 'index') return;
    try {
      const index = this.ensureIndex();
      await this.syncInBackground(index, { warm: true });
      this.degraded = false;
    } catch (err) {
      this.dropIndex();
      if (!(err instanceof VaultIndexError && err.code === 'root_missing')) this.degraded = true;
    }
  }

  async idle(): Promise<void> {
    while (this.background) {
      try { await this.background; } catch { /* reported where it was started */ }
    }
  }

  status(): { variant: VaultSearchVariant; degraded: boolean; notes: number | null; lastSyncAt: number | null } {
    const variant = knownVariant(this.deps.variant());
    let notes: number | null = null;
    let lastSyncAt: number | null = null;
    if (this.index) {
      try {
        const row = this.index.status();
        notes = row.notes;
        lastSyncAt = row.lastSyncAt;
      } catch {
        notes = null;
        lastSyncAt = null;
      }
    }
    return { variant, degraded: this.degraded, notes, lastSyncAt };
  }

  close(): void {
    try { this.index?.close(); } catch { /* already closed */ }
    this.index = null;
    this.vocabSource = null;
    this.prepared = null;
  }

  private dispatch(raw: string, opts: VaultSearchOptions | undefined): VaultSearchResultV2 {
    const variant = knownVariant(this.deps.variant());
    if (variant === 'legacy') return this.legacyResult(raw, opts);
    const q = String(raw ?? '').trim();
    const limit = clampLimit(opts?.limit);
    if (!q) return bareResult('', variant, false);
    if (variant === 'scan') return this.scanResult(q, limit, opts, false);
    try {
      return this.indexResult(q, limit, opts);
    } catch (err) {
      if (err instanceof VaultIndexError && err.code === 'root_missing') return bareResult(q, 'index', false);
      this.dropIndex();
      try {
        return this.indexResult(q, limit, opts);
      } catch (again) {
        if (again instanceof VaultIndexError && again.code === 'root_missing') return bareResult(q, 'index', false);
        this.dropIndex();
        this.degraded = true;
        return this.scanResult(q, limit, opts, true);
      }
    }
  }

  private legacyResult(raw: string, opts: VaultSearchOptions | undefined): VaultSearchResultV2 {
    const old = this.deps.legacy(this.root, raw, { limit: opts?.limit });
    const hits: VaultHitV2[] = old.hits.map((hit) => ({
      path: hit.path,
      snippet: hit.snippet,
      score: hit.score,
      trust: hit.trust,
      title: titleFromRel(hit.path),
      tier: null,
      superseded: false,
      date: null,
    }));
    return {
      q: old.q,
      count: old.count,
      truncated: old.truncated,
      hits,
      variant: 'legacy',
      degraded: false,
      stage: null,
      hiddenSuperseded: 0,
    };
  }

  private scanResult(q: string, limit: number, opts: VaultSearchOptions | undefined, degraded: boolean): VaultSearchResultV2 {
    const terms = termGroups(q, this.deps.synonyms);
    const notes = this.readCorpus(terms);
    const won = relaxedPick(notes, terms) ?? pickStage(notes, terms);
    return this.finish(q, 'scan', degraded, won.stage, capRows(won.rows), terms, limit, opts);
  }

  private indexResult(q: string, limit: number, opts: VaultSearchOptions | undefined): VaultSearchResultV2 {
    const index = this.ensureIndex();
    this.catchUp(index, opts);
    const built = queryTerms(q, this.deps.synonyms, this.searchVocabulary(index));
    const collected = this.collect(index, built.groups);
    this.degraded = false;
    const result = this.finish(q, 'index', false, collected.stage, collected.rows, built.groups, limit, opts);
    if (built.corrections.length === 0) return result;
    return { ...result, corrections: built.corrections };
  }

  /**
   * Brings the index close enough to the disk for this search without walking
   * the vault in the request. A full walk stats every note: on a slow USB disk
   * it took 5 to 30 s and froze the daemon. So the search answers from the
   * index as it is and, at most once a minute, starts one walk in the
   * background. A note already indexed and edited since is still caught at
   * once: `screen` compares each candidate's size and modification time. A
   * note Timon just wrote is indexed on its own here (`written`), so the next
   * search finds it. Only a note a person adds outside Timon waits for the
   * background walk.
   *
   * An index that was never filled has nothing to answer from: its first build
   * is synchronous, once per index file. The daemon's warm-up normally does it
   * in the background before any search.
   */
  private catchUp(index: VaultIndex, opts: VaultSearchOptions | undefined): void {
    if (index.status().lastSyncAt === null) {
      index.sync({ force: true });
      return;
    }
    for (const rel of new Set(opts?.written ?? [])) {
      if (this.indexable(rel)) index.refresh(rel);
    }
    this.syncInBackground(index, { force: opts?.syncNow === true }).catch(() => {
      // A failed background walk leaves the index as it was; the next search
      // tries again, and a broken index fails that search, which falls back to scan.
    });
  }

  /** A note the walk would index: a markdown file outside every skipped folder. */
  private indexable(rel: string): boolean {
    if (!plainRel(rel) || !/\.md$/i.test(rel)) return false;
    return !rel.split('/').some((part) => this.deps.skipDirs.has(part));
  }

  private syncInBackground(index: VaultIndex, how: { force?: boolean; warm?: boolean }): Promise<SyncReport> {
    if (this.background) return this.background;
    const run = (how.warm ? index.warm() : index.syncAsync({ force: how.force, gapMs: SEARCH_SYNC_GAP_MS }))
      .then((report) => {
        if (report.ms > SLOW_SYNC_MS) {
          (this.deps.log ?? console.log)(
            `[vault] index sync ms=${report.ms} scanned=${report.scanned} added=${report.added} updated=${report.updated} removed=${report.removed}`,
          );
        }
        return report;
      })
      .finally(() => {
        if (this.background === run) this.background = null;
      });
    this.background = run;
    return run;
  }

  private searchVocabulary(index: VaultIndex): SearchVocabulary {
    const entries = index.vocabulary();
    if (this.prepared && this.vocabSource === entries) return this.prepared;
    this.vocabSource = entries;
    this.prepared = prepareSearchVocabulary(entries);
    return this.prepared;
  }

  private collect(index: VaultIndex, terms: Groups): { stage: MatchStage | null; rows: Prepared[] } {
    let candidates = index.query({ terms, limit: CANDIDATE_CAP });
    let pass = this.deps.readEveryCandidate === true
      ? this.materialize(index, candidates, terms, false)
      : this.screen(index, candidates, terms, false);
    if (pass.changed) {
      candidates = index.query({ terms, limit: CANDIDATE_CAP });
      pass = this.deps.readEveryCandidate === true
        ? this.materialize(index, candidates, terms, true)
        : this.screen(index, candidates, terms, true);
    }
    return { stage: candidates[0]?.stage ?? null, rows: pass.rows };
  }

  /**
   * Previous search: open every candidate, then rank. Kept so a test can prove
   * the ranked list did not change for notes the disk still holds as indexed.
   */
  private materialize(
    index: VaultIndex,
    candidates: readonly IndexCandidate[],
    terms: Groups,
    finalPass: boolean,
  ): { rows: Prepared[]; changed: boolean } {
    const rows: Prepared[] = [];
    let changed = false;
    for (const candidate of candidates) {
      const read = this.readCandidate(index, candidate, terms, finalPass);
      if (read === 'changed') {
        changed = true;
        continue;
      }
      if (read) rows.push(read);
    }
    return { rows, changed };
  }

  /**
   * Rank from the index row when size and modification time still match.
   * A missing file, a symlink or an oversized file is refreshed and drops out.
   * A stamp that moved is opened, hashed and, when the bytes differ, refreshed
   * so the query runs once more and the new bytes decide.
   */
  private screen(
    index: VaultIndex,
    candidates: readonly IndexCandidate[],
    terms: Groups,
    finalPass: boolean,
  ): { rows: Prepared[]; changed: boolean } {
    const rows: Prepared[] = [];
    let changed = false;
    for (const candidate of candidates) {
      const stamp = this.noteStamp(candidate.rel);
      if (stamp === 'drop') {
        if (!finalPass) {
          index.refresh(candidate.rel);
          changed = true;
        }
        continue;
      }
      if (stamp.size === candidate.size && stamp.mtimeMs === candidate.mtimeMs) {
        rows.push(preparedFromIndex(candidate));
        continue;
      }
      const read = this.readCandidate(index, candidate, terms, finalPass);
      if (read === 'changed') {
        changed = true;
        continue;
      }
      if (read) rows.push(read);
    }
    return { rows, changed };
  }

  /**
   * Open one candidate. A missing file drops out and its row is removed, so a
   * later candidate can take the place. A changed file is refreshed and the
   * query runs once more, so the new bytes decide.
   */
  private readCandidate(
    index: VaultIndex,
    candidate: IndexCandidate,
    terms: Groups,
    finalPass: boolean,
  ): Prepared | 'changed' | null {
    const read = this.readNote(candidate.rel, 'candidate');
    if (!read) {
      if (!finalPass) {
        index.refresh(candidate.rel);
        return 'changed';
      }
      return null;
    }
    if (read.sha256 !== candidate.sha256 && !finalPass) {
      index.refresh(candidate.rel);
      return 'changed';
    }
    const meta = parseNoteMeta(candidate.rel, read.text);
    const fields = foldedFieldsOf(candidate.rel, meta);
    const same = read.sha256 === candidate.sha256;
    if (!same && !stageMatches(fields, terms, candidate.stage)) return null;
    return {
      rel: candidate.rel,
      text: read.text,
      meta,
      fields,
      sha256: read.sha256,
      lex: same ? candidate.lex : lexicalScore(fields, terms),
    };
  }

  /** Size and modification time, or `drop` when the path must not be ranked. */
  private noteStamp(rel: string): { size: number; mtimeMs: number } | 'drop' {
    if (!plainRel(rel)) return 'drop';
    const abs = join(this.root, ...rel.split('/'));
    let listed: ReturnType<typeof lstatSync>;
    try { listed = lstatSync(abs); } catch { return 'drop'; }
    if (listed.isSymbolicLink() || !listed.isFile() || listed.size > MAX_NOTE_BYTES) return 'drop';
    return { size: listed.size, mtimeMs: Math.round(listed.mtimeMs) };
  }

  private readNote(rel: string, kind: 'candidate' | 'neighbor'): { text: string; sha256: string } | null {
    if (!plainRel(rel)) return null;
    const abs = join(this.root, ...rel.split('/'));
    let listed: ReturnType<typeof lstatSync>;
    try { listed = lstatSync(abs); } catch { return null; }
    if (listed.isSymbolicLink() || !listed.isFile() || listed.size > MAX_NOTE_BYTES) return null;
    if (!fileStaysInside(this.root, abs)) return null;
    this.deps.onNoteRead?.(kind);
    let text: string;
    try { text = readFileSync(abs, 'utf8'); } catch { return null; }
    return { text, sha256: createHash('sha256').update(text).digest('hex') };
  }

  private readCorpus(terms: Groups): Prepared[] {
    const walk = walkVaultNotes(this.root, {
      skipDirs: this.deps.skipDirs,
      maxNotes: VAULT_INDEX_NOTE_CAP,
      maxNoteBytes: MAX_NOTE_BYTES,
    });
    if (walk.rootMissing) return [];
    const notes: Prepared[] = [];
    for (const file of walk.files) {
      let text: string;
      try { text = readFileSync(file.abs, 'utf8'); } catch { continue; }
      const meta = parseNoteMeta(file.rel, text);
      const fields = foldedFieldsOf(file.rel, meta);
      notes.push({
        rel: file.rel,
        text,
        meta,
        fields,
        sha256: createHash('sha256').update(text).digest('hex'),
        lex: lexicalScore(fields, terms),
      });
    }
    return notes;
  }

  private finish(
    q: string,
    variant: VaultSearchVariant,
    degraded: boolean,
    stage: MatchStage | null,
    rows: readonly Prepared[],
    terms: Groups,
    limit: number,
    opts: VaultSearchOptions | undefined,
  ): VaultSearchResultV2 {
    const { trust, tier } = this.resolvers();
    const nowMs = this.deps.now?.() ?? Date.now();
    const weights = this.deps.folderWeights ?? [];
    const scopeProject = opts?.scope?.project?.trim() || undefined;
    const showHidden = opts?.includeSuperseded === true;
    let maxLex = 0;
    for (const row of rows) if (row.lex > maxLex) maxLex = row.lex;
    const ctx: RankContext = { maxLex, nowMs, scopeProject, folderWeights: weights };
    const ranked: RankedHit[] = [];
    let hidden = 0;
    for (const row of rows) {
      const ledgerTier = safeTier(tier, row.rel, row.sha256);
      const trustValue = safeTrust(trust, row.rel, row.sha256);
      const meta = {
        claimedTier: row.meta.claimedTier,
        superseded: row.meta.superseded,
        date: row.meta.date,
        appliesTo: row.meta.appliesTo,
      };
      const input: RankInput = { rel: row.rel, lex: row.lex, trust: trustValue, ledgerTier, meta };
      if (effectiveTier(input) === 'superseded' && !showHidden) {
        hidden += 1;
        continue;
      }
      const bodyReady = row.text !== null;
      ranked.push({
        date: row.meta.date,
        sha256: row.sha256,
        bodyReady,
        hit: {
          path: row.rel,
          snippet: bodyReady ? snippetOf(row.meta.body, terms) : '',
          score: rankScore(input, ctx),
          trust: trustValue,
          title: row.meta.title,
          tier: effectiveTier(input),
          superseded: row.meta.superseded,
          date: row.meta.date,
        },
      });
    }
    const byRank = (a: RankedHit, b: RankedHit): number => (
      b.hit.score - a.hit.score || newerFirst(a.date, b.date) || a.hit.path.localeCompare(b.hit.path)
    );
    // Seeds are the first five after the ordinary ranking, not the order the
    // index happened to return the rows.
    ranked.sort(byRank);
    if (variant === 'index') {
      // Open the seeds before following links, so a file the search must not
      // return cannot bring a neighbor in. The next ranked note takes its place.
      this.confirmRanked(ranked, terms, LINK_SEED_CAP);
      hidden += this.expandLinkHits(ranked, terms, showHidden);
      ranked.sort(byRank);
    }
    keepSeedsAhead(ranked);
    if (variant === 'index') {
      this.confirmRanked(ranked, terms, limit);
      keepSeedsAhead(ranked);
    }
    const hits = ranked.slice(0, limit).map((row) => row.hit);
    return {
      q,
      count: hits.length,
      truncated: ranked.length > limit,
      hits,
      variant,
      degraded,
      stage,
      hiddenSuperseded: hidden,
    };
  }

  /**
   * Index only. The first five hits are seeds. Their neighbors compete by
   * score, at most five notes that were not already hits, and never ahead of
   * the seed that brought them in. Scan and legacy do not call this.
   */
  private expandLinkHits(
    ranked: RankedHit[],
    terms: Groups,
    showHidden: boolean,
  ): number {
    const index = this.index;
    if (!index || ranked.length === 0) return 0;
    const seeds = ranked.slice(0, LINK_SEED_CAP);
    let edges: NoteNeighbor[] = [];
    try {
      edges = index.neighborsOf(seeds.map((row) => row.hit.path));
    } catch {
      return 0;
    }
    if (edges.length === 0) return 0;
    const seedScore = new Map<string, number>();
    const seedAt = new Map<string, number>();
    seeds.forEach((row, at) => {
      seedScore.set(row.hit.path, row.hit.score);
      seedAt.set(row.hit.path, at);
    });
    const best = new Map<string, { score: number; seed: string }>();
    for (const edge of edges) {
      if (edge.rel === edge.seed) continue;
      const base = seedScore.get(edge.seed);
      if (base === undefined) continue;
      const score = linkNeighborScore(base, edge.degree);
      const prev = best.get(edge.rel);
      if (!prev || score > prev.score) {
        best.set(edge.rel, { score, seed: edge.seed });
        continue;
      }
      if (score === prev.score && (seedAt.get(edge.seed) ?? 99) < (seedAt.get(prev.seed) ?? 99)) {
        best.set(edge.rel, { score, seed: edge.seed });
      }
    }
    const present = new Map(ranked.map((row) => [row.hit.path, row]));
    const fresh: Array<{ rel: string; score: number; seed: string }> = [];
    for (const [rel, proposal] of best) {
      const row = present.get(rel);
      if (row) {
        if (proposal.score > row.hit.score) row.hit = { ...row.hit, score: proposal.score };
        continue;
      }
      fresh.push({ rel, score: proposal.score, seed: proposal.seed });
    }
    fresh.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
    const { trust, tier } = this.resolvers();
    let hidden = 0;
    let added = 0;
    for (const proposal of fresh) {
      if (added >= LINK_NEIGHBOR_CAP) break;
      const read = this.readNote(proposal.rel, 'neighbor');
      if (!read) continue;
      const meta = parseNoteMeta(proposal.rel, read.text);
      const ledgerTier = safeTier(tier, proposal.rel, read.sha256);
      const trustValue = safeTrust(trust, proposal.rel, read.sha256);
      const picked = {
        claimedTier: meta.claimedTier,
        superseded: meta.superseded,
        date: meta.date,
        appliesTo: meta.appliesTo,
      };
      const rankInput: RankInput = {
        rel: proposal.rel,
        lex: 0,
        trust: trustValue,
        ledgerTier,
        meta: picked,
      };
      const tierValue = effectiveTier(rankInput);
      if (tierValue === 'superseded' && !showHidden) {
        hidden += 1;
        continue;
      }
      ranked.push({
        date: meta.date,
        sha256: read.sha256,
        bodyReady: true,
        hit: {
          path: proposal.rel,
          snippet: snippetOf(meta.body, terms),
          score: proposal.score,
          trust: trustValue,
          title: meta.title,
          tier: tierValue,
          superseded: meta.superseded,
          date: meta.date,
          via: 'link',
          viaFrom: proposal.seed,
        },
      });
      added += 1;
    }
    return hidden;
  }

  /**
   * Opens direct hits until `need` of them are safe to return. A symlink, a
   * path outside the vault, an oversized file or an unreadable file is dropped
   * and the next ranked note takes its place. Link hits were opened already.
   */
  private confirmRanked(ranked: RankedHit[], terms: Groups, need: number): void {
    let accepted = 0;
    let i = 0;
    while (i < ranked.length && accepted < need) {
      const row = ranked[i];
      if (!row) return;
      if (row.hit.via === 'link' || row.bodyReady) {
        accepted += 1;
        i += 1;
        continue;
      }
      if (this.hydrateRanked(row, terms)) {
        accepted += 1;
        i += 1;
        continue;
      }
      ranked.splice(i, 1);
    }
  }

  /**
   * The stamp said the index bytes were current. The hash of the opened file
   * has to agree, so the snippet and the trust describe the same text.
   * A mismatch refreshes the row and the note drops out of this result.
   */
  private hydrateRanked(row: RankedHit, terms: Groups): boolean {
    const read = this.readNote(row.hit.path, 'candidate');
    if (!read || read.sha256 !== row.sha256) {
      this.index?.refresh(row.hit.path);
      return false;
    }
    const meta = parseNoteMeta(row.hit.path, read.text);
    row.hit = {
      ...row.hit,
      snippet: snippetOf(meta.body, terms),
      title: meta.title,
    };
    row.bodyReady = true;
    return true;
  }

  private resolvers(): { trust: TrustResolver; tier: TierResolver } {
    // A ledger that cannot be read must not promote anyone.
    let trust: TrustResolver = () => 'agent';
    try {
      const loaded = this.deps.loadTrust();
      if (typeof loaded === 'function') trust = loaded;
    } catch { /* leave every note unpromoted */ }
    let tier: TierResolver = () => null;
    try {
      const loaded = this.deps.loadTier?.();
      if (typeof loaded === 'function') tier = loaded;
    } catch { /* no vouched tier */ }
    return { trust, tier };
  }

  private ensureIndex(): VaultIndex {
    if (this.index) return this.index;
    this.index = openVaultIndex({
      root: this.root,
      file: this.deps.indexFile,
      skipDirs: this.deps.skipDirs,
      now: this.deps.now,
      listDir: this.deps.listDir,
    });
    return this.index;
  }

  private dropIndex(): void {
    const file = this.deps.indexFile;
    try { this.index?.close(); } catch { /* already closed */ }
    this.index = null;
    this.vocabSource = null;
    this.prepared = null;
    // `force` only ignores a missing file. A path whose parent is not a folder
    // throws ENOTDIR on Linux, and this runs inside the fallback: a search must
    // never fail on cleaning up the index, the scan answers instead.
    for (const path of [file, `${file}-wal`, `${file}-shm`]) {
      try { rmSync(path, { force: true }); } catch { /* the next open reports it */ }
    }
  }

  private writeLog(result: VaultSearchResultV2, ms: number): void {
    const stage = result.stage ?? 'none';
    const flag = result.degraded ? 1 : 0;
    this.deps.log?.(
      `vault-search variant=${result.variant} degraded=${flag} stage=${stage} hits=${result.count} hidden=${result.hiddenSuperseded} ms=${ms}`,
    );
  }
}

function preparedFromIndex(candidate: IndexCandidate): Prepared {
  return {
    rel: candidate.rel,
    text: null,
    meta: {
      title: candidate.title,
      tags: [],
      headings: [],
      body: '',
      claimedTier: candidate.claimedTier,
      superseded: candidate.superseded,
      date: candidate.date,
      appliesTo: candidate.appliesTo,
      noteType: candidate.noteType,
      hasEvidence: candidate.hasEvidence,
    },
    fields: EMPTY_FIELDS,
    sha256: candidate.sha256,
    lex: candidate.lex,
  };
}

function knownVariant(value: string): VaultSearchVariant {
  if (value === 'scan' || value === 'index' || value === 'legacy') return value;
  return 'legacy';
}

function bareResult(q: string, variant: VaultSearchVariant, degraded: boolean): VaultSearchResultV2 {
  return {
    q, count: 0, truncated: false, hits: [], variant, degraded, stage: null, hiddenSuperseded: 0,
  };
}

function clampLimit(limit: number | undefined): number {
  return Math.min(50, Math.max(1, Math.floor(Number(limit) || 8)));
}

function titleFromRel(rel: string): string {
  const base = rel.split('/').pop() ?? rel;
  return base.replace(/\.md$/i, '');
}

/**
 * One group per query word: the folded word, then folded alternatives.
 * Alternatives do not add a new group, so they cannot raise the score by
 * themselves (`lexicalScore` keeps the best of the group).
 */
function termGroups(query: string, synonyms: ReadonlyMap<string, readonly string[]> | undefined): Groups {
  return queryTerms(query, synonyms, null).groups;
}

interface BuiltQuery {
  groups: Groups;
  corrections: VaultSearchCorrection[];
}

/**
 * Scan passes no vocabulary, so a typed word stays as it was.
 * The index may append vocabulary terms for a piece that is not itself a
 * term. The original stays in the group: a correction is an alternative,
 * never a replacement, and it does not become its own group.
 */
function queryTerms(
  query: string,
  synonyms: ReadonlyMap<string, readonly string[]> | undefined,
  vocab: SearchVocabulary | null,
): BuiltQuery {
  const words = query.split(/\s+/).filter((word) => word.length > 0);
  const corrections: VaultSearchCorrection[] = [];
  const groups = words.map((word) => {
    const folded = foldText(word);
    const extra = synonyms?.get(word) ?? synonyms?.get(word.toLowerCase()) ?? synonyms?.get(folded) ?? [];
    const group: string[] = [];
    for (const item of [folded, ...extra.map((alt) => foldText(alt))]) {
      if (!item || group.includes(item)) continue;
      group.push(item);
    }
    if (vocab && !isVersionWord(folded)) {
      // Same cut `ftsMatch` uses, so each alternative is quoted the same way.
      const pieces = folded.split(/[^a-z0-9]+/).filter((piece) => piece.length > 0);
      for (const piece of pieces) {
        const alts = vocab.candidates(piece);
        if (alts.length === 0) continue;
        corrections.push({ from: piece, to: alts });
        for (const alt of alts) {
          if (!group.includes(alt)) group.push(alt);
        }
      }
    }
    // A group that matches nothing keeps the query strict. Dropping the word
    // would let every note through.
    return group.length > 0 ? group : [''];
  });
  return { groups, corrections };
}

/** `1.2.3`, `v2` and `1.2.3-beta1`. The pieces of a version are not typos. */
function isVersionWord(word: string): boolean {
  return /^v?\d+(?:\.\d+)+(?:[-.][a-z0-9]+)*$/.test(word) || /^v\d+$/.test(word);
}

/** Lookup built once per vocabulary array. */
export interface SearchVocabulary {
  /** Up to two terms. Empty when the piece must be left as typed. */
  candidates(piece: string): readonly string[];
}

const TYPO_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
/** Reused edit table. A piece longer than this is not a typo. */
const EDIT_WIDTH = 96;
const EDIT = new Int32Array(EDIT_WIDTH * EDIT_WIDTH);
const FREQ = new Int16Array(128);
const TOUCHED: number[] = [];

interface RankedTerm {
  term: string;
  dist: number;
  doc: number;
}

interface StoredTerm {
  term: string;
  doc: number;
  /** Bits 0-25 are a-z, 26-31 are digits 0-5. Digits 6-9 sit in `hi`. */
  lo: number;
  hi: number;
  /** False when the term has a character outside a-z and 0-9. The mask does not apply. */
  plain: boolean;
}

/** Presence bits. JS bitwise ops are 32-bit, so the alphabet is split in two. */
function presence(text: string): { lo: number; hi: number } | null {
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    let bit = -1;
    if (code >= 97 && code <= 122) bit = code - 97;
    else if (code >= 48 && code <= 57) bit = 26 + (code - 48);
    if (bit < 0) return null;
    if (bit < 32) lo |= 1 << bit;
    else hi |= 1 << (bit - 32);
  }
  return { lo, hi };
}

function popcount(value: number): number {
  let n = value >>> 0;
  let count = 0;
  while (n) {
    n &= n - 1;
    count += 1;
  }
  return count;
}

/** Character types present on only one side. A lower bound, so a swap still passes. */
function typeBound(aLo: number, aHi: number, bLo: number, bHi: number): number {
  const missingA = popcount((aLo & ~bLo) >>> 0) + popcount((aHi & ~bHi) >>> 0);
  const missingB = popcount((bLo & ~aLo) >>> 0) + popcount((bHi & ~aHi) >>> 0);
  return missingA > missingB ? missingA : missingB;
}

/**
 * Restricted Damerau-Levenshtein (optimal string alignment): a swap of two
 * adjacent characters costs 1, and that pair is not edited again.
 * The table is module-local because a search runs to completion on one turn.
 */
function editDistance(a: string, b: string, max: number): number {
  const n = a.length;
  const m = b.length;
  if (n >= EDIT_WIDTH || m >= EDIT_WIDTH) return max + 1;
  const at = (i: number, j: number): number => i * EDIT_WIDTH + j;
  for (let i = 0; i <= n; i++) EDIT[at(i, 0)] = i;
  for (let j = 1; j <= m; j++) EDIT[at(0, j)] = j;
  for (let i = 1; i <= n; i++) {
    let rowMin = EDIT[at(i, 0)] ?? i;
    const prev = i - 1;
    const prev2 = i - 2;
    const aHere = a.charCodeAt(prev);
    const aPrev = prev2 >= 0 ? a.charCodeAt(prev2) : 0;
    for (let j = 1; j <= m; j++) {
      const cost = aHere === b.charCodeAt(j - 1) ? 0 : 1;
      let value = (EDIT[at(prev, j)] ?? 0) + 1;
      const deleted = (EDIT[at(i, j - 1)] ?? 0) + 1;
      if (deleted < value) value = deleted;
      const swapped = (EDIT[at(prev, j - 1)] ?? 0) + cost;
      if (swapped < value) value = swapped;
      if (
        prev2 >= 0 && j > 1
        && aHere === b.charCodeAt(j - 2)
        && aPrev === b.charCodeAt(j - 1)
      ) {
        const transposed = (EDIT[at(prev2, j - 2)] ?? 0) + 1;
        if (transposed < value) value = transposed;
      }
      EDIT[at(i, j)] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return max + 1;
  }
  const dist = EDIT[at(n, m)] ?? max + 1;
  return dist > max ? max + 1 : dist;
}

/**
 * How many edits the character counts already require.
 * A swap keeps the counts, so it does not raise this. A character outside
 * the piece's alphabet cannot match a piece and counts on its own.
 */
function countBound(a: string, b: string): number {
  TOUCHED.length = 0;
  let exotic = 0;
  for (let i = 0; i < a.length; i++) {
    const code = a.charCodeAt(i);
    if (code >= 128) { exotic += 1; continue; }
    if (FREQ[code] === 0) TOUCHED.push(code);
    FREQ[code] = (FREQ[code] ?? 0) + 1;
  }
  for (let i = 0; i < b.length; i++) {
    const code = b.charCodeAt(i);
    if (code >= 128) { exotic += 1; continue; }
    if (FREQ[code] === 0) TOUCHED.push(code);
    FREQ[code] = (FREQ[code] ?? 0) - 1;
  }
  let pos = 0;
  let neg = exotic;
  for (let i = 0; i < TOUCHED.length; i++) {
    const code = TOUCHED[i] ?? 0;
    const count = FREQ[code] ?? 0;
    if (count > 0) pos += count;
    else if (count < 0) neg -= count;
    FREQ[code] = 0;
  }
  TOUCHED.length = 0;
  return pos > neg ? pos : neg;
}

function rankTerms(a: RankedTerm, b: RankedTerm): number {
  return a.dist - b.dist || b.doc - a.doc || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0);
}

function keepTwo(best: RankedTerm[], hit: RankedTerm): void {
  if (best.length === 0) {
    best.push(hit);
    return;
  }
  if (best.length === 1) {
    if (rankTerms(hit, best[0]!) < 0) best.unshift(hit);
    else best.push(hit);
    return;
  }
  if (rankTerms(hit, best[1]!) >= 0) return;
  if (rankTerms(hit, best[0]!) < 0) {
    best[1] = best[0]!;
    best[0] = hit;
  } else {
    best[1] = hit;
  }
}

/**
 * Length under 4, a pure number, a `v` plus digits, or a hex string of 7
 * or more characters (a commit id) is never a typo. A piece that is already
 * a term is not one either.
 */
function leftAsTyped(piece: string, known: ReadonlySet<string>): boolean {
  if (piece.length < 4 || piece.length >= EDIT_WIDTH) return true;
  if (known.has(piece)) return true;
  if (/^\d+$/.test(piece) || /^v\d+$/.test(piece)) return true;
  if (piece.length >= 7 && /^[0-9a-f]+$/.test(piece)) return true;
  return false;
}

function withinOne(piece: string, docOf: ReadonlyMap<string, number>): string[] {
  const seen = new Set<string>();
  const best: RankedTerm[] = [];
  const offer = (term: string): void => {
    if (term === piece || seen.has(term)) return;
    const doc = docOf.get(term);
    if (doc === undefined) return;
    seen.add(term);
    keepTwo(best, { term, dist: 1, doc });
  };
  const n = piece.length;
  for (let i = 0; i < n; i++) offer(piece.slice(0, i) + piece.slice(i + 1));
  for (let i = 0; i < n - 1; i++) {
    if (piece[i] === piece[i + 1]) continue;
    offer(piece.slice(0, i) + piece[i + 1] + piece[i] + piece.slice(i + 2));
  }
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < TYPO_ALPHABET.length; c++) {
      const ch = TYPO_ALPHABET[c]!;
      if (ch === piece[i]) continue;
      offer(piece.slice(0, i) + ch + piece.slice(i + 1));
    }
  }
  for (let i = 0; i <= n; i++) {
    for (let c = 0; c < TYPO_ALPHABET.length; c++) {
      const ch = TYPO_ALPHABET[c];
      if (ch) offer(piece.slice(0, i) + ch + piece.slice(i));
    }
  }
  return best.map((hit) => hit.term);
}

/**
 * Buckets terms by length so a lookup compares only the lengths a distance
 * of 2 can reach. Distance 1 never scans: the alphabet around the piece is
 * small enough to look up.
 */
export function prepareSearchVocabulary(entries: readonly VocabTerm[]): SearchVocabulary {
  const docOf = new Map<string, number>();
  const buckets: StoredTerm[][] = [];
  for (const entry of entries) {
    if (typeof entry.term !== 'string' || entry.term.length === 0) continue;
    const term = entry.term.toLowerCase();
    const doc = typeof entry.doc === 'number' && entry.doc > 0 ? entry.doc : 0;
    const prev = docOf.get(term);
    if (prev !== undefined) {
      if (doc > prev) {
        docOf.set(term, doc);
        const list = buckets[term.length];
        if (list) {
          for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (item && item.term === term) item.doc = doc;
          }
        }
      }
      continue;
    }
    docOf.set(term, doc);
    const bits = presence(term);
    const item: StoredTerm = {
      term,
      doc,
      lo: bits?.lo ?? 0,
      hi: bits?.hi ?? 0,
      plain: bits !== null,
    };
    const list = buckets[term.length];
    if (list) list.push(item);
    else buckets[term.length] = [item];
  }
  const known = new Set(docOf.keys());
  return {
    candidates(piece: string): readonly string[] {
      if (leftAsTyped(piece, known)) return [];
      const max = piece.length <= 7 ? 1 : 2;
      if (max === 1) return withinOne(piece, docOf);
      const best: RankedTerm[] = [];
      const bits = presence(piece);
      const lo = piece.length - 2;
      const hi = piece.length + 2;
      for (let len = lo; len <= hi; len++) {
        const bucket = buckets[len];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i]!;
          if (entry.term === piece) continue;
          if (bits && entry.plain && typeBound(bits.lo, bits.hi, entry.lo, entry.hi) > max) continue;
          if (countBound(piece, entry.term) > max) continue;
          const dist = editDistance(piece, entry.term, max);
          if (dist > max) continue;
          keepTwo(best, { term: entry.term, dist, doc: entry.doc });
        }
      }
      return best.map((hit) => hit.term);
    },
  };
}

function contentGroups(terms: Groups): (readonly string[])[] {
  return terms.filter((group) => {
    const head = group[0];
    return !!head && !QUERY_STOPWORDS.has(head);
  });
}

/** Below three content words, a query is never relaxed. */
function mostTermsNeeded(contentCount: number): number | null {
  if (contentCount < 3) return null;
  const needed = Math.max(2, Math.ceil(contentCount * 0.6));
  return needed <= contentCount ? needed : null;
}

function stageMatches(fields: FoldedFields, terms: Groups, stage: MatchStage): boolean {
  if (stage === 'most-terms') {
    const content = contentGroups(terms);
    const needed = mostTermsNeeded(content.length);
    if (needed === null) return false;
    let matched = 0;
    for (const group of content) if (groupOccurs(fields, group, 'substr')) matched += 1;
    return matched >= needed;
  }
  const mode = stage === 'all-terms' ? 'phrase' : stage === 'prefix' ? 'prefix' : 'substr';
  return terms.every((group) => groupOccurs(fields, group, mode));
}

function pickStage(notes: readonly Prepared[], terms: Groups): { stage: MatchStage | null; rows: Prepared[] } {
  const stages: MatchStage[] = ['all-terms', 'prefix', 'substring', 'most-terms'];
  for (const stage of stages) {
    if (stage === 'most-terms' && mostTermsNeeded(contentGroups(terms).length) === null) continue;
    const rows = notes.filter((note) => stageMatches(note.fields, terms, stage));
    if (rows.length > 0) return { stage, rows: rows.slice() };
  }
  return { stage: null, rows: [] };
}

/**
 * The scan's counterpart of the index's relaxed search: a sentence-like query is
 * ranked by rarity over every note holding most of its informative words, the
 * way `VaultIndex.query` does. Null leaves the strict stages in charge.
 */
function relaxedPick(notes: readonly Prepared[], terms: Groups): { stage: MatchStage | null; rows: Prepared[] } | null {
  if (mostTermsNeeded(contentGroups(terms).length) === null || notes.length === 0) return null;
  let total = 0;
  for (const note of notes) total += note.text?.length ?? 0;
  const plan = planRelaxed(terms, notes.length, total / notes.length, (words) => {
    let df = 0;
    for (const note of notes) if (groupOccurs(note.fields, words, 'substr')) df += 1;
    return df;
  });
  if (!plan) return null;
  const rows: Prepared[] = [];
  for (const note of notes) {
    if (!relaxedCovers(note.fields, plan)) continue;
    rows.push({ ...note, lex: relaxedScore(note.fields, note.text?.length ?? 0, plan) });
  }
  return rows.length > 0 ? { stage: 'most-terms', rows } : null;
}

function capRows(rows: Prepared[]): Prepared[] {
  rows.sort((a, b) => b.lex - a.lex || a.rel.localeCompare(b.rel));
  return rows.slice(0, CANDIDATE_CAP);
}

function snippetOf(body: string, terms: Groups): string {
  const mapped = foldMapped(body);
  let at = -1;
  for (const group of terms) {
    for (const term of group) {
      if (!term) continue;
      const found = mapped.folded.indexOf(term);
      if (found < 0) continue;
      const raw = mapped.rawAt[found] ?? 0;
      if (at < 0 || raw < at) at = raw;
    }
  }
  const start = Math.max(0, at < 0 ? 0 : at - SNIPPET_BEFORE);
  return body.slice(start, start + SNIPPET_CHARS).replace(/\s+/g, ' ').trim();
}

/**
 * A tie can put a neighbor above the seed that introduced it. Scores already
 * keep a neighbor below that seed; this only repairs the tie.
 */
function keepSeedsAhead(ranked: RankedHit[]): void {
  for (let guard = 0; guard < ranked.length; guard++) {
    let moved = false;
    for (let i = 0; i < ranked.length; i++) {
      const via = ranked[i]?.hit.viaFrom;
      if (!via) continue;
      const seedAt = ranked.findIndex((row) => row.hit.path === via);
      if (seedAt < 0 || seedAt < i) continue;
      const [row] = ranked.splice(i, 1);
      if (!row) return;
      ranked.splice(seedAt, 0, row);
      moved = true;
      break;
    }
    if (!moved) return;
  }
}

function newerFirst(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  if (a < b) return 1;
  if (a > b) return -1;
  return 0;
}

function tierFactor(tier: VaultTier | null): number {
  if (tier === 'confirmed') return 1.3;
  if (tier === 'verified') return 1.2;
  if (tier === 'observed') return 0.85;
  if (tier === 'superseded') return 0.4;
  return 1;
}

function trustFactor(trust: VaultTrust): number {
  if (trust === 'agent-approved') return 1.1;
  if (trust === 'agent') return 0.85;
  return 1;
}

function folderWeight(rel: string, weights: readonly { prefix: string; weight: number }[]): number {
  const relNorm = rel.replace(/\\/g, '/');
  let bestLen = -1;
  let chosen = 1;
  for (const rule of weights) {
    const prefix = rule.prefix.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const weight = usableWeight(rule.weight);
    if (!prefix || weight === null) continue;
    const r = relNorm.toLowerCase();
    const p = prefix.toLowerCase();
    if (r !== p && !r.startsWith(`${p}/`)) continue; // portability: vault keys always use / as the separator
    if (p.length > bestLen) {
      bestLen = p.length;
      chosen = weight;
    }
  }
  if (bestLen >= 0) return chosen;
  const parts = relNorm.split('/');
  parts.pop();
  let depth = -1;
  let generic = 1;
  let walked = '';
  for (const part of parts) {
    walked = walked ? `${walked}/${part}` : part;
    const folded = foldText(part);
    for (const rule of GENERIC_PARTS) {
      if (rule.name !== folded || walked.length <= depth) continue;
      depth = walked.length;
      generic = rule.weight;
    }
  }
  return generic;
}

function usableWeight(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

function ageFactor(date: string | null, nowMs: number): number {
  if (!date) return 1;
  const then = Date.parse(`${date}T00:00:00.000Z`);
  if (Number.isNaN(then)) return 1;
  const days = Math.max(0, (nowMs - then) / 86_400_000);
  return 1 + 0.1 * Math.pow(0.5, days / 365);
}

/** Folded, so a differing capital letter or umlaut still counts as the same scope. */
function scopeFactor(appliesTo: readonly string[], project: string | undefined): number {
  if (!project || appliesTo.length === 0) return 1;
  const want = foldText(project);
  for (const item of appliesTo) {
    if (foldText(item) === want) return 1.15;
  }
  return 0.8;
}

function safeTrust(trust: TrustResolver, rel: string, hash: string): VaultTrust {
  try {
    const value = trust(rel, hash);
    if (value === 'person' || value === 'agent' || value === 'agent-approved') return value;
  } catch { /* unreadable ledger: do not promote */ }
  return 'agent';
}

function safeTier(tier: TierResolver, rel: string, hash: string): 'verified' | 'confirmed' | null {
  try {
    const value = tier(rel, hash);
    if (value === 'verified' || value === 'confirmed') return value;
  } catch { /* no vouched tier */ }
  return null;
}

function plainRel(rel: string): boolean {
  if (!rel || rel.includes('\0')) return false;
  const parts = rel.split('/');
  return parts.length > 0 && parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

function fileStaysInside(root: string, abs: string): boolean {
  let rootReal: string;
  let fileReal: string;
  try { rootReal = realpathSync(root); } catch { return false; }
  try { fileReal = realpathSync(abs); } catch { return false; }
  const rel = relative(rootReal, fileReal);
  if (rel === '' || isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).includes('..');
}
