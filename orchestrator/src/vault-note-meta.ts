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
  };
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
