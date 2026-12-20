/**
 * Pure reading of a vault note: folded text, front matter and the tier the
 * note claims for itself.
 *
 * Front matter is allowed to lower or hide a note. It is never a reason to
 * raise trust or tier; those come from the ledgers at search time. Nothing
 * here reads the disk or a database, so the index and the scan path share
 * one interpretation.
 */
import { load } from 'js-yaml';

/** Bump when {@link foldText} changes. The index rebuilds on a mismatch. */
export const FOLD_VERSION = 1;

/**
 * How well a note is backed. Front matter is German or English; the code uses
 * these names only.
 */
export type VaultTier = 'observed' | 'verified' | 'confirmed' | 'superseded';

export interface NoteMeta {
  /** Front matter `title`, else the first heading, else the file name. */
  title: string;
  /** `tags`, `aliases` and `search_aliases` together. */
  tags: string[];
  headings: string[];
  /** Note text with the front matter removed. */
  body: string;
  /** What the note says about itself. Never treated as a promotion. */
  claimedTier: VaultTier | null;
  superseded: boolean;
  /** ISO day from front matter only. File time is not a date. */
  date: string | null;
  /** `gilt_fuer`, plus `projekt` and `project`. */
  appliesTo: string[];
  /** `typ`, `type`, `memory_type` or `kind`. */
  noteType: string | null;
  /** `beleg` is present. Shown later; it never changes the score. */
  hasEvidence: boolean;
  /**
   * Front matter `status: checkpoint`: a snapshot a tool wrote of work in progress, not a
   * statement. Set by {@link parseNoteMeta} only; a note rebuilt from the index leaves it out.
   */
  checkpoint?: boolean;
}

export interface FoldedFields {
  title: string;
  tags: string;
  path: string;
  headings: string;
  body: string;
}

/**
 * Field weights shared by the scan count and by index stages that FTS5 cannot
 * score (a match inside a token has no BM25 value). Title, tags, path,
 * headings, body \u2014 the same order as the FTS5 column weights.
 */
export const FIELD_WEIGHTS = { title: 8, tags: 5, path: 4, headings: 3, body: 1 } as const;

const UMLAUT: Readonly<Record<string, string>> = {
  '\u00e4': 'ae',
  '\u00f6': 'oe',
  '\u00fc': 'ue',
  '\u00df': 'ss',
};

/**
 * Lower case, German umlauts to their transcription, then remaining diacritics
 * removed. `oe` is then collapsed to `o`.
 *
 * The umlaut spelling of `groesse`, `groesse` itself and `GROSSE` are one
 * word in the vaults this search reads, so the transcription and the plain
 * letter have to land on the same key. `ae` and `ue` stay digraphs: collapsing
 * those would rewrite ordinary English words (`true`, `guest`) as well as the umlaut.
 */
export function foldText(text: string): string {
  return foldMapped(text).folded;
}

/** Folded text plus the UTF-16 index in `text` of each folded character. */
export function foldMapped(text: string): { folded: string; rawAt: number[] } {
  const lower = text.toLowerCase();
  let chars: string[] = [];
  let raws: number[] = [];
  let i = 0;
  while (i < lower.length) {
    const cp = lower.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const replaced = (UMLAUT[ch] ?? ch).normalize('NFD').replace(/\p{M}+/gu, '');
    for (const out of replaced) {
      chars.push(out);
      raws.push(i);
    }
    i += ch.length;
  }
  // The umlaut o expands to `oe`, and that pair then collapses to `o`. A second
  // pass folds a pair the first collapse created (`oee` to `oe` to `o`).
  for (let guard = 0; guard < 4; guard++) {
    const nextChars: string[] = [];
    const nextRaws: number[] = [];
    let collapsed = false;
    let p = 0;
    while (p < chars.length) {
      if (chars[p] === 'o' && chars[p + 1] === 'e') {
        nextChars.push('o');
        nextRaws.push(raws[p] ?? 0);
        p += 2;
        collapsed = true;
        continue;
      }
      nextChars.push(chars[p] ?? '');
      nextRaws.push(raws[p] ?? 0);
      p += 1;
    }
    chars = nextChars;
    raws = nextRaws;
    if (!collapsed) break;
  }
  return { folded: chars.join(''), rawAt: raws };
}

