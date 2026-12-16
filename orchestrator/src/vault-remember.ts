/**
 * Immediate vault write for the General: one new Markdown note in the inbox,
 * no approval card. Never overwrites, moves or deletes; never leaves the vault.
 * Every note is recorded as agent-written first, so a search reports it as
 * `agent` (unreviewed) and not as a person's.
 * When a project is known and its `60-Projekte/<Project>/00_INDEX.md` exists,
 * the note also gets a wikilink to that index in Timon's own marked block.
 */
import { existsSync } from 'node:fs';
import { VaultError, atomicWrite, recordAgentWrite, resolveVaultNote, scanForSecrets } from './vault.js';
import { isSafeProjectName, projectIndexWikilink, resolveProjectIndex } from './vault-project-index.js';
import { formatNoteLinksBlock } from './vault-note-links-block.js';

export const REMEMBER_DIR = '90-Inbox/TIMON';

const KINDS = new Set(['decision', 'approval', 'lesson', 'fact']);
const TAG_RE = /^[A-Za-z0-9_-]{1,40}$/;
const TITLE_MAX = 120;
const TEXT_MAX = 20_000;
const TAGS_MAX = 10;
const SLUG_MAX = 60;
const HEADER_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** The keys `buildBody` writes itself: an added field never replaces one of them. */
const OWN_KEYS = new Set(['created', 'kind', 'source', 'by', 'tags']);

/**
 * One more front matter field, added by Timon on its own account (a lesson's tier, its evidence,
 * the project it applies to). Never filled from a tool call: the model does not set it.
 */
export type NoteHeaderField = readonly [key: string, value: string | readonly string[]];

export interface RememberInput {
  title: unknown;
  text: unknown;
  tags?: unknown;
  /** 'decision' | 'approval' | 'lesson' | 'fact' (default 'fact') */
  kind?: unknown;
  /**
   * Optional project the note belongs to. When set and that project's index note
   * exists, a wikilink to it is added. Never invents a project or an index.
   */
  project?: unknown;
}

export interface RememberedNote {
  path: string;
  created: string;
  kind: string;
}

/** A note checked and laid out, with the path it will take, before anything is written. */
export interface PreparedNote extends RememberedNote {
  body: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** `YYYY-MM-DD-HHmm` in UTC, matching the ISO `created` stamp. */
function fileStamp(now: Date): string {
  return `${now.getUTCFullYear()}-${pad2(now.getUTCMonth() + 1)}-${pad2(now.getUTCDate())}-${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}`;
}

/** German letters spelled out, so a file name stays readable: "gepr(u-umlaut)ft" -> `geprueft`, not `gepr-ft`. */
const SPELLED_OUT: ReadonlyMap<number, string> = new Map([[0xe4, 'ae'], [0xf6, 'oe'], [0xfc, 'ue'], [0xdf, 'ss']]);

/**
 * Lowercase a-z0-9 and `-` only, max 60 chars; empty input becomes `note`. German umlauts and sharp s are
 * spelled out and other accents dropped (e acute -> `e`) before the rest becomes `-`.
 */
function slugFromTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[\u00e4\u00f6\u00fc\u00df]/g, (c) => SPELLED_OUT.get(c.charCodeAt(0)) ?? c)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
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

/** A value YAML reads back as the same string: quoted unless it is a plain word. */
function yamlText(value: string): string {
  if (/^[A-Za-z][\w.@+/-]*$/.test(value) && !/^(?:true|false|null|yes|no|on|off)$/i.test(value)) return value;
  return JSON.stringify(value);
}

