/**
 * Read-only duplicate candidates in one vault.
 *
 * Exact bytes, then a normalized body, then word shingles inside blocks
 * (same title, tag, wikilink or folder). A pair is never expanded into a
 * group: A matching B and B matching C does not add A matching C.
 *
 * Nothing here writes a note, an index, a ledger or a database, and nothing
 * calls a model. The weekly proposal pass is a later slice.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { VAULT_INDEX_NOTE_CAP, walkVaultNotes } from './vault-index.js';
import { extractNoteLinks, parseNoteMeta, resolveVaultLinks } from './vault-note-meta.js';
import { VAULT_SKIP_DIRS } from './vault-root.js';

/**
 * Same ceilings the index-backed search walks with: 20_000 notes and
 * 1_000_000 bytes. The older full scan stops at 5_000 notes and the same
 * byte size (`VAULT_NOTE_MAX_BYTES` times five).
 */
export const VAULT_DUPES_NOTE_CAP = VAULT_INDEX_NOTE_CAP;
export const VAULT_DUPES_MAX_NOTE_BYTES = 1_000_000;

/** Jaccard at or above this is a near pair inside a block, or under {@link VAULT_DUPES_ALL_PAIRS_MAX}. */
export const VAULT_DUPES_NEAR_JACCARD = 0.8;
/**
 * Jaccard from this value up to {@link VAULT_DUPES_NEAR_JACCARD} counts only
 * when the notes share a folder, a title, or a link from one to the other.
 */
export const VAULT_DUPES_WEAK_JACCARD = 0.55;
/** |intersection| / |smaller set|. The smaller note is the one with fewer shingles. */
export const VAULT_DUPES_CONTAINMENT = 0.9;
/** Below this many word-3-shingles a note is only an exact or normalized candidate. */
export const VAULT_DUPES_MIN_SHINGLES = 12;
/** `allPairs` is ignored above this, so a large vault cannot compare every pair. */
export const VAULT_DUPES_ALL_PAIRS_MAX = 2_000;

const MIN_WORDS = VAULT_DUPES_MIN_SHINGLES + 2;

const NEGATIONS: ReadonlySet<string> = new Set([
  'not', 'never', 'nor', 'neither',
  'nicht', 'kein', 'keine', 'keiner', 'keinem', 'keines', 'keinen', 'keins',
  'niemals', 'nie', 'nichts',
]);

export type VaultDupeKind = 'exact' | 'normalized' | 'near' | 'contained';

export interface DuplicateCandidate {
  /** Vault-relative path. `a` is sorted before `b`. */
  a: string;
  b: string;
  kind: VaultDupeKind;
  /** Set for `near` and `contained`. Null when the pair was decided by a hash. */
  jaccard: number | null;
  /** |intersection| / |smaller shingle set|, for `near` and `contained`. */
  containment: number | null;
  /** Path of the smaller note when `kind` is `contained`. Null otherwise. */
  contained: string | null;
  reasons: string[];
  /** SHA-256 of the original bytes of `a`. */
  hashA: string;
  /** SHA-256 of the original bytes of `b`. */
  hashB: string;
}

export interface VaultDupeScan {
  candidates: DuplicateCandidate[];
  notes: number;
  capped: boolean;
  skippedLarge: number;
  complete: boolean;
  rootMissing: boolean;
}

export interface VaultDupeOptions {
  /**
   * Compare every shingle-bearing pair, not only blocks.
   * Ignored when the vault holds more than {@link VAULT_DUPES_ALL_PAIRS_MAX} notes.
   */
  allPairs?: boolean;
  skipDirs?: ReadonlySet<string>;
  /**
   * Vault-relative folders left out of the comparison, on top of `skipDirs`: `a/b` skips
   * `a/b/...` but not `a/bc/...` or `x/a/b/...`. A backslash counts as `/`; letter case is
   * compared as written, like the folder names of `skipDirs`.
   */
  skipPrefixes?: readonly string[];
  maxNotes?: number;
  maxNoteBytes?: number;
}

interface NoteRec {
  rel: string;
  hash: string;
  normalizedHash: string;
  titleKey: string;
  tags: string[];
  folder: string;
  /** Resolved note paths this note links to. Filled after every note is known. */
  links: string[];
  /** Wikilink and markdown targets as written, before resolution. */
  targets: string[];
  shingles: Uint32Array | null;
  negation: string;
  numbers: string;
}

