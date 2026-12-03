/**
 * One duplicate candidate becomes one proposal on the existing write path.
 *
 * Nothing here writes a note. `proposeVaultChange` only stores the proposal;
 * a person still approves it. `SUPERSEDE` is not chosen from a date or from
 * age: this pass never emits that kind. A model is not called.
 *
 * The weekly pass that decides when to run this is a later slice.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  VaultError, listVaultProposals, proposeVaultChange, resolveVaultNote,
  type VaultProposal, type VaultProposalKind, type VaultProposalSource,
} from './vault.js';
import {
  VAULT_DUPES_MAX_NOTE_BYTES, VAULT_DUPES_NOTE_CAP, type DuplicateCandidate,
} from './vault-dupes.js';
import { walkVaultNotes } from './vault-index.js';
import { extractNoteLinks, resolveVaultLinks } from './vault-note-meta.js';
import { VAULT_SKIP_DIRS } from './vault-root.js';

/** The two vault paths, sorted, so the same pair always has the same key. */
export function vaultProposalPairKey(a: string, b: string): string {
  return a < b ? `${a}\n${b}` : `${b}\n${a}`;
}

/**
 * Sets one front matter line and leaves every other byte alone.
 * A missing block is inserted at the start (after a byte-order mark).
 * Line endings already in the note are kept, including CRLF.
 */
export function setFrontMatterLine(raw: string, key: string, value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key)) {
    throw new VaultError('content_invalid', 'a front matter key must be a plain name');
  }
  if (value.length === 0 || /[\r\n]/.test(value)) {
    throw new VaultError('content_invalid', 'a front matter value must be one line');
  }
  const bom = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
  const nl = raw.includes('\r\n') ? '\r\n' : '\n';
  const located = locateFrontMatter(raw, bom);
  if (!located) {
    return `${raw.slice(0, bom)}---${nl}${key}: ${value}${nl}---${nl}${raw.slice(bom)}`;
  }
  const yaml = raw.slice(located.yamlStart, located.yamlEnd);
  const next = upsertYamlLine(yaml, key, value, nl);
  if (next === yaml) return raw;
  return raw.slice(0, located.yamlStart) + next + raw.slice(located.yamlEnd);
}

/**
 * Stores a proposal for `candidate`, or null when this pair is already
 * waiting, or was refused while both notes still have the same bytes.
 * A candidate whose hashes no longer match the files is also null.
 */
export function proposeForCandidate(
  root: string,
  candidate: DuplicateCandidate,
  proposer: string | null,
): VaultProposal | null {
  const kind = kindFor(candidate);
  if (!kind) return null;
  const left = resolveVaultNote(root, candidate.a);
  const right = resolveVaultNote(root, candidate.b);
  let leftBytes: Buffer;
  let rightBytes: Buffer;
  try {
    leftBytes = readFileSync(left.abs);
    rightBytes = readFileSync(right.abs);
  } catch {
    return null;
  }
  const leftHash = sha256(leftBytes);
  const rightHash = sha256(rightBytes);
  if (leftHash !== candidate.hashA || rightHash !== candidate.hashB) return null;

  const sources: VaultProposalSource[] = [
    { path: left.rel, sha256: leftHash },
    { path: right.rel, sha256: rightHash },
  ];
  const pairKey = vaultProposalPairKey(left.rel, right.rel);
  if (pairBlocked(pairKey, sources)) return null;

  const target = targetRel(root, candidate, kind, left.rel, right.rel);
  const other = target === left.rel ? right.rel : left.rel;
  const raw = (target === left.rel ? leftBytes : rightBytes).toString('utf8');
  const content = contentFor(kind, raw, other);
  try {
    return proposeVaultChange(root, {
      path: target,
      content,
      rationale: rationaleFor(kind, candidate),
      kind,
      sources,
      pairKey,
    }, proposer);
  } catch (err) {
    if (err instanceof VaultError && err.code === 'no_change') return null;
    throw err;
  }
}

