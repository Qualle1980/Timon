/**
 * Evening pass that links orphan vault notes when there is a checkable reason.
 * Preview (default): same selection, writes nothing. Writing needs
 * `TIMON_WORKDAY_NOTE_LINKS=true`. No model calls, no network. Failures never
 * throw out of the step runner: the caller records them as a failed step detail.
 */
import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { VAULT_DIR } from './paths.js';
import { settingBool } from './settings.js';
import { atomicWrite, rewriteKeepingTrust } from './vault.js';
import { extractWikilinks, resolveWikilink } from './vault-graph.js';
import { VAULT_SKIP_DIRS, pathInsideOrSame } from './vault-root.js';
import {
  NOTE_LINKS_BLOCK_END,
  NOTE_LINKS_BLOCK_START,
  hasNoteLinksBlock,
  upsertNoteLinksBlock,
} from './vault-note-links-block.js';
import {
  PROJECT_INDEX_NAME,
  notePathForbidden,
  projectFromFrontMatter,
  projectFromNotePath,
  resolveProjectIndex,
  vaultRelOf,
} from './vault-project-index.js';

/** Setting that turns writing on; off (default) keeps the step as a preview. */
export const WORKDAY_NOTE_LINKS_SETTING = 'TIMON_WORKDAY_NOTE_LINKS';

/** Links per evening run, the rest wait for another night. Notes left alone do not count (Wrong: the same ones use up every night). */
export const NOTE_LINKS_NOTE_CAP = 80;

/** Stop scanning after this many Markdown files (linked or not). */
export const NOTE_LINKS_SCAN_CAP = 4_000;

export type NoteLinkAction = 'linked' | 'left_without_reason' | 'skipped';

export type NoteLinkItem = {
  path: string;
  action: NoteLinkAction;
  /** Wikilink that would be / was set; null when none. */
  link: string | null;
  reason: string;
};

export type NoteLinksReport = {
  preview: boolean;
  linked: number;
  leftWithoutReason: number;
  skipped: number;
  items: NoteLinkItem[];
  detail: string;
};

