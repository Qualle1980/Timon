/**
 * The fingerprint of an error: what stays the same when the same kind of mistake comes back in
 * another task, another project or another week. Pure text work, no file and no database.
 *
 * Two steps, both deterministic. First the anchors: names a machine wrote, which survive any
 * rewording (a test file, a quoted test name, an error code, an exception class). When a text has
 * anchors, they alone are the signature: the same failing check gives the same fingerprint whatever
 * the sentence around it says. Without anchors the signature is the text itself with everything
 * volatile taken out: time stamps, ids, hashes, numbers, the folders of a path, case, punctuation.
 */
import { createHash } from 'node:crypto';

const TEST_FILE = /[\w@./\\-]*[\w-]+\.(?:test|spec)\.[cm]?[jt]sx?/gi;
const QUOTED_TEST = /(?:\btest|\bit|\bdescribe|\bnot ok \d+ -|\bFAIL(?:ED)?)\s*[:(]?\s*["'`]([^"'`\n]{4,80})["'`]/g;
/** Compiler codes, Node error codes, the errno names a failed system call reports, an HTTP status. */
const ERROR_CODE = /\b(?:TS\d{3,5}|ERR_[A-Z0-9_]{3,}|E(?:NOENT|ACCES|PERM|EXIST|BUSY|CONNREFUSED|CONNRESET|TIMEDOUT|ADDRINUSE|NOTFOUND|PIPE|MFILE|ISDIR|NOTDIR|NOTEMPTY|INVAL|BADF|XDEV|LOOP|NOMEM|NOSPC|AGAIN)|HTTP \d{3})\b/g;
const EXCEPTION = /\b[A-Z][A-Za-z]{2,}(?:Error|Exception)\b/g;

const ISO_STAMP = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
const CLOCK = /\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX = /\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi;
/** A path of two segments or more, with either separator, an optional drive and an optional `:line:col`. */
const PATH = /(?:[A-Za-z]:)?(?:[\\/][^\s\\/:"'`()<>,;]+){2,}(?::\d+(?::\d+)?)?|(?:[\w@.-]+[\\/]){1,}[\w@.-]+(?::\d+(?::\d+)?)?/g;

const SIGNATURE_WORDS = 16;
const MAX_FINDINGS = 5;

function baseName(path: string): string {
  const clean = path.replace(/:\d+(?::\d+)?$/, '');
  return clean.split(/[\\/]/).pop() ?? clean;
}

/** The machine-written names in `text`, lower case, sorted, each once. */
export function errorAnchors(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(TEST_FILE)) found.add(baseName(match[0]).toLowerCase());
  for (const match of text.matchAll(QUOTED_TEST)) found.add(`"${match[1]!.replace(/\s+/g, ' ').trim().toLowerCase()}"`);
  for (const match of text.matchAll(ERROR_CODE)) found.add(match[0].toLowerCase());
  for (const match of text.matchAll(EXCEPTION)) found.add(match[0].toLowerCase());
  return [...found].sort();
}

/** `text` without what changes from one occurrence to the next: the words that are left, in order. */
export function normalizeError(text: string): string[] {
  const flat = text
    .replace(UUID, ' ')
    .replace(ISO_STAMP, ' ')
    .replace(CLOCK, ' ')
    .replace(PATH, (path) => ` ${baseName(path)} `)
    .replace(HEX, ' ')
    .toLowerCase()
    .replace(/\d+/g, ' ')
    .replace(/[^\p{L}._-]+/gu, ' ')
    .replace(/(?:^|\s)[._-]+|[._-]+(?=\s|$)/g, ' ');
  return flat.split(/\s+/).filter((word) => word.length > 1);
}

export interface ErrorFingerprint {
  /** 16 hex characters. Equal for two texts that name the same error. */
  fingerprint: string;
  /** What the fingerprint was made of, readable: the anchors, or the first words. */
  label: string;
}

/** The fingerprint of a class the daemon names itself (a block code, an interruption). */
export function classFingerprint(name: string): ErrorFingerprint {
  return { fingerprint: digest(`class\n${name}`), label: name };
}

/** The fingerprint of a free text: a finding, a correction, an error message. Null when nothing is left to compare. */
export function fingerprintOf(text: string): ErrorFingerprint | null {
  const anchors = errorAnchors(text);
  if (anchors.length > 0) return { fingerprint: digest(`anchors\n${anchors.join('\n')}`), label: anchors.join(', ').slice(0, 120) };
  const words = normalizeError(text).slice(0, SIGNATURE_WORDS);
  if (words.length < 2) return null;
  return { fingerprint: digest(`words\n${words.join(' ')}`), label: words.slice(0, 8).join(' ') };
}

function digest(signature: string): string {
  return createHash('sha256').update(signature).digest('hex').slice(0, 16);
}

/**
 * The separate findings of a review's feedback: the items of its list when it is one, the whole
 * text otherwise. At most five, so one long review cannot open a pattern per sentence.
 */
export function splitFindings(feedback: string): string[] {
  const lines = feedback.split(/\r?\n/);
  const items: string[] = [];
  let current: string | null = null;
  for (const line of lines) {
    const bullet = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      if (current !== null) items.push(current);
      current = bullet[1]!;
    } else if (current !== null && line.trim()) {
      current += ` ${line.trim()}`;
    } else if (current !== null) {
      items.push(current);
      current = null;
    }
  }
  if (current !== null) items.push(current);
  const cleaned = items.map((item) => item.replace(/\s+/g, ' ').trim()).filter((item) => item.length > 0);
  if (cleaned.length === 0) {
    const whole = feedback.replace(/\s+/g, ' ').trim();
    return whole ? [whole] : [];
  }
  return cleaned.slice(0, MAX_FINDINGS);
}