const STOPWORD_SOURCE = [
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were',
  'be', 'by', 'at', 'from', 'as', 'that', 'this', 'it', 'not',
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einer', 'einem', 'eines',
  'und', 'oder', 'ist', 'im', 'zu', 'zum', 'zur', 'von', 'mit', 'auf', 'f\u00fcr', 'nicht', 'auch',
  'als', 'an', 'am', 'aus', 'bei', 'nach', 'vor', '\u00fcber', 'um', 'wie', 'was', 'wer', 'wo',
  'kein', 'keine',
];

/**
 * Function words ignored only when deciding whether a query may drop to the
 * most-terms stage. One- and two-word queries never use that stage, and a
 * query that is three words only because of these does not either.
 */
export const QUERY_STOPWORDS: ReadonlySet<string> = new Set(STOPWORD_SOURCE.map((word) => foldText(word)));

const TIER_WORDS: Readonly<Record<string, VaultTier>> = {
  beobachtet: 'observed',
  proposed: 'observed',
  draft: 'observed',
  candidate: 'observed',
  geprueft: 'verified',
  verified: 'verified',
  reviewed: 'verified',
  bestaetigt: 'confirmed',
  confirmed: 'confirmed',
  approved: 'confirmed',
  ueberholt: 'superseded',
  superseded: 'superseded',
  deprecated: 'superseded',
  obsolete: 'superseded',
  archived: 'superseded',
};

/** A front matter block larger than this is treated as absent. Parsing it would stall a search. */
const MATTER_LIMIT = 65_536;