/**
 * Unicode NFC, one space for each whitespace run, outer whitespace removed.
 * Negations, numbers, code, links and the front matter are not rewritten:
 * the front matter is not part of the body, and the bytes on disk stay as they are.
 */
export function normalizeVaultBody(body: string): string {
  return body.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Candidates for notes that probably say the same thing. The vault is not modified. */
export function findVaultDuplicates(root: string, opts: VaultDupeOptions = {}): VaultDupeScan {
  const maxNotes = positiveInt(opts.maxNotes, VAULT_DUPES_NOTE_CAP);
  const maxNoteBytes = positiveInt(opts.maxNoteBytes, VAULT_DUPES_MAX_NOTE_BYTES);
  const walked = walkVaultNotes(root, {
    skipDirs: opts.skipDirs ?? VAULT_SKIP_DIRS,
    maxNotes,
    maxNoteBytes,
  });
  if (walked.rootMissing) {
    return { candidates: [], notes: 0, capped: false, skippedLarge: 0, complete: false, rootMissing: true };
  }

  const loaded: NoteRec[] = [];
  let readFailures = 0;
  const dict = new Map<string, number>();
  const prefixes = normalizeSkipPrefixes(opts.skipPrefixes ?? []);
  for (const file of walked.files) {
    if (prefixes.some((prefix) => file.rel.startsWith(prefix))) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(file.abs);
    } catch {
      readFailures += 1;
      continue;
    }
    const note = loadNote(file.rel, bytes, dict);
    if (note) loaded.push(note);
  }

  const rels = loaded.map((note) => note.rel);
  const linked = resolveVaultLinks(
    loaded.map((note) => ({ rel: note.rel, targets: note.targets })),
    rels,
  );
  // `loadNote` already parsed links from the bytes. Resolve once for the whole vault.
  const linksByRel = new Map<string, string[]>();
  for (const edge of linked.edges) {
    const list = linksByRel.get(edge.from);
    if (list) list.push(edge.to);
    else linksByRel.set(edge.from, [edge.to]);
  }
  for (const note of loaded) {
    const targets = linksByRel.get(note.rel) ?? [];
    targets.sort();
    note.links = targets;
  }

  const candidates: DuplicateCandidate[] = [];
  const decided = new Set<string>();
  emitHashPairs(loaded, (note) => note.hash, 'exact', decided, candidates);
  emitHashPairs(loaded, (note) => note.normalizedHash, 'normalized', decided, candidates);

  const useAllPairs = opts.allPairs === true && loaded.length <= VAULT_DUPES_ALL_PAIRS_MAX;
  if (useAllPairs) {
    for (let i = 0; i < loaded.length; i += 1) {
      if (!loaded[i]!.shingles) continue;
      for (let j = i + 1; j < loaded.length; j += 1) {
        if (!loaded[j]!.shingles) continue;
        considerShingles(loaded[i]!, loaded[j]!, decided, candidates);
      }
    }
  } else {
    compareBlocks(loaded, decided, candidates);
  }

  candidates.sort(compareCandidates);
  return {
    candidates,
    notes: loaded.length,
    capped: walked.capped,
    skippedLarge: walked.skippedLarge,
    complete: walked.complete && readFailures === 0,
    rootMissing: false,
  };
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

/**
 * Each folder as `a/b/`, so a match ends at a folder boundary. Empty entries and entries that
 * would name the whole vault are dropped.
 */
export function normalizeSkipPrefixes(raw: readonly string[]): string[] {
  const out = new Set<string>();
  for (const entry of raw) {
    const parts = entry.trim().replace(/\\/g, '/').split('/') // portability: vault keys always use / as the separator
      .filter((part) => part !== '' && part !== '.');
    if (parts.length === 0 || parts.includes('..')) continue;
    out.add(`${parts.join('/')}/`);
  }
  return [...out];
}

/**
 * Null for a checkpoint: a snapshot of work in progress repeats the one before it by design, so
 * comparing snapshots only fills the week's proposals with pairs nobody needs to merge.
 */
function loadNote(rel: string, bytes: Buffer, dict: Map<string, number>): NoteRec | null {
  const text = bytes.toString('utf8');
  const meta = parseNoteMeta(rel, text);
  if (meta.checkpoint) return null;
  const normalized = normalizeVaultBody(meta.body);
  const words = normalized ? normalized.split(' ') : [];
  const profile = wordProfile(words);
  return {
    rel,
    hash: createHash('sha256').update(bytes).digest('hex'),
    normalizedHash: normalized ? createHash('sha256').update(normalized, 'utf8').digest('hex') : '',
    titleKey: titleKey(meta.title),
    tags: [...new Set(meta.tags.map(tagKey).filter((tag) => tag.length > 0))].sort(),
    folder: folderOf(rel),
    links: [],
    targets: extractNoteLinks(text),
    shingles: words.length >= MIN_WORDS ? shingleSet(words, dict) : null,
    negation: profile.negation,
    numbers: profile.numbers,
  };
}

function emitHashPairs(
  notes: readonly NoteRec[],
  keyOf: (note: NoteRec) => string,
  kind: 'exact' | 'normalized',
  decided: Set<string>,
  out: DuplicateCandidate[],
): void {
  const groups = new Map<string, NoteRec[]>();
  for (const note of notes) {
    const key = keyOf(note);
    if (!key) continue;
    const list = groups.get(key);
    if (list) list.push(note);
    else groups.set(key, [note]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ordered = group.slice().sort((p, q) => cmp(p.rel, q.rel));
    for (let i = 0; i < ordered.length; i += 1) {
      for (let j = i + 1; j < ordered.length; j += 1) {
        const a = ordered[i]!;
        const b = ordered[j]!;
        if (kind === 'normalized' && a.hash === b.hash) continue;
        const id = pairId(a.rel, b.rel);
        if (decided.has(id)) continue;
        decided.add(id);
        out.push({
          a: a.rel,
          b: b.rel,
          kind,
          jaccard: null,
          containment: null,
          contained: null,
          reasons: structuralReasons(a, b),
          hashA: a.hash,
          hashB: b.hash,
        });
      }
    }
  }
}

function compareBlocks(notes: readonly NoteRec[], decided: Set<string>, out: DuplicateCandidate[]): void {
  const buckets = new Map<string, number[]>();
  const add = (key: string, index: number): void => {
    const list = buckets.get(key);
    if (list) list.push(index);
    else buckets.set(key, [index]);
  };
  const byRel = new Map<string, number>();
  for (let i = 0; i < notes.length; i += 1) {
    const note = notes[i]!;
    byRel.set(note.rel, i);
    if (note.titleKey) add(`title:${note.titleKey}`, i);
    add(`dir:${note.folder}`, i);
    for (const tag of note.tags) add(`tag:${tag}`, i);
    for (const link of note.links) add(`link:${link}`, i);
  }

  const seen = new Set<number>();
  const width = notes.length;
  const take = (left: number, right: number): void => {
    if (left === right) return;
    const lo = left < right ? left : right;
    const hi = left < right ? right : left;
    const key = lo * width + hi;
    if (seen.has(key)) return;
    seen.add(key);
    const a = notes[lo]!;
    const b = notes[hi]!;
    if (!a.shingles || !b.shingles) return;
    considerShingles(a, b, decided, out);
  };

  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) take(list[i]!, list[j]!);
    }
  }
  for (let i = 0; i < notes.length; i += 1) {
    for (const target of notes[i]!.links) {
      const other = byRel.get(target);
      if (other !== undefined) take(i, other);
    }
  }
}