export type NoteRecord = {
  rel: string;
  abs: string;
  id: string;
  body: string;
  mtimeMs: number;
};

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function parseFrontMatter(content: string): { data: Record<string, string>; body: string } {
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n')) return { data: {}, body: content };
  const nl = content.startsWith('---\r\n') ? '\r\n' : '\n';
  const endMark = `${nl}---${nl}`;
  const end = content.indexOf(endMark, 4);
  if (end === -1) return { data: {}, body: content };
  const fm = content.slice(4, end);
  const body = content.slice(end + endMark.length);
  const data: Record<string, string> = {};
  for (const line of fm.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    data[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return { data, body };
}

/** The `tags` of the front matter, as `[a, b]` or as an indented list. */
function frontMatterTags(content: string): string[] {
  const fm = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)?.[1] ?? '';
  const raw = fm.match(/^tags:(.*(?:\r?\n[ \t]*- .*)*)/m)?.[1] ?? '';
  return raw.split(/[[\],\r\n]/).map((t) => t.replace(/^[\s"'#-]+|[\s"']+$/g, '')).filter(Boolean);
}

function listMarkdownNotes(root: string, scanCap: number): string[] {
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0 && out.length < scanCap) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (out.length >= scanCap) break;
      const name = e.name;
      if (name.startsWith('.') || name.startsWith('_') || VAULT_SKIP_DIRS.has(name)) continue;
      const abs = join(dir, name);
      if (e.isDirectory()) {
        // Refuse a junction that leaves the vault.
        try {
          const real = realpathSync(abs);
          if (!pathInsideOrSame(root, real)) continue;
        } catch {
          continue;
        }
        stack.push(abs);
        continue;
      }
      if (!e.isFile() || !/\.md$/i.test(name)) continue;
      const rel = vaultRelOf(root, abs);
      if (!rel || notePathForbidden(rel)) continue;
      out.push(rel);
    }
  }
  return out;
}

function loadNotes(root: string, rels: string[]): NoteRecord[] {
  const notes: NoteRecord[] = [];
  for (const rel of rels) {
    const abs = resolve(root, ...rel.split('/'));
    try {
      const real = realpathSync(abs);
      if (!pathInsideOrSame(root, real)) continue;
      const st = statSync(abs);
      if (!st.isFile()) continue;
      const body = readFileSync(abs, 'utf8');
      notes.push({
        rel,
        abs,
        id: rel.replace(/\.md$/i, '').replace(/\//g, sep),
        body,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      /* missing or unreadable: skip */
    }
  }
  return notes;
}

/** Build basename index and node set for wikilink resolution (same rules as the graph). */
function buildLinkIndex(notes: NoteRecord[]): {
  nodeMap: Map<string, { id: string }>;
  basenameIndex: Map<string, string[]>;
  linkedIds: Set<string>;
} {
  const nodeMap = new Map<string, { id: string }>();
  const basenameIndex = new Map<string, string[]>();
  for (const n of notes) {
    nodeMap.set(n.id, { id: n.id });
    const bn = n.rel.split('/').pop()!.replace(/\.md$/i, '');
    const list = basenameIndex.get(bn) ?? [];
    list.push(n.id);
    basenameIndex.set(bn, list);
  }
  const linkedIds = new Set<string>();
  for (const n of notes) {
    for (const target of extractWikilinks(n.body)) {
      const resolved = resolveWikilink(target, nodeMap as never, basenameIndex, n.id);
      if (!resolved) continue;
      linkedIds.add(n.id);
      linkedIds.add(resolved);
    }
  }
  return { nodeMap, basenameIndex, linkedIds };
}

/**
 * A checkable link target for one orphan note, or null when none.
 * Reasons: same project (path or front matter) with an existing index; or a
 * unique existing note named plainly in the text (`[[name]]` already counts
 * via the graph — here we also accept a bare `name.md` / `#issue` note basename).
 */
function selectLink(
  root: string,
  note: NoteRecord,
  basenameIndex: Map<string, string[]>,
): { link: string; reason: string } | null {
  const { data } = parseFrontMatter(note.body);
  const fromPath = projectFromNotePath(note.rel);
  const fromFm = projectFromFrontMatter(data);
  // The folder first; a folder that is no project of its own (a collection) leaves it to the claim.
  for (const [project, reason] of [[fromPath, 'same project folder'], [fromFm, 'project in front matter']] as const) {
    const index = project ? resolveProjectIndex(root, project) : null;
    if (!index) continue;
    // Never link the index to itself.
    if (note.rel === index.rel) return null;
    return { link: index.rel.replace(/\.md$/i, ''), reason };
  }

  // A tag that is a project's name. A project claimed in the front matter wins over it, also when that
  // project has no index (Wrong: a lesson of another project hangs on the one its tag mentions).
  if (!fromFm) {
    const tagged = new Map<string, string>();
    for (const tag of frontMatterTags(note.body)) {
      const index = resolveProjectIndex(root, tag);
      if (index && index.rel !== note.rel) tagged.set(index.rel, index.rel.replace(/\.md$/i, ''));
    }
    if (tagged.size === 1) return { link: [...tagged.values()][0]!, reason: 'project in the tags' };
  }

  // Named note: a unique basename that appears as `[[basename]]` already
  // resolved above; for orphans, look for an unambiguous `Name.md` mention.
  const named = [...note.body.matchAll(/\b([A-Za-z0-9][A-Za-z0-9._-]{1,80})\.md\b/g)];
  for (const match of named) {
    const base = match[1]!;
    const candidates = basenameIndex.get(base);
    if (!candidates || candidates.length !== 1) continue;
    const targetId = candidates[0]!;
    if (targetId === note.id) continue;
    const link = targetId.replace(/\\/g, '/');
    return { link, reason: 'named note file' };
  }

  // Issue-style note: `#123` when exactly one note is named `123` or says issue, ticket, pr or bug
  // before the number (Wrong: `#12` links to a note whose name ends with a date).
  const issue = note.body.match(/(?:^|[\s(])#(\d{1,6})(?:\b|$)/);
  if (issue) {
    const num = issue[1]!;
    const named = new RegExp(`^(?:(?:.*[-_ ])?(?:issue|ticket|pr|bug)[-_ ]?)?${num}$`, 'i');
    const hits: string[] = [];
    for (const [bn, ids] of basenameIndex) {
      if (named.test(bn)) {
        for (const id of ids) if (id !== note.id) hits.push(id);
      }
    }
    if (hits.length === 1) {
      return { link: hits[0]!.replace(/\\/g, '/'), reason: 'named issue' };
    }
  }

  return null;
}

function backupDir(): string {
  return join(VAULT_DIR, 'note-link-backups');
}

function saveOldContent(rel: string, body: string, at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-');
  const dest = join(backupDir(), stamp, ...rel.split('/'));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, body, 'utf8');
  return dest;
}

/** Apply one selected link; exported for the race test. */
export function applyLink(note: NoteRecord, link: string, write: boolean, at: Date): NoteLinkItem {
  if (hasNoteLinksBlock(note.body)) {
    // Idempotent: already has Timon's block.
    return { path: note.rel, action: 'skipped', link, reason: 'already has note-links block' };
  }
  const next = upsertNoteLinksBlock(note.body, link);
  if (next === null) {
    return { path: note.rel, action: 'skipped', link, reason: 'broken note-links markers' };
  }
  if (next === note.body) {
    return { path: note.rel, action: 'skipped', link, reason: 'no change' };
  }
  if (!write) {
    return { path: note.rel, action: 'linked', link, reason: 'preview' };
  }
  // Skip when the file changed since we read it.
  let nowBody: string;
  let nowMtime: number;
  try {
    nowMtime = statSync(note.abs).mtimeMs;
    nowBody = readFileSync(note.abs, 'utf8');
  } catch {
    return { path: note.rel, action: 'skipped', link, reason: 'note missing before write' };
  }
  if (nowMtime !== note.mtimeMs || sha(nowBody) !== sha(note.body)) {
    return { path: note.rel, action: 'skipped', link, reason: 'note changed meanwhile' };
  }
  saveOldContent(note.rel, note.body, at);
  try {
    rewriteKeepingTrust(note.rel, note.body, next, () => atomicWrite(note.abs, next, () => {
      const live = readFileSync(note.abs, 'utf8');
      if (sha(live) !== sha(note.body)) throw new Error('changed while writing');
    }));
  } catch {
    return { path: note.rel, action: 'skipped', link, reason: 'note changed or could not be written' };
  }
  return { path: note.rel, action: 'linked', link, reason: 'written' };
}

export type NoteLinksOpts = {
  root: string;
  /** When true, write; when false, preview only. Default follows the setting. */
  write?: boolean;
  noteCap?: number;
  scanCap?: number;
  now?: Date;
  /** Soft deadline: stop starting new notes after this epoch ms. */
  deadlineMs?: number;
};

/**
 * Preview or apply note links for orphan notes under `root`.
 * Never deletes or moves a note; never follows a junction out of the vault.
 */
export function runNoteLinks(opts: NoteLinksOpts): NoteLinksReport {
  const write = opts.write ?? settingBool(WORKDAY_NOTE_LINKS_SETTING);
  const noteCap = opts.noteCap ?? NOTE_LINKS_NOTE_CAP;
  const scanCap = opts.scanCap ?? NOTE_LINKS_SCAN_CAP;
  const at = opts.now ?? new Date();
  const deadline = opts.deadlineMs ?? Number.POSITIVE_INFINITY;

  if (!opts.root || !existsSync(opts.root)) {
    return {
      preview: !write,
      linked: 0,
      leftWithoutReason: 0,
      skipped: 0,
      items: [],
      detail: 'vault missing; nothing to link',
    };
  }

  let rootReal: string;
  try {
    rootReal = realpathSync(opts.root);
  } catch {
    return {
      preview: !write,
      linked: 0,
      leftWithoutReason: 0,
      skipped: 0,
      items: [],
      detail: 'vault unreadable; nothing to link',
    };
  }

  const rels = listMarkdownNotes(rootReal, scanCap);
  const notes = loadNotes(rootReal, rels);
  const { basenameIndex, linkedIds } = buildLinkIndex(notes);

  const items: NoteLinkItem[] = [];
  let linked = 0;
  let leftWithoutReason = 0;
  let skipped = 0;

  for (const note of notes) {
    if (Date.now() >= deadline) break;
    if (linkedIds.has(note.id)) continue;
    // The project index is a hub, not something this pass links further.
    const baseName = note.rel.split('/').pop() ?? '';
    if (baseName.toLowerCase() === PROJECT_INDEX_NAME.toLowerCase()) continue;
    if (linked >= noteCap) break;

    // Broken markers: leave the person's text alone.
    if (
      (note.body.includes(NOTE_LINKS_BLOCK_START) && !note.body.includes(NOTE_LINKS_BLOCK_END))
      || (!note.body.includes(NOTE_LINKS_BLOCK_START) && note.body.includes(NOTE_LINKS_BLOCK_END))
    ) {
      skipped += 1;
      items.push({ path: note.rel, action: 'skipped', link: null, reason: 'broken note-links markers' });
      continue;
    }

    const choice = selectLink(rootReal, note, basenameIndex);
    if (!choice) {
      leftWithoutReason += 1;
      items.push({ path: note.rel, action: 'left_without_reason', link: null, reason: 'no checkable reason' });
      continue;
    }

    const item = applyLink(note, choice.link, write, at);
    // Preview reports "linked" for would-write; refine reason from selection.
    if (item.action === 'linked' && !write) {
      item.reason = choice.reason;
    } else if (item.action === 'linked' && write) {
      item.reason = choice.reason;
    }
    items.push(item);
    if (item.action === 'linked') linked += 1;
    else if (item.action === 'skipped') skipped += 1;
    else leftWithoutReason += 1;
  }

  const mode = write ? 'wrote' : 'preview';
  const detail = `${mode}: linked ${linked}, left without a reason ${leftWithoutReason}, skipped ${skipped}`;
  return { preview: !write, linked, leftWithoutReason, skipped, items, detail };
}

/** True when writing is enabled in settings. */
export function noteLinksWriteEnabled(): boolean {
  return settingBool(WORKDAY_NOTE_LINKS_SETTING);
}