const HEADING_LINE = /^(#{1,6})[ \t]+(.+?)[ \t]*$/gm;

/**
 * Reads one note. A BOM and HTML comments before the opening fence are
 * ignored. Broken YAML, a missing fence or a huge fence means there is no
 * front matter. Never throws.
 */
export function parseNoteMeta(rel: string, raw: string): NoteMeta {
  try {
    return parseNoteMetaUnsafe(rel, raw);
  } catch {
    return bare(rel, stripBom(raw));
  }
}

function parseNoteMetaUnsafe(rel: string, raw: string): NoteMeta {
  const text = stripBom(raw);
  const split = splitMatter(text);
  if (!split) return bare(rel, text);
  let data: unknown;
  try {
    data = split.yaml.trim() === '' ? {} : load(split.yaml);
  } catch {
    return bare(rel, text);
  }
  if (data === null || data === undefined) data = {};
  if (typeof data !== 'object' || Array.isArray(data)) return bare(rel, text);
  const fm = data as Record<string, unknown>;
  const body = split.body;
  const headings = headingsIn(body);
  const claimedTier = tierOf(firstValue(fm, ['stufe', 'status']));
  const superseded = claimedTier === 'superseded'
    || isNein(fm.gilt)
    || isTrue(fm.archived)
    || isSet(fm.ersetzt_durch)
    || isSet(fm.superseded_by);
  return {
    title: titleOf(fm.title, headings, rel),
    tags: uniqueStrings([
      ...stringList(fm.tags),
      ...stringList(fm.aliases),
      ...stringList(fm.search_aliases),
    ]),
    headings,
    body,
    claimedTier,
    superseded,
    date: dateOf(fm),
    appliesTo: uniqueStrings([
      ...stringList(fm.gilt_fuer),
      ...stringList(fm.projekt),
      ...stringList(fm.project),
    ]),
    noteType: scalarText(firstValue(fm, ['typ', 'type', 'memory_type', 'kind'])),
    hasEvidence: isSet(fm.beleg),
    checkpoint: isCheckpoint(fm.status),
  };
}

function isCheckpoint(raw: unknown): boolean {
  return scalarText(raw)?.toLowerCase() === 'checkpoint';
}

function bare(rel: string, text: string): NoteMeta {
  const headings = headingsIn(text);
  return {
    title: titleOf(undefined, headings, rel),
    tags: [],
    headings,
    body: text,
    claimedTier: null,
    superseded: false,
    date: null,
    appliesTo: [],
    noteType: null,
    hasEvidence: false,
    checkpoint: false,
  };
}

function stripBom(raw: string): string {
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

function splitMatter(text: string): { yaml: string; body: string } | null {
  let rest = text;
  for (;;) {
    rest = rest.replace(/^(?:[ \t]*\r?\n)+/, '');
    if (!rest.startsWith('<!--')) break;
    const end = rest.indexOf('-->');
    if (end < 0) return null;
    rest = rest.slice(end + 3);
  }
  rest = rest.replace(/^(?:[ \t]*\r?\n)+/, '');
  if (!rest.startsWith('---')) return null;
  const openerBreak = rest.indexOf('\n');
  const opener = (openerBreak < 0 ? rest : rest.slice(0, openerBreak)).replace(/\r$/, '');
  if (!/^---[ \t]*$/.test(opener)) return null;
  const after = openerBreak < 0 ? '' : rest.slice(openerBreak + 1);
  const scanned = after.slice(0, MATTER_LIMIT + 1);
  let pos = 0;
  while (pos <= scanned.length) {
    const nl = scanned.indexOf('\n', pos);
    const lineEnd = nl < 0 ? scanned.length : nl;
    if (lineEnd > MATTER_LIMIT) return null;
    const line = scanned.slice(pos, lineEnd).replace(/\r$/, '');
    if (/^---[ \t]*$/.test(line)) {
      const yaml = scanned.slice(0, pos).replace(/\r?\n$/, '');
      const body = after.slice(lineEnd + (nl < 0 ? 0 : 1));
      return { yaml, body };
    }
    if (nl < 0 || nl >= MATTER_LIMIT) return null;
    pos = nl + 1;
  }
  return null;
}

function headingsIn(body: string): string[] {
  const found: string[] = [];
  for (const match of body.matchAll(HEADING_LINE)) {
    const text = match[2]?.trim();
    if (text) found.push(text);
  }
  return found;
}

function titleOf(raw: unknown, headings: string[], rel: string): string {
  const fromMatter = scalarText(raw);
  if (fromMatter) return fromMatter;
  if (headings.length > 0 && headings[0]) return headings[0];
  const base = rel.split('/').pop() ?? rel;
  return base.replace(/\.md$/i, '');
}

function tierOf(raw: unknown): VaultTier | null {
  const text = scalarText(raw);
  if (!text) return null;
  return TIER_WORDS[foldText(text)] ?? null;
}

function dateOf(fm: Record<string, unknown>): string | null {
  const today = new Date().toISOString().slice(0, 10);
  for (const key of ['updated', 'stand', 'verified_at', 'created', 'date']) {
    if (!Object.hasOwn(fm, key)) continue;
    const day = isoDay(fm[key], today);
    if (day) return day;
  }
  return null;
}

function isoDay(value: unknown, today: string): string | null {
  let text = '';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    text = value.toISOString().slice(0, 10);
  } else if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
    if (!match?.[1]) return null;
    text = match[1];
  } else {
    return null;
  }
  const parsed = Date.parse(`${text}T00:00:00Z`);
  if (Number.isNaN(parsed)) return null;
  if (new Date(parsed).toISOString().slice(0, 10) !== text) return null;
  return text > today ? today : text;
}

function firstValue(fm: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(fm, key) && fm[key] !== undefined && fm[key] !== null) return fm[key];
  }
  return undefined;
}