function kindFor(candidate: DuplicateCandidate): VaultProposalKind | null {
  if (candidate.reasons.includes('differs-negation') || candidate.reasons.includes('differs-number')) {
    return 'CONFLICT';
  }
  if (candidate.kind === 'exact' || candidate.kind === 'normalized') return 'DUPLICATE';
  if (candidate.kind === 'near' || candidate.kind === 'contained') return 'REVIEW';
  return null;
}

/** The note the proposal edits. A duplicate retires one note; the others only flag the smaller one. */
function targetRel(
  root: string,
  candidate: DuplicateCandidate,
  kind: VaultProposalKind,
  a: string,
  b: string,
): string {
  if (kind === 'DUPLICATE') return retiringPath(root, a, b);
  return smallerPath(candidate, a, b);
}

/**
 * The note with no incoming links, when exactly one of the two has none.
 * Otherwise the lexicographically greater path. An incomplete walk does not
 * guess: a missed link would retire the wrong note, so the greater path is used.
 */
function retiringPath(root: string, a: string, b: string): string {
  const greater = a < b ? b : a;
  const counts = incomingCounts(root, a, b);
  if (!counts) return greater;
  const aIn = counts.get(a) ?? 0;
  const bIn = counts.get(b) ?? 0;
  if ((aIn === 0) !== (bIn === 0)) return aIn === 0 ? a : b;
  return greater;
}

/** The contained note when the candidate names one, otherwise the lesser path. */
function smallerPath(candidate: DuplicateCandidate, a: string, b: string): string {
  if (candidate.kind === 'contained' && (candidate.contained === a || candidate.contained === b)) {
    return candidate.contained;
  }
  return a < b ? a : b;
}

function contentFor(kind: VaultProposalKind, raw: string, other: string): string {
  const link = JSON.stringify(`[[${other}]]`);
  if (kind === 'DUPLICATE') {
    return setFrontMatterLine(setFrontMatterLine(raw, 'gilt', 'nein'), 'ersetzt_durch', link);
  }
  if (kind === 'REVIEW') return setFrontMatterLine(raw, 'pruefen_mit', link);
  if (kind === 'CONFLICT') return setFrontMatterLine(raw, 'konflikt_mit', link);
  return raw;
}

function rationaleFor(kind: VaultProposalKind, candidate: DuplicateCandidate): string {
  const figure = candidate.jaccard === null ? candidate.kind : `Jaccard ${candidate.jaccard}`;
  return `${kind} ${candidate.a} and ${candidate.b} (${figure})`;
}

function pairBlocked(pairKey: string, sources: readonly VaultProposalSource[]): boolean {
  for (const proposal of listVaultProposals()) {
    if (proposal.pairKey !== pairKey) continue;
    if (proposal.status === 'pending') return true;
    if (proposal.status === 'rejected' && sameSourceHashes(proposal.sources, sources)) return true;
  }
  return false;
}

function sameSourceHashes(
  stored: readonly VaultProposalSource[] | undefined,
  current: readonly VaultProposalSource[],
): boolean {
  if (!stored || stored.length !== current.length) return false;
  const byPath = new Map(stored.map((source) => [source.path, source.sha256]));
  return current.every((source) => byPath.get(source.path) === source.sha256);
}

