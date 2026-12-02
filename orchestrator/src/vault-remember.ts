/**
 * Immediate vault write for the General: one new Markdown note in the inbox,
 * no approval card. Never overwrites, moves or deletes; never leaves the vault.
 * Every note is recorded as agent-written first, so a search reports it as
 * `agent` (unreviewed) and not as a person's.
 */
import { existsSync } from 'node:fs';
import { VaultError, atomicWrite, recordAgentWrite, resolveVaultNote, scanForSecrets } from './vault.js';

export const REMEMBER_DIR = '90-Inbox/TIMON';

const KINDS = new Set(['decision', 'approval', 'lesson', 'fact']);
const TAG_RE = /^[A-Za-z0-9_-]{1,40}$/;
const TITLE_MAX = 120;
const TEXT_MAX = 20_000;
const TAGS_MAX = 10;
const SLUG_MAX = 60;

export interface RememberInput {
  title: unknown;
  text: unknown;
  tags?: unknown;
  /** 'decision' | 'approval' | 'lesson' | 'fact' (default 'fact') */
  kind?: unknown;
}

export interface RememberedNote {
  path: string;
  created: string;
  kind: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** `YYYY-MM-DD-HHmm` in UTC, matching the ISO `created` stamp. */
function fileStamp(now: Date): string {
  return `${now.getUTCFullYear()}-${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}-${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}`;
}

/** Lowercase a-z0-9 and `-` only, max 60 chars; empty input becomes `note`. */
function slugFromTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  return slug || 'note';
}

function yamlScalar(value: string | null): string {
  if (value === null) return 'null';
  if (/^[\w.@+/-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

function buildBody(opts: {
  created: string;
  kind: string;
  by: string | null;
  tags: string[];
  title: string;
  text: string;
}): string {
  const lines = [
    '---',
    `created: ${opts.created}`,
    `kind: ${opts.kind}`,
    'source: timon-general',
    `by: ${yamlScalar(opts.by)}`,
  ];
  if (opts.tags.length === 0) {
    lines.push('tags: []');
  } else {
    lines.push('tags:');
    for (const t of opts.tags) lines.push(`  - ${t}`);
  }
  lines.push('---', '', `# ${opts.title}`, '', opts.text.endsWith('\n') ? opts.text.slice(0, -1) : opts.text, '');
  return lines.join('\n');
}

function parseTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new VaultError('tags_invalid', 'tags must be an array of short strings');
  if (raw.length > TAGS_MAX) throw new VaultError('tags_invalid', `at most ${TAGS_MAX} tags`);
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t !== 'string' || !TAG_RE.test(t)) {
      throw new VaultError('tags_invalid', 'each tag must match [A-Za-z0-9_-]{1,40}');
    }
    out.push(t);
  }
  return out;
}

/**
 * Creates one new note under `90-Inbox/TIMON/`. Never overwrites an existing
 * file; on a name clash appends `-2`, `-3`, ….
 */
export function rememberNote(root: string, input: RememberInput, by: string | null, now: Date = new Date()): RememberedNote {
  if (typeof input.title !== 'string') throw new VaultError('title_invalid', 'title (1 to 120 characters) is required');
  const title = input.title.trim();
  if (title.length < 1 || title.length > TITLE_MAX) {
    throw new VaultError('title_invalid', `title must be 1 to ${TITLE_MAX} characters after trim`);
  }
  if (typeof input.text !== 'string') throw new VaultError('text_invalid', 'text (1 to 20000 characters) is required');
  const text = input.text;
  if (text.length < 1 || text.length > TEXT_MAX) {
    throw new VaultError('text_invalid', `text must be 1 to ${TEXT_MAX} characters`);
  }
  const kindRaw = input.kind === undefined || input.kind === null ? 'fact' : input.kind;
  if (typeof kindRaw !== 'string' || !KINDS.has(kindRaw)) {
    throw new VaultError('kind_invalid', 'kind must be decision, approval, lesson or fact');
  }
  const kind = kindRaw;
  const tags = parseTags(input.tags);

  const secrets = scanForSecrets(title + text);
  if (secrets.length) {
    throw new VaultError('secret', `the note contains what looks like a secret (${secrets.join(', ')}); nothing was written`);
  }

  const created = now.toISOString();
  const stamp = fileStamp(now);
  const slug = slugFromTitle(title);
  let rel = `${REMEMBER_DIR}/${stamp}-${slug}.md`; // portability: a vault-relative note path, '/' on every system; resolveVaultNote splits it
  let { abs } = resolveVaultNote(root, rel);
  if (existsSync(abs)) {
    let n = 2;
    for (;;) {
      rel = `${REMEMBER_DIR}/${stamp}-${slug}-${n}.md`; // portability: a vault-relative note path, '/' on every system; resolveVaultNote splits it
      ({ abs } = resolveVaultNote(root, rel));
      if (!existsSync(abs)) break;
      n += 1;
    }
  }

  const body = buildBody({ created, kind, by, tags, title, text });
  // Refuse to clobber if something appeared between the check and the write.
  if (existsSync(abs)) {
    throw new VaultError('path_invalid', 'a note with that name already exists; nothing was written');
  }
  // The record first: no person reviewed this text, whoever is named in `by`.
  recordAgentWrite(rel, body);
  atomicWrite(abs, body);
  return { path: rel, created, kind };
}