function scalarText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const text = scalarText(value);
    return text ? [text] : [];
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = scalarText(item);
    if (text) out.push(text);
  }
  return out;
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function isNein(value: unknown): boolean {
  if (value === false) return true;
  return typeof value === 'string' && foldText(value) === 'nein';
}

function isTrue(value: unknown): boolean {
  if (value === true) return true;
  return typeof value === 'string' && foldText(value) === 'true';
}

function isSet(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function cappedCount(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (count < 4) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

/** Count score for one folded term across the five fields. Extra hits past 4 do not raise it. */
export function termScore(fields: FoldedFields, term: string): number {
  if (!term) return 0;
  return FIELD_WEIGHTS.title * cappedCount(fields.title, term)
    + FIELD_WEIGHTS.tags * cappedCount(fields.tags, term)
    + FIELD_WEIGHTS.path * cappedCount(fields.path, term)
    + FIELD_WEIGHTS.headings * cappedCount(fields.headings, term)
    + FIELD_WEIGHTS.body * cappedCount(fields.body, term);
}

/**
 * Best synonym of each group, summed. Synonyms do not stack: a note should
 * not rank higher only because the caller listed more words for one idea.
 */
export function lexicalScore(fields: FoldedFields, groups: readonly (readonly string[])[]): number {
  let total = 0;
  for (const group of groups) {
    let best = 0;
    for (const term of group) {
      const score = termScore(fields, term);
      if (score > best) best = score;
    }
    total += best;
  }
  return total;
}

/**
 * A corpus smaller than this has no usable word frequencies: with a handful of
 * notes every word is "common", so rarity is not applied and every content
 * word counts as it always did.
 */
export const RARITY_MIN_DOCS = 100;
/** A word found in more than this share of the notes cannot tell the notes apart. */
const COMMON_SHARE = 0.5;
/** Share of the query's informative weight (the sum of their rarities) a note must hold to be a candidate. */
const RELAXED_SHARE = 0.34;
/** BM25 saturation and length normalisation, the usual constants. */
const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** Counting more occurrences than this in one field adds nothing; it only costs time. */
const COUNT_CAP = 12;
/** A match on the cut stem counts less than a match on the word as asked. */
const STEM_WEIGHT = 0.6;

/** What a sentence-like query needs to be ranked by rarity. Built once per search from document frequencies. */
export interface RelaxedPlan {
  /** Content groups of the query (stop words removed, punctuation cut): the word as asked and its alternatives. */
  content: (readonly string[])[];
  /** The stems of each group's words ("deutsch" for "deutschen"); empty when nothing could be cut. */
  stems: (readonly string[])[];
  /** Inverse document frequency of each content group. */
  idf: number[];
  /** Positions in `content` of the words that can tell notes apart. */
  informative: number[];
  /** The informative weight (summed rarity) a candidate must hold. */
  needed: number;
  /** Mean note size in bytes; the length a note is measured against. */
  avgSize: number;
}

/** A word as typed carries the punctuation around it ("Sprecher?"); the notes' words do not. */
function bareTerm(term: string): string {
  return term.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
}

/** Inflection endings of German (and a few English) words, longest first. */
const WORD_ENDINGS = ['ern', 'ung', 'en', 'er', 'es', 'em', 'st', 'e', 'n', 's', 't'] as const;
const STEM_MIN = 4;

/**
 * The word without one inflection ending ("deutschen" to "deutsch"), so a
 * question in one form finds a note in another. Null when nothing is left to cut.
 * A word with a digit is an identifier or a version and is never cut.
 */
export function lightStem(word: string): string | null {
  if (!/^[a-z]+$/.test(word)) return null;
  for (const ending of WORD_ENDINGS) {
    if (word.endsWith(ending) && word.length - ending.length >= STEM_MIN) return word.slice(0, -ending.length);
  }
  return null;
}

/** Content groups (punctuation cut) and, per group, the stems that are not already one of its words. */
function queryContent(groups: readonly (readonly string[])[]): { content: (readonly string[])[]; stems: (readonly string[])[] } {
  const content: (readonly string[])[] = [];
  const stems: (readonly string[])[] = [];
  for (const group of groups) {
    const head = group[0];
    if (!head || QUERY_STOPWORDS.has(head)) continue;
    const bare = [...new Set(group.map(bareTerm).filter((term) => term.length > 0))];
    if (bare.length === 0 || QUERY_STOPWORDS.has(bare[0]!)) continue;
    const cut: string[] = [];
    for (const term of bare) {
      const stem = lightStem(term);
      if (stem && !bare.includes(stem) && !cut.includes(stem)) cut.push(stem);
    }
    content.push(bare);
    stems.push(cut);
  }
  return { content, stems };
}

/**
 * Plan for a sentence-like query (three or more content words), or null when
 * the query keeps the strict stages. Words found in most notes ("meine",
 * "kannst") are not required of a candidate: a long dump holds them, a short
 * fitting note often does not. They still add a little to the score.
 * `dfOf` is the number of notes holding one group, given its words and stems.
 */
export function planRelaxed(
  groups: readonly (readonly string[])[],
  docs: number,
  avgSize: number,
  dfOf: (words: readonly string[]) => number,
): RelaxedPlan | null {
  const { content, stems } = queryContent(groups);
  if (content.length < 3 || docs <= 0) return null;
  const idf: number[] = [];
  const informative: number[] = [];
  const useRarity = docs >= RARITY_MIN_DOCS;
  content.forEach((words, i) => {
    const df = Math.min(docs, Math.max(0, dfOf([...words, ...stems[i]!])));
    idf.push(Math.log(1 + (docs - df + 0.5) / (df + 0.5)));
    if (!useRarity || df <= docs * COMMON_SHARE) informative.push(i);
  });
  if (informative.length === 0) return null;
  let weight = 0;
  for (const i of informative) weight += idf[i]!;
  return { content, stems, idf, informative, needed: weight * RELAXED_SHARE, avgSize: avgSize > 0 ? avgSize : 1 };
}

/** The group's words and stems together, for matching. */
export function relaxedWords(plan: RelaxedPlan, i: number): string[] {
  return [...plan.content[i]!, ...plan.stems[i]!];
}

/** Occurrences of `needle`; with `wordStart` only where a word begins (a stem is a word's beginning, not its middle). */
function countIn(haystack: string, needle: string, wordStart: boolean): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (count < COUNT_CAP) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    from = at + needle.length;
    if (wordStart && at > 0 && /[a-z0-9]/.test(haystack[at - 1]!)) continue;
    count += 1;
  }
  return count;
}