function incomingCounts(root: string, a: string, b: string): Map<string, number> | null {
  const walked = walkVaultNotes(root, {
    skipDirs: VAULT_SKIP_DIRS,
    maxNotes: VAULT_DUPES_NOTE_CAP,
    maxNoteBytes: VAULT_DUPES_MAX_NOTE_BYTES,
  });
  if (!walked.complete || walked.capped || walked.rootMissing || walked.failed.length > 0) return null;
  const rels = walked.files.map((file) => file.rel);
  const sources: { rel: string; targets: string[] }[] = [];
  for (const file of walked.files) {
    let text: string;
    try {
      text = readFileSync(file.abs, 'utf8');
    } catch {
      return null;
    }
    sources.push({ rel: file.rel, targets: extractNoteLinks(text) });
  }
  const linked = resolveVaultLinks(sources, rels);
  const counts = new Map<string, number>([[a, 0], [b, 0]]);
  for (const edge of linked.edges) {
    if (!counts.has(edge.to)) continue;
    counts.set(edge.to, (counts.get(edge.to) ?? 0) + 1);
  }
  return counts;
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** Same leading-comment rules as the note parser. Indices point into `raw`. */
function locateFrontMatter(raw: string, from: number): { yamlStart: number; yamlEnd: number } | null {
  let i = skipLeading(raw, from);
  if (!raw.startsWith('---', i)) return null;
  const openerNl = raw.indexOf('\n', i);
  const opener = raw.slice(i, openerNl < 0 ? raw.length : openerNl).replace(/\r$/, '');
  if (!/^---[ \t]*$/.test(opener) || openerNl < 0) return null;
  const yamlStart = openerNl + 1;
  let pos = yamlStart;
  while (pos <= raw.length) {
    const nl = raw.indexOf('\n', pos);
    const lineEnd = nl < 0 ? raw.length : nl;
    if (lineEnd - yamlStart > 65_536) return null;
    const line = raw.slice(pos, lineEnd).replace(/\r$/, '');
    if (/^---[ \t]*$/.test(line)) return { yamlStart, yamlEnd: pos };
    if (nl < 0) return null;
    pos = nl + 1;
  }
  return null;
}

/** Blank lines and HTML comments the parser ignores before a front matter fence. */
function skipLeading(raw: string, from: number): number {
  let i = from;
  for (;;) {
    i = skipBlankLines(raw, i);
    if (!raw.startsWith('<!--', i)) break;
    const end = raw.indexOf('-->', i + 4);
    if (end < 0) return i;
    i = end + 3;
  }
  return skipBlankLines(raw, i);
}

function skipBlankLines(raw: string, from: number): number {
  let j = from;
  while (j < raw.length) {
    const nl = raw.indexOf('\n', j);
    const lineEnd = nl < 0 ? raw.length : nl;
    const line = raw.slice(j, lineEnd).replace(/\r$/, '');
    if (!/^[ \t]*$/.test(line)) return j;
    if (nl < 0) return raw.length;
    j = nl + 1;
  }
  return j;
}

function upsertYamlLine(yaml: string, key: string, value: string, nl: string): string {
  const lines = splitYamlLines(yaml);
  const keyRe = new RegExp(`^([ \\t]*)${key}(?=[ \\t]*:)`);
  let found = false;
  const next = lines.map((line) => {
    if (found) return line;
    const indent = keyRe.exec(line.text);
    if (!indent) return line;
    found = true;
    return { text: `${indent[1] ?? ''}${key}: ${value}`, ending: line.ending };
  });
  if (!found) {
    const ending = lines.some((line) => line.ending === '\r\n') ? '\r\n' : nl;
    next.push({ text: `${key}: ${value}`, ending });
  }
  return next.map((line) => line.text + line.ending).join('');
}

function splitYamlLines(yaml: string): { text: string; ending: string }[] {
  if (yaml.length === 0) return [];
  const out: { text: string; ending: string }[] = [];
  let i = 0;
  while (i < yaml.length) {
    const nl = yaml.indexOf('\n', i);
    if (nl < 0) {
      const rest = yaml.slice(i);
      const cr = rest.endsWith('\r');
      out.push({ text: cr ? rest.slice(0, -1) : rest, ending: cr ? '\r' : '' });
      break;
    }
    let text = yaml.slice(i, nl);
    let ending = '\n';
    if (text.endsWith('\r')) {
      text = text.slice(0, -1);
      ending = '\r\n';
    }
    out.push({ text, ending });
    i = nl + 1;
  }
  return out;
}
