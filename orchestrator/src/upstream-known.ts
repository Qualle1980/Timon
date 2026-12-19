/**
 * What this install already contains, as bounded plain text for the evening news review: the unreleased change
 * fragments (`changes/`) and the newest part of `CHANGELOG.md`, both read from the folder the running daemon was
 * installed from (`<root>/dist/*.js` compiled, `<root>/src/*.ts` under tsx: two levels up in both cases), and the PR
 * numbers those texts cite. The daemon gathers it and the model only reads it: it has no tool of its own.
 * A missing file or folder (a packaged install without the repository files) is an empty answer, never an error.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const KNOWN_FRAGMENTS_MAX_CHARS = 14_000;
export const KNOWN_CHANGELOG_MAX_CHARS = 10_000;
const KNOWN_LINE_MAX_CHARS = 200;
const KNOWN_PRS_MAX = 300;

export type KnownChanges = {
  /** Fragment lines and the newest changelog lines, one per line; empty when nothing could be read. */
  text: string;
  /** PR numbers cited in those texts, ascending (ours or the original's: the notes do not say which). */
  prs: number[];
};

function installRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, KNOWN_LINE_MAX_CHARS);
}

function safeRead(file: string): string {
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

function fragmentLines(root: string): string[] {
  const dir = join(root, 'changes');
  if (!existsSync(dir)) return [];
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.md') && n.toLowerCase() !== 'readme.md').sort(); } catch { return []; }
  const lines: string[] = [];
  for (const name of names) {
    const body = safeRead(join(dir, name)).replace(/^---[\s\S]*?\n---\s*/, '');
    const line = oneLine(body);
    if (line) lines.push(`- ${line}`);
  }
  return lines;
}

/** The newest bullets of CHANGELOG.md (the file lists the newest version first), up to the character cap. */
function changelogLines(root: string): string[] {
  const lines = safeRead(join(root, 'CHANGELOG.md')).split(/\r?\n/).filter((l) => /^\s*-\s+\S/.test(l));
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    const line = `- ${oneLine(l.replace(/^\s*-\s+/, ''))}`;
    if (used + line.length + 1 > KNOWN_CHANGELOG_MAX_CHARS) break;
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

export function cappedLines(lines: readonly string[], max: number): string[] {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > max) break;
    out.push(l);
    used += l.length + 1;
  }
  return out;
}

export function readKnownChanges(root: string = installRoot()): KnownChanges {
  const fragments = fragmentLines(root);
  const changelog = changelogLines(root);
  const cited = new Set<number>();
  for (const l of [...fragments, ...changelog]) {
    for (const m of l.matchAll(/#(\d{1,6})\b/g)) cited.add(Number(m[1]));
  }
  const parts: string[] = [];
  const f = cappedLines(fragments, KNOWN_FRAGMENTS_MAX_CHARS);
  if (f.length > 0) parts.push(`Changes not yet released:\n${f.join('\n')}`);
  if (changelog.length > 0) parts.push(`Newest entries of the changelog:\n${changelog.join('\n')}`);
  return { text: parts.join('\n\n'), prs: [...cited].sort((a, b) => a - b).slice(0, KNOWN_PRS_MAX) };
}