/** Whether a note holds enough of what distinguishes the query (anywhere inside a word). */
export function relaxedCovers(fields: FoldedFields, plan: RelaxedPlan): boolean {
  let weight = 0;
  for (const i of plan.informative) {
    if (groupOccurs(fields, relaxedWords(plan, i), 'substr')) weight += plan.idf[i]!;
  }
  return weight >= plan.needed;
}

/**
 * BM25-style score of one note for a sentence-like query: each word counts by
 * its rarity, repeats saturate, and a long note's body counts for less than a
 * short one's (`size` against the mean); so do its headings, which grow with it.
 * Title, tags and path are short by nature and keep their weight. Synonyms do
 * not stack: the best alternative of a group counts, as in `lexicalScore`.
 */
export function relaxedScore(fields: FoldedFields, size: number, plan: RelaxedPlan): number {
  const lengthNorm = 1 - BM25_B + BM25_B * (Math.max(size, 1) / plan.avgSize);
  const saturate = (count: number, norm: number): number => (count * (BM25_K1 + 1)) / (count + BM25_K1 * norm);
  const scoreOf = (term: string, wordStart: boolean): number => FIELD_WEIGHTS.title * saturate(countIn(fields.title, term, wordStart), 1)
    + FIELD_WEIGHTS.tags * saturate(countIn(fields.tags, term, wordStart), 1)
    + FIELD_WEIGHTS.path * saturate(countIn(fields.path, term, wordStart), 1)
    + FIELD_WEIGHTS.headings * saturate(countIn(fields.headings, term, wordStart), lengthNorm)
    + FIELD_WEIGHTS.body * saturate(countIn(fields.body, term, wordStart), lengthNorm);
  let total = 0;
  plan.content.forEach((group, i) => {
    let best = 0;
    for (const term of group) best = Math.max(best, scoreOf(term, false));
    for (const stem of plan.stems[i]!) best = Math.max(best, STEM_WEIGHT * scoreOf(stem, true));
    total += best * plan.idf[i]!;
  });
  return total;
}