function considerShingles(
  left: NoteRec,
  right: NoteRec,
  decided: Set<string>,
  out: DuplicateCandidate[],
): void {
  const a = left.rel < right.rel ? left : right;
  const b = a === left ? right : left;
  const id = pairId(a.rel, b.rel);
  if (decided.has(id)) return;
  const as = a.shingles;
  const bs = b.shingles;
  if (!as || !bs) return;
  const inter = intersectCount(as, bs);
  const union = as.length + bs.length - inter;
  if (union <= 0) return;

  const smallerLen = as.length <= bs.length ? as.length : bs.length;
  const smallerNote = as.length < bs.length ? a : bs.length < as.length ? b : null;
  const strong = inter * 5 >= union * 4;
  const moderate = inter * 20 >= union * 11;
  const subset = smallerNote !== null && smallerLen > 0 && inter * 10 >= smallerLen * 9;
  const linked = linksTo(a, b.rel) || linksTo(b, a.rel);
  const weakScope = a.folder === b.folder || (a.titleKey !== '' && a.titleKey === b.titleKey) || linked;

  let kind: 'near' | 'contained' | null = null;
  if (strong || (moderate && weakScope)) kind = 'near';
  else if (subset && smallerNote) kind = 'contained';
  if (!kind) return;

  decided.add(id);
  const reasons = structuralReasons(a, b);
  if (kind === 'near') {
    if (a.negation !== b.negation) reasons.push('differs-negation');
    if (a.numbers !== b.numbers) reasons.push('differs-number');
    reasons.sort(cmp);
  }
  out.push({
    a: a.rel,
    b: b.rel,
    kind,
    jaccard: roundRatio(inter, union),
    containment: roundRatio(inter, smallerLen),
    contained: kind === 'contained' && smallerNote ? smallerNote.rel : null,
    reasons,
    hashA: a.hash,
    hashB: b.hash,
  });
}

