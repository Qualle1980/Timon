/**
 * Search over a vault: the legacy walk, a ranked scan, or the full-text index.
 *
 * Trust comes from the caller, which reads the ledgers and the hash of the
 * file just read. Front matter can only lower or hide a note. The index is
 * disposable: if it cannot be opened or searched, it is rebuilt once, and
 * after that the scan answers with `degraded` set.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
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
} from './vault-note-meta.js';
import {
  type IndexCandidate,
  type MatchStage,
  VAULT_INDEX_NOTE_CAP,
  type VaultIndex,
  VaultIndexError,
  openVaultIndex,
  walkVaultNotes,
} from './vault-index.js';

export type VaultSearchVariant = 'legacy' | 'scan' | 'index';

export interface VaultSearchOptions {
  limit?: number;
  includeSuperseded?: boolean;
  scope?: { project?: string };
  /** Force a sync before this search. The 2 s gap is for the ordinary path. */
  fresh?: boolean;
}

/** Additive: the four old fields stay, so today's callers keep working unchanged. */
export interface VaultHitV2 extends VaultHit {
  title: string;
  tier: VaultTier | null;
  superseded: boolean;
  date: string | null;
}

export interface VaultSearchResultV2 extends VaultSearchResult {
  hits: VaultHitV2[];
  /** The variant that actually answered. Scan, when the index could not. */
  variant: VaultSearchVariant;
  degraded: boolean;
  stage: MatchStage | null;
  /** Matched but hidden. A count only: paths of hidden notes are not returned. */
  hiddenSuperseded: number;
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
}

export interface VaultRetriever {
  search(query: string, opts?: VaultSearchOptions): VaultSearchResultV2;
  warm(): Promise<void>;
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

interface Prepared {
  rel: string;
  text: string;
  meta: NoteMeta;
  fields: FoldedFields;
  sha256: string;
  lex: number;
}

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
      await index.warm();
      this.degraded = false;
    } catch (err) {
      this.dropIndex();
      if (!(err instanceof VaultIndexError && err.code === 'root_missing')) this.degraded = true;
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
    const won = pickStage(notes, terms);
    return this.finish(q, 'scan', degraded, won.stage, capRows(won.rows), terms, limit, opts);
  }

  private indexResult(q: string, limit: number, opts: VaultSearchOptions | undefined): VaultSearchResultV2 {
    const index = this.ensureIndex();
    if (opts?.fresh) index.sync({ force: true });
    else index.sync();
    const terms = termGroups(q, this.deps.synonyms);
    const collected = this.collect(index, terms);
    this.degraded = false;
    return this.finish(q, 'index', false, collected.stage, collected.rows, terms, limit, opts);
  }

  private collect(index: VaultIndex, terms: Groups): { stage: MatchStage | null; rows: Prepared[] } {
    let candidates = index.query({ terms, limit: CANDIDATE_CAP });
    let pass = this.materialize(index, candidates, terms, false);
    if (pass.changed) {
      candidates = index.query({ terms, limit: CANDIDATE_CAP });
      pass = this.materialize(index, candidates, terms, true);
    }
    return { stage: candidates[0]?.stage ?? null, rows: pass.rows };
  }

  /**
   * Re-read each candidate. A missing file drops out and its row is removed,
   * so a later candidate can take the place. A changed file is refreshed and
   * the query runs once more, so the new bytes decide.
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
      const read = this.readNote(candidate.rel);
      if (!read) {
        if (!finalPass) {
          index.refresh(candidate.rel);
          changed = true;
        }
        continue;
      }
      if (read.sha256 !== candidate.sha256 && !finalPass) {
        index.refresh(candidate.rel);
        changed = true;
        continue;
      }
      const meta = parseNoteMeta(candidate.rel, read.text);
      const fields = foldedFieldsOf(candidate.rel, meta);
      const same = read.sha256 === candidate.sha256;
      if (!same && !stageMatches(fields, terms, candidate.stage)) continue;
      rows.push({
        rel: candidate.rel,
        text: read.text,
        meta,
        fields,
        sha256: read.sha256,
        lex: same ? candidate.lex : lexicalScore(fields, terms),
      });
    }
    return { rows, changed };
  }

  private readNote(rel: string): { text: string; sha256: string } | null {
    if (!plainRel(rel)) return null;
    const abs = join(this.root, ...rel.split('/'));
    let listed: ReturnType<typeof lstatSync>;
    try { listed = lstatSync(abs); } catch { return null; }
    if (listed.isSymbolicLink() || !listed.isFile() || listed.size > MAX_NOTE_BYTES) return null;
    if (!fileStaysInside(this.root, abs)) return null;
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
    const ranked: Array<{ hit: VaultHitV2; date: string | null }> = [];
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
      ranked.push({
        date: row.meta.date,
        hit: {
          path: row.rel,
          snippet: snippetOf(row.meta.body, terms),
          score: rankScore(input, ctx),
          trust: trustValue,
          title: row.meta.title,
          tier: effectiveTier(input),
          superseded: row.meta.superseded,
          date: row.meta.date,
        },
      });
    }
    ranked.sort((a, b) => b.hit.score - a.hit.score || newerFirst(a.date, b.date) || a.hit.path.localeCompare(b.hit.path));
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
    });
    return this.index;
  }

  private dropIndex(): void {
    const file = this.deps.indexFile;
    try { this.index?.close(); } catch { /* already closed */ }
    this.index = null;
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
  const words = query.split(/\s+/).filter((word) => word.length > 0);
  return words.map((word) => {
    const folded = foldText(word);
    const extra = synonyms?.get(word) ?? synonyms?.get(word.toLowerCase()) ?? synonyms?.get(folded) ?? [];
    const group: string[] = [];
    for (const item of [folded, ...extra.map((alt) => foldText(alt))]) {
      if (!item || group.includes(item)) continue;
      group.push(item);
    }
    // A group that matches nothing keeps the query strict. Dropping the word
    // would let every note through.
    return group.length > 0 ? group : [''];
  });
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