export function foldedFieldsOf(rel: string, meta: NoteMeta): FoldedFields {
  return {
    title: foldText(meta.title),
    tags: foldText(meta.tags.join(' ')),
    path: foldText(rel),
    headings: foldText(meta.headings.join('\n')),
    body: foldText(meta.body),
  };
}

function tokens(text: string): string[] {
  return text.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
}

function phraseIn(text: string, pieces: readonly string[]): boolean {
  if (pieces.length === 0) return false;
  const list = tokens(text);
  for (let i = 0; i + pieces.length <= list.length; i++) {
    let same = true;
    for (let j = 0; j < pieces.length; j++) {
      if (list[i + j] !== pieces[j]) { same = false; break; }
    }
    if (same) return true;
  }
  return false;
}

/**
 * Whether one already-folded term occurs.
 * `phrase` is a whole token sequence (the all-terms stage).
 * `prefix` is a token that starts with the term.
 * `substr` is any character sequence, which is what the legacy search did.
 */
export function termOccurs(fields: FoldedFields, term: string, mode: 'phrase' | 'prefix' | 'substr'): boolean {
  if (!term) return false;
  const columns = [fields.title, fields.tags, fields.path, fields.headings, fields.body];
  if (mode === 'substr') return columns.some((column) => column.includes(term));
  const pieces = tokens(term);
  if (pieces.length === 0) return false;
  if (mode === 'phrase') return columns.some((column) => phraseIn(column, pieces));
  return pieces.every((piece) => columns.some((column) => tokens(column).some((token) => token.startsWith(piece))));
}

export function groupOccurs(fields: FoldedFields, group: readonly string[], mode: 'phrase' | 'prefix' | 'substr'): boolean {
  return group.some((term) => termOccurs(fields, term, mode));
}