function structuralReasons(a: NoteRec, b: NoteRec): string[] {
  const reasons: string[] = [];
  if (a.folder === b.folder) reasons.push('same-folder');
  if (a.titleKey && a.titleKey === b.titleKey) reasons.push('same-title');
  const tags = new Set(a.tags);
  for (const tag of b.tags) {
    if (tags.has(tag)) reasons.push(`shared-tag:${tag}`);
  }
  const links = new Set(a.links);
  for (const link of b.links) {
    if (links.has(link)) reasons.push(`shared-link:${link}`);
  }
  if (links.has(b.rel) || linksTo(b, a.rel)) reasons.push('linked');
  reasons.sort(cmp);
  return reasons;
}

function linksTo(note: NoteRec, rel: string): boolean {
  return note.links.includes(rel);
}

function wordProfile(words: readonly string[]): { negation: string; numbers: string } {
  const negation = new Map<string, number>();
  const numbers = new Map<string, number>();
  for (const word of words) {
    const key = word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (!key) continue;
    if (NEGATIONS.has(key)) negation.set(key, (negation.get(key) ?? 0) + 1);
    if (/\d/.test(key)) numbers.set(key, (numbers.get(key) ?? 0) + 1);
  }
  return { negation: signature(negation), numbers: signature(numbers) };
}

function signature(counts: Map<string, number>): string {
  return [...counts.keys()].sort(cmp).map((key) => `${key}=${counts.get(key)}`).join(',');
}

function shingleSet(words: readonly string[], dict: Map<string, number>): Uint32Array {
  const ids = new Set<number>();
  for (let i = 0; i + 2 < words.length; i += 1) {
    const key = `${words[i]!} ${words[i + 1]!} ${words[i + 2]!}`;
    let id = dict.get(key);
    if (id === undefined) {
      id = dict.size;
      dict.set(key, id);
    }
    ids.add(id);
  }
  const sorted = new Uint32Array(ids.size);
  let at = 0;
  for (const id of ids) sorted[at++] = id;
  sorted.sort();
  return sorted;
}

function intersectCount(a: Uint32Array, b: Uint32Array): number {
  let i = 0;
  let j = 0;
  let count = 0;
  while (i < a.length && j < b.length) {
    const av = a[i]!;
    const bv = b[j]!;
    if (av === bv) {
      count += 1;
      i += 1;
      j += 1;
    } else if (av < bv) i += 1;
    else j += 1;
  }
  return count;
}

function roundRatio(num: number, den: number): number {
  if (den <= 0) return 0;
  return Math.round((num / den) * 1e6) / 1e6;
}

function titleKey(title: string): string {
  return title.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function tagKey(tag: string): string {
  return tag.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function folderOf(rel: string): string {
  const slash = rel.lastIndexOf('/'); // portability: vault keys always use / as the separator
  return slash < 0 ? '' : rel.slice(0, slash);
}

function pairId(a: string, b: string): string {
  return `${a}\n${b}`;
}

const KIND_RANK: Readonly<Record<VaultDupeKind, number>> = {
  exact: 0,
  normalized: 1,
  near: 2,
  contained: 3,
};

function compareCandidates(p: DuplicateCandidate, q: DuplicateCandidate): number {
  const byKind = KIND_RANK[p.kind] - KIND_RANK[q.kind];
  if (byKind !== 0) return byKind;
  const byValue = candidateValue(q) - candidateValue(p);
  if (byValue !== 0) return byValue;
  const byA = cmp(p.a, q.a);
  if (byA !== 0) return byA;
  return cmp(p.b, q.b);
}

function candidateValue(candidate: DuplicateCandidate): number {
  if (candidate.kind === 'contained') return candidate.containment ?? 0;
  if (candidate.kind === 'near') return candidate.jaccard ?? 0;
  return 1;
}

function cmp(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}