function buildBody(opts: {
  created: string;
  kind: string;
  by: string | null;
  tags: string[];
  header: readonly NoteHeaderField[];
  title: string;
  text: string;
  /** Wikilink target to the project index when one exists; null skips the block. */
  indexLink: string | null;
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
  for (const [key, value] of opts.header) {
    if (typeof value === 'string') {
      lines.push(`${key}: ${yamlText(value)}`);
    } else if (value.length === 0) {
      lines.push(`${key}: []`);
    } else {
      lines.push(`${key}:`);
      for (const item of value) lines.push(`  - ${yamlText(item)}`);
    }
  }
  lines.push('---', '', `# ${opts.title}`, '', opts.text.endsWith('\n') ? opts.text.slice(0, -1) : opts.text, '');
  if (opts.indexLink) {
    lines.push(formatNoteLinksBlock(opts.indexLink).trimEnd(), '');
  }
  return lines.join('\n');
}

/**
 * Project name for a new note: explicit `project` on the input, else `gilt_fuer`
 * in the added header (lessons). Unsafe or empty names are ignored.
 */
function resolveRememberProject(input: RememberInput, header: readonly NoteHeaderField[]): string | null {
  if (typeof input.project === 'string' && isSafeProjectName(input.project)) return input.project.trim();
  for (const [key, value] of header) {
    if (key !== 'gilt_fuer' || typeof value !== 'string') continue;
    if (isSafeProjectName(value)) return value.trim();
  }
  return null;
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

/** The added fields, checked: a lowercase key that is not one of the note's own, one-line values. */
function parseHeader(header: readonly NoteHeaderField[]): NoteHeaderField[] {
  const seen = new Set<string>();
  const out: NoteHeaderField[] = [];
  for (const [key, value] of header) {
    if (!HEADER_KEY_RE.test(key) || OWN_KEYS.has(key) || seen.has(key)) {
      throw new VaultError('header_invalid', `the front matter field ${JSON.stringify(key)} cannot be added`);
    }
    seen.add(key);
    const values = typeof value === 'string' ? [value] : value;
    for (const item of values) {
      if (typeof item !== 'string' || item.length < 1 || item.length > 200 || /[\r\n]/.test(item)) {
        throw new VaultError('header_invalid', `the front matter field ${key} takes one-line values of 1 to 200 characters`);
      }
    }
    out.push([key, typeof value === 'string' ? value : [...value]]);
  }
  return out;
}

/**
 * Checks one note and lays it out, with the free path under `90-Inbox/TIMON/` it will take (on a
 * name clash `-2`, `-3`, …). Writes nothing: a caller that must survive a crash keeps the result
 * and hands it to `writePreparedNote`, once.
 */
export function prepareNote(
  root: string,
  input: RememberInput,
  by: string | null,
  now: Date = new Date(),
  header: readonly NoteHeaderField[] = [],
): PreparedNote {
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
  const added = parseHeader(header);

  const headerText = added.map(([, value]) => (typeof value === 'string' ? value : value.join('\n'))).join('\n');
  const secrets = scanForSecrets(`${title}${text}\n${headerText}`);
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

  const project = resolveRememberProject(input, added);
  let indexLink: string | null = null;
  if (project && resolveProjectIndex(root, project)) {
    indexLink = projectIndexWikilink(project);
  }
  const body = buildBody({ created, kind, by, tags, header: added, title, text, indexLink });
  return { path: rel, created, kind, body };
}

/** Writes a prepared note at its path. Never overwrites: a note that is there already is refused. */
export function writePreparedNote(root: string, note: Pick<PreparedNote, 'path' | 'body'>): void {
  const { abs } = resolveVaultNote(root, note.path);
  // Refuse to clobber if something appeared between the check and the write.
  if (existsSync(abs)) {
    throw new VaultError('path_invalid', 'a note with that name already exists; nothing was written');
  }
  // The record first: no person reviewed this text, whoever is named in `by`.
  recordAgentWrite(note.path, note.body);
  atomicWrite(abs, note.body);
}

/**
 * Creates one new note under `90-Inbox/TIMON/`. Never overwrites an existing
 * file; on a name clash appends `-2`, `-3`, ….
 */
export function rememberNote(root: string, input: RememberInput, by: string | null, now: Date = new Date()): RememberedNote {
  const note = prepareNote(root, input, by, now);
  writePreparedNote(root, note);
  return { path: note.path, created: note.created, kind: note.kind };
}