/** ISO day, UTC, used when a front-matter date is in the future. */
export function utcToday(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

const MD_SUFFIX = '.md';

export interface ResolvedNoteLinks {
  /** Vault-relative paths this note links to. Itself is left out. */
  to: string[];
  /** Note links that matched nothing, or more than one note. A count only. */
  unresolved: number;
}

export interface NoteLinkSource {
  rel: string;
  targets: readonly string[];
}

export interface ResolvedVaultLinks {
  edges: Array<{ from: string; to: string }>;
  unresolved: number;
}

/**
 * Wikilink and markdown-link targets in the note body, in the order written.
 * Front matter is not a link. Fenced and inline code are not links.
 * A target whose file extension is not `.md` is not a note (an embed of a
 * picture, a wikilink to a pdf). The strings stay as written, with slashes
 * normalised: resolving them needs every other note, which the index has.
 */
export function extractNoteLinks(raw: string): string[] {
  const text = stripBom(raw);
  const split = splitMatter(text);
  return collectNoteLinks(maskCode(split ? split.body : text));
}

/**
 * One note's targets against the vault.
 * An exact path relative to the source, then the same path from the vault
 * root, both with and without `.md`. If neither is a note, the file name
 * (without regard to case) when exactly one note has it. Several notes with
 * that name, or none, do not link: the count goes up and nothing is guessed.
 * A link to the source itself is dropped and not counted.
 */
export function resolveNoteLinks(
  fromRel: string,
  targets: readonly string[],
  notes: readonly string[],
): ResolvedNoteLinks {
  const resolved = resolveVaultLinks([{ rel: fromRel, targets }], notes);
  return { to: resolved.edges.map((edge) => edge.to), unresolved: resolved.unresolved };
}

/** Every source at once, so the name table is built a single time. */
export function resolveVaultLinks(
  sources: readonly NoteLinkSource[],
  notes: readonly string[],
): ResolvedVaultLinks {
  const index = linkLookups(notes);
  const edges: Array<{ from: string; to: string }> = [];
  const seen = new Set<string>();
  let unresolved = 0;
  for (const source of sources) {
    const used = new Set<string>();
    for (const target of source.targets) {
      const key = target.replace(/\\/g, '/').trim();
      if (!key || used.has(key)) continue;
      used.add(key);
      const hit = resolveLinkTarget(source.rel, key, index);
      if (hit.kind === 'self') continue;
      if (hit.kind === 'miss') {
        unresolved += 1;
        continue;
      }
      const edgeKey = `${source.rel}\n${hit.rel}`;
      if (seen.has(edgeKey)) continue;
      seen.add(edgeKey);
      edges.push({ from: source.rel, to: hit.rel });
    }
  }
  return { edges, unresolved };
}

function maskCode(text: string): string {
  const lines = text.split('\n');
  let fenceChar = '';
  let fenceLen = 0;
  const kept: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    const fence = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1] ?? '';
      const ch = marker[0] ?? '';
      if (!fenceChar) {
        fenceChar = ch;
        fenceLen = marker.length;
        kept.push('');
        continue;
      }
      const rest = line.slice(fence[0].length);
      if (ch === fenceChar && marker.length >= fenceLen && /^[ \t]*$/.test(rest)) {
        fenceChar = '';
        fenceLen = 0;
        kept.push('');
        continue;
      }
    }
    kept.push(fenceChar ? '' : maskInline(line));
  }
  return kept.join('\n');
}

function maskInline(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i];
      i += 1;
      continue;
    }
    let width = 0;
    while (i + width < line.length && line[i + width] === '`') width += 1;
    const closer = line.indexOf('`'.repeat(width), i + width);
    if (closer < 0) {
      out += line.slice(i);
      break;
    }
    out += ' '.repeat(closer + width - i);
    i = closer + width;
  }
  return out;
}

function collectNoteLinks(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (target: string | null): void => {
    if (!target || seen.has(target)) return;
    seen.add(target);
    found.push(target);
  };
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('[[', i)) {
      if (i > 0 && text[i - 1] === '\\') {
        i += 2;
        continue;
      }
      const end = text.indexOf(']]', i + 2);
      if (end < 0 || end - i > 1000) {
        i += 2;
        continue;
      }
      add(wikiTarget(text.slice(i + 2, end)));
      i = end + 2;
      continue;
    }
    if (text[i] === '[' && !(i > 0 && text[i - 1] === '\\')) {
      const md = markdownAt(text, i);
      if (md) {
        add(md.target);
        i = md.next;
        continue;
      }
    }
    i += 1;
  }
  return found;
}

function wikiTarget(inner: string): string | null {
  const head = (inner.split('|')[0] ?? '').trim();
  const hash = head.indexOf('#');
  const path = (hash < 0 ? head : head.slice(0, hash)).trim().replace(/\\/g, '/');
  if (!path) return null;
  const ext = noteExtension(path);
  if (ext !== null && ext !== 'md') return null;
  return path;
}

function markdownAt(text: string, start: number): { target: string | null; next: number } | null {
  const close = text.indexOf(']', start + 1);
  if (close < 0 || close - start > 1000 || text[close + 1] !== '(') return null;
  const stop = text.indexOf(')', close + 2);
  if (stop < 0 || stop - close > 1000) return null;
  return { target: markdownPath(text.slice(close + 2, stop)), next: stop + 1 };
}

function markdownPath(dest: string): string | null {
  let raw = dest.trim();
  if (!raw) return null;
  if (raw.startsWith('<')) {
    const end = raw.indexOf('>');
    if (end < 0) return null;
    raw = raw.slice(1, end).trim();
  } else {
    const title = raw.search(/\s+["']/);
    if (title >= 0) raw = raw.slice(0, title).trim();
  }
  if (!raw || raw.startsWith('#') || raw.includes('://')) return null;
  const cut = raw.search(/[?#]/);
  if (cut >= 0) raw = raw.slice(0, cut);
  let path = raw;
  try { path = decodeURIComponent(raw); } catch { return null; }
  path = path.replace(/\\/g, '/').trim();
  if (!path || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return null;
  if (noteExtension(path) !== 'md') return null;
  return path;
}

function noteExtension(path: string): string | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  return base.slice(dot + 1).toLowerCase();
}

interface LinkLookups {
  exact: Set<string>;
  byName: Map<string, string[]>;
}

function linkLookups(notes: readonly string[]): LinkLookups {
  const exact = new Set<string>();
  const byName = new Map<string, string[]>();
  for (const rel of notes) {
    exact.add(rel);
    const name = stemOf(rel).toLowerCase();
    const list = byName.get(name);
    if (list) list.push(rel);
    else byName.set(name, [rel]);
  }
  return { exact, byName };
}

type TargetHit = { kind: 'link'; rel: string } | { kind: 'self' } | { kind: 'miss' };

function resolveLinkTarget(fromRel: string, target: string, index: LinkLookups): TargetHit {
  const dir = parentVault(fromRel);
  const relative = composeVault(dir, target);
  if (relative.escaped) return { kind: 'miss' };
  if (relative.path && index.exact.has(relative.path)) {
    return relative.path === fromRel ? { kind: 'self' } : { kind: 'link', rel: relative.path };
  }
  const rooted = composeVault('', target);
  if (!rooted.escaped && rooted.path && rooted.path !== relative.path && index.exact.has(rooted.path)) {
    return rooted.path === fromRel ? { kind: 'self' } : { kind: 'link', rel: rooted.path };
  }
  const matches = index.byName.get(stemOf(target).toLowerCase()) ?? [];
  if (matches.length !== 1) return { kind: 'miss' };
  const only = matches[0]!;
  return only === fromRel ? { kind: 'self' } : { kind: 'link', rel: only };
}

function parentVault(rel: string): string {
  const slash = rel.lastIndexOf('/'); // portability: vault keys always use / as the separator
  return slash < 0 ? '' : rel.slice(0, slash);
}

function stemOf(rel: string): string {
  const base = rel.slice(rel.lastIndexOf('/') + 1); // portability: vault keys always use / as the separator
  return base.toLowerCase().endsWith(MD_SUFFIX) ? base.slice(0, -MD_SUFFIX.length) : base;
}

function ensureMd(path: string): string {
  return path.toLowerCase().endsWith(MD_SUFFIX) ? path : `${path}${MD_SUFFIX}`;
}

/** `.` and `..` against a vault-relative key. Escaping the root is a miss. */
function normalizeVault(path: string): { path: string; escaped: boolean } {
  const stack: string[] = [];
  for (const part of path.split('/')) { // portability: vault keys always use / as the separator
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return { path: '', escaped: true };
      stack.pop();
      continue;
    }
    stack.push(part);
  }
  return { path: stack.join('/'), escaped: false }; // portability: vault keys always use / as the separator
}

function composeVault(dir: string, target: string): { path: string | null; escaped: boolean } {
  const combined = dir ? `${dir}/${target}` : target; // portability: vault keys always use / as the separator
  const normal = normalizeVault(combined);
  if (normal.escaped) return { path: null, escaped: true };
  if (!normal.path) return { path: null, escaped: false };
  return { path: ensureMd(normal.path), escaped: false };
}
