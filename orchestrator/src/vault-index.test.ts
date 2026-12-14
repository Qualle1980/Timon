/**
 * Vault index: rebuildable SQLite file, size and mtime sync, no trust stored.
 * Temporary home and a handful of fake notes. Nothing here touches a real vault.
 */
import assert from 'node:assert/strict';
import {
  type Dirent,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';

import { foldText } from './vault-note-meta.js';
import {
  type VaultIndex,
  VAULT_INDEX_SCHEMA,
  VaultIndexError,
  openVaultIndex,
  vaultIndexFile,
  walkVaultNotes,
  walkVaultNotesAsync,
} from './vault-index.js';

const HOME = mkdtempSync(join(tmpdir(), 'timon-vault-index-'));
process.env.TIMON_HOME = HOME;

const SKIP = new Set([
  '.obsidian', '.git', '.trash', 'node_modules',
  'backups', 'wiki-backups', '_pilot-backup', '_searchable', '_sources',
]);

function rootDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'timon-vault-root-')));
}

function writeNote(root: string, rel: string, text: string): string {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
}

function openAt(root: string, extra: Partial<Parameters<typeof openVaultIndex>[0]> = {}): VaultIndex {
  return openVaultIndex({
    root,
    file: vaultIndexFile(join(HOME, 'vault'), root),
    skipDirs: SKIP,
    ...extra,
  });
}

function termsOf(query: string): string[][] {
  return query.split(/\s+/).filter((word) => word.length > 0).map((word) => [foldText(word)]);
}

function pathsOf(index: VaultIndex, query: string): string[] {
  return index.query({ terms: termsOf(query), limit: 20 }).map((hit) => hit.rel);
}

test('a deleted index gives the same hits', async () => {
  const root = rootDir();
  writeNote(root, 'a.md', '# Alpha\ncopper\n');
  writeNote(root, 'b.md', '# Beta\ncopper\n');
  writeNote(root, 'code.md', '# Code\nSee aktenzeichen-7741 in the log.\n');
  const file = vaultIndexFile(join(HOME, 'vault'), root);
  const first = openAt(root);
  await first.warm();
  const before = pathsOf(first, 'copper');
  const phrase = first.query({ terms: termsOf('aktenzeichen-7741'), limit: 5 });
  assert.deepEqual(phrase.map((hit) => hit.rel), ['code.md']);
  assert.equal(phrase[0]?.stage, 'all-terms');
  const inside = first.query({ terms: termsOf('zeichen'), limit: 5 });
  assert.equal(inside[0]?.rel, 'code.md');
  assert.equal(inside[0]?.stage, 'substring');
  first.close();
  rmSync(file, { force: true });
  rmSync(`${file}-wal`, { force: true });
  rmSync(`${file}-shm`, { force: true });
  const second = openAt(root);
  second.sync({ force: true });
  assert.deepEqual(pathsOf(second, 'copper'), before);
  assert.deepEqual(before, ['a.md', 'b.md']);
  second.close();
});

test('a changed note is re-read on size or mtime change', () => {
  const root = rootDir();
  const abs = writeNote(root, 'note.md', '# Note\ncopper alpha\n');
  const index = openAt(root);
  index.sync({ force: true });
  assert.deepEqual(pathsOf(index, 'alpha'), ['note.md']);
  writeFileSync(abs, '# Note\ncopper beta and more\n');
  index.sync({ force: true });
  assert.deepEqual(pathsOf(index, 'alpha'), []);
  assert.deepEqual(pathsOf(index, 'beta'), ['note.md']);
  index.close();
});

test('an edit within the same timestamp is still seen', () => {
  const root = rootDir();
  const abs = writeNote(root, 'note.md', 'copper one\n');
  const index = openAt(root);
  index.sync({ force: true });
  const stamp = statSync(abs);
  assert.equal(Buffer.byteLength('copper one\n'), Buffer.byteLength('copper two\n'));
  writeFileSync(abs, 'copper two\n');
  utimesSync(abs, stamp.atime, stamp.mtime);
  index.sync({ force: true });
  assert.deepEqual(pathsOf(index, 'two'), ['note.md']);
  assert.deepEqual(pathsOf(index, 'one'), []);
  index.close();
});

test('a deleted note is gone from the next search', () => {
  let clock = Date.now();
  const now = (): number => clock;
  const synced = rootDir();
  writeNote(synced, 'gone.md', '# Gone\ncopper\n');
  const withSync = openAt(synced, { now });
  withSync.sync({ force: true });
  rmSync(join(synced, 'gone.md'));
  clock += 3_000;
  withSync.sync();
  assert.deepEqual(pathsOf(withSync, 'copper'), []);
  withSync.close();

  clock = Date.now();
  const held = rootDir();
  writeNote(held, 'held.md', '# Held\ncopper\n');
  const within = openAt(held, { now });
  within.sync({ force: true });
  rmSync(join(held, 'held.md'));
  clock += 500;
  const skipped = within.sync();
  assert.equal(skipped.scanned, 0);
  assert.equal(within.refresh('held.md'), null);
  assert.deepEqual(pathsOf(within, 'copper'), []);
  within.close();
});

test('an unreadable folder keeps its rows, a missing root empties nothing', () => {
  let clock = Date.now();
  const now = (): number => clock;
  const missing = rootDir();
  writeNote(missing, 'keep/a.md', '# Keep\ncopper\n');
  const kept = openAt(missing, { now });
  kept.sync({ force: true });
  const away = `${missing}-away`;
  renameSync(missing, away);
  try {
    assert.throws(() => kept.sync({ force: true }), (err: unknown) => err instanceof VaultIndexError && err.code === 'root_missing');
    assert.deepEqual(pathsOf(kept, 'copper'), ['keep/a.md']);
  } finally {
    renameSync(away, missing);
    kept.close();
  }

  const root = rootDir();
  writeNote(root, 'locked/a.md', '# Locked\ncopper locked\n');
  writeNote(root, 'open/b.md', '# Open\ncopper open\n');
  const first = openAt(root, { now });
  first.sync({ force: true });
  assert.equal(first.status().notes, 2);
  first.close();
  rmSync(join(root, 'open', 'b.md'));
  const listDir = (dir: string): Dirent[] => {
    if (basename(dir) === 'locked') {
      const err = new Error('denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    }
    return readdirSync(dir, { withFileTypes: true });
  };
  const second = openAt(root, { now, listDir });
  clock += 3_000;
  const report = second.sync();
  assert.equal(report.complete, false);
  assert.deepEqual(pathsOf(second, 'copper').sort(), ['locked/a.md']);
  assert.equal(second.status().notes, 1);
  second.close();
});

test('a crash during rebuild leaves a usable index', () => {
  const root = rootDir();
  writeNote(root, 'note.md', '# Note\ncopper\n');
  const file = vaultIndexFile(join(HOME, 'vault'), root);
  const first = openAt(root);
  first.sync({ force: true });
  first.close();
  writeFileSync(file, 'not a database');
  writeFileSync(`${file}.build-99`, 'leftover');
  const again = openAt(root);
  assert.equal(existsBuild(file), false);
  assert.deepEqual(pathsOf(again, 'copper'), ['note.md']);
  again.close();
});

function existsBuild(file: string): boolean {
  try {
    return readdirSync(dirname(file)).some((name) => name.startsWith(`${basename(file)}.build-`));
  } catch {
    return false;
  }
}

test('backup copies and raw mirrors are never indexed', () => {
  const root = rootDir();
  const note = '# Port decision\nThe quokka service listens on 8123.\n';
  for (const rel of [
    '60-Projekte/quokka.md',
    'backups/2026-11-30/60-Projekte/quokka.md',
    'wiki-backups/quokka.md',
    '_pilot-backup/quokka.md',
    '_searchable/quokka.md',
    '_sources/quokka.md',
    'General/backups/quokka.md',
  ]) writeNote(root, rel, note);
  const index = openAt(root);
  index.sync({ force: true });
  assert.deepEqual(pathsOf(index, 'quokka 8123'), ['60-Projekte/quokka.md']);
  assert.equal(index.status().notes, 1);
  index.close();
});

test('symlinks are not followed and no row leaves the root', (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'timon-vault-outside-'));
  writeFileSync(join(outside, 'secret.md'), '# Secret\noutside-token-unique\n');
  const root = rootDir();
  writeNote(root, 'inside.md', '# Inside\ninside-token-unique\n');
  try {
    symlinkSync(outside, join(root, 'linked'), 'junction');
  } catch {
    t.skip('cannot create a directory link here');
    return;
  }
  try { symlinkSync(join(outside, 'secret.md'), join(root, 'secret.md'), 'file'); } catch { /* a file link needs extra rights; the directory link is the case that matters */ }
  const index = openAt(root);
  index.sync({ force: true });
  assert.equal(index.status().notes, 1);
  assert.deepEqual(pathsOf(index, 'outside-token-unique'), []);
  assert.deepEqual(pathsOf(index, 'inside-token-unique'), ['inside.md']);
  index.close();
});

test('the note cap is deterministic and reported', () => {
  const root = rootDir();
  for (let i = 0; i < 8; i++) writeNote(root, `n${i}.md`, `# N${i}\ncopper\n`);
  const index = openAt(root, { noteCap: 5 });
  const report = index.sync({ force: true });
  assert.equal(report.capped, true);
  assert.equal(index.status().capped, true);
  assert.equal(index.status().notes, 5);
  assert.deepEqual(pathsOf(index, 'copper'), ['n0.md', 'n1.md', 'n2.md', 'n3.md', 'n4.md']);
  index.close();
  const again = openAt(root, { noteCap: 5 });
  again.sync({ force: true });
  assert.deepEqual(pathsOf(again, 'copper'), ['n0.md', 'n1.md', 'n2.md', 'n3.md', 'n4.md']);
  again.close();
});

test('a schema, fold or root change rebuilds', () => {
  const cases: Array<{ key: string; value: string }> = [
    { key: 'schema', value: '0' },
    { key: 'fold_version', value: '0' },
    { key: 'root', value: 'somewhere-else' },
  ];
  for (const change of cases) {
    const root = rootDir();
    writeNote(root, 'note.md', '# Note\ncopper\n');
    const file = vaultIndexFile(join(HOME, 'vault'), root);
    const first = openAt(root);
    first.sync({ force: true });
    first.close();
    const raw = new Database(file);
    const updated = raw.prepare('UPDATE meta SET value = ? WHERE key = ?').run(change.value, change.key);
    raw.close();
    assert.equal(updated.changes, 1, change.key);
    const again = openAt(root);
    assert.deepEqual(pathsOf(again, 'copper'), ['note.md']);
    const check = new Database(file);
    const value = check.prepare('SELECT value FROM meta WHERE key = ?').pluck().get(change.key);
    check.close();
    again.close();
    if (change.key === 'root') assert.equal(value, root);
    else if (change.key === 'schema') assert.equal(value, String(VAULT_INDEX_SCHEMA));
    else assert.equal(value, '1');
  }

  const root = rootDir();
  writeNote(root, 'note.md', '# Note\ncopper\n');
  const first = openAt(root);
  first.sync({ force: true });
  first.close();
  const widened = openAt(root, { skipDirs: new Set([...SKIP, 'extra-skip']) });
  assert.deepEqual(pathsOf(widened, 'copper'), ['note.md']);
  widened.close();
});

test('vocabulary lists document frequency and reloads after a change', () => {
  const root = rootDir();
  writeNote(root, 'a.md', '# A\ncopper\n');
  writeNote(root, 'b.md', '# B\ncopper zinc\n');
  const index = openAt(root);
  index.sync({ force: true });
  const first = index.vocabulary();
  const copper = first.find((term) => term.term === 'copper');
  const zinc = first.find((term) => term.term === 'zinc');
  assert.ok(copper);
  assert.equal(copper.doc, 2);
  assert.equal(zinc?.doc, 1);
  assert.equal(index.vocabulary(), first);
  const same = index.sync({ force: true });
  assert.equal(same.added + same.updated + same.removed, 0);
  assert.equal(index.vocabulary(), first);
  writeNote(root, 'c.md', '# C\nzephyrstone\n');
  index.sync({ force: true });
  const next = index.vocabulary();
  assert.notEqual(next, first);
  assert.equal(next.some((term) => term.term === 'zephyrstone'), true);
  assert.equal(next.some((term) => term.term === 'copper'), true);
  index.close();
  const file = vaultIndexFile(join(HOME, 'vault'), root);
  const db = new Database(file, { readonly: true });
  try {
    const schema = db.prepare("SELECT value FROM meta WHERE key = 'schema'").pluck().get();
    const vocab = db.prepare("SELECT name FROM sqlite_master WHERE name = 'notes_vocab'").get();
    assert.equal(schema, String(VAULT_INDEX_SCHEMA));
    assert.ok(vocab);
  } finally {
    db.close();
  }
});

test('note links follow the note that writes them and drop when the target is renamed', () => {
  const root = rootDir();
  writeNote(root, 'a/Dup.md', '# A\n');
  writeNote(root, 'b/Dup.md', '# B\n');
  const from = writeNote(root, 'src.md', [
    '# Source',
    'markerone',
    '[[Target]]',
    '[[Dup]]',
    '[[Missing]]',
    '[[src]]',
    '[[a/Dup]]',
    '```',
    '[[Hidden]]',
    '```',
    '',
  ].join('\n'));
  writeNote(root, 'Target.md', '# Target\notherwords\n');
  writeNote(root, 'back.md', '# Back\n[[src]]\n');
  const index = openAt(root);
  index.sync({ force: true });
  const stats = index.linkStats();
  assert.equal(stats.unresolved, 2);
  assert.equal(stats.links, 3);
  const names = index.neighborsOf(['src.md']).map((row) => row.rel).sort();
  assert.deepEqual(names, ['Target.md', 'a/Dup.md', 'back.md']);
  const file = vaultIndexFile(join(HOME, 'vault'), root);
  const db = new Database(file, { readonly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'note_links'").get();
    const fromIdx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'note_links_from'").get();
    const toIdx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'note_links_to'").get();
    assert.ok(tables);
    assert.ok(fromIdx);
    assert.ok(toIdx);
  } finally {
    db.close();
  }

  writeFileSync(from, '# Source\nmarkerone\nNo outward link.\n');
  index.sync({ force: true });
  assert.deepEqual(index.neighborsOf(['src.md']).map((row) => row.rel), ['back.md']);

  writeFileSync(from, '# Source\nmarkerone\n[[Target]]\n');
  index.sync({ force: true });
  assert.equal(index.neighborsOf(['src.md']).some((row) => row.rel === 'Target.md'), true);
  renameSync(join(root, 'Target.md'), join(root, 'Renamed.md'));
  index.sync({ force: true });
  const after = index.neighborsOf(['src.md']).map((row) => row.rel);
  assert.equal(after.includes('Target.md'), false);
  assert.equal(after.includes('Renamed.md'), false);
  assert.ok(index.linkStats().unresolved >= 1);
  console.log(`unresolved after rename: ${index.linkStats().unresolved}`);
  index.close();
});

test('the async walk returns what the sync walk returns (wrong: the background walk indexes other notes than the full one)', async (t) => {
  const root = rootDir();
  for (let i = 0; i < 12; i++) writeNote(root, `b/n${String(i).padStart(2, '0')}.md`, `# N${i}\ncopper\n`);
  writeNote(root, 'a/first.md', '# First\ncopper\n');
  writeNote(root, 'a/large.md', `# Large\n${'x'.repeat(400)}\n`);
  writeNote(root, 'a/not-a-note.txt', 'copper\n');
  writeNote(root, 'backups/copy.md', '# Copy\ncopper\n');
  writeNote(root, 'General/backups/copy.md', '# Copy\ncopper\n');
  writeNote(root, 'locked/hidden.md', '# Hidden\ncopper\n');
  const outside = mkdtempSync(join(tmpdir(), 'timon-vault-outside-'));
  writeFileSync(join(outside, 'secret.md'), '# Secret\n');
  let linked = true;
  try { symlinkSync(outside, join(root, 'linked'), 'junction'); } catch { linked = false; }
  const listDir = (dir: string): Dirent[] => {
    if (basename(dir) === 'locked') {
      const err = new Error('denied') as NodeJS.ErrnoException;
      err.code = 'EACCES';
      throw err;
    }
    return readdirSync(dir, { withFileTypes: true });
  };
  for (const maxNotes of [100, 7]) {
    const opts = { skipDirs: SKIP, maxNotes, maxNoteBytes: 200, listDir };
    const sync = walkVaultNotes(root, opts);
    const async = await walkVaultNotesAsync(root, opts);
    assert.deepEqual(async, sync, `cap ${maxNotes}`);
    assert.equal(sync.skippedLarge, 1);
    assert.deepEqual(sync.unreadable, maxNotes === 100 ? ['locked'] : []);
    assert.equal(sync.capped, maxNotes === 7);
    assert.equal(sync.files.some((file) => file.rel.includes('backups') || file.rel.startsWith('linked')), false);
  }
  const plain = await walkVaultNotesAsync(root, { skipDirs: SKIP, maxNotes: 100, maxNoteBytes: 1_000_000 });
  assert.deepEqual(plain.files.map((file) => file.rel), walkVaultNotes(root, { skipDirs: SKIP, maxNotes: 100, maxNoteBytes: 1_000_000 }).files.map((file) => file.rel));
  assert.equal(plain.files.length, 15);
  const gone = await walkVaultNotesAsync(join(root, 'nowhere'), { skipDirs: SKIP, maxNotes: 100, maxNoteBytes: 200 });
  assert.equal(gone.rootMissing, true);
  if (!linked) t.diagnostic('no directory link here: the symlink rule was not exercised');
});

test('a warm-up of a few hundred notes lets the event loop run (wrong: the vault walk holds the daemon thread)', async () => {
  const root = rootDir();
  for (let i = 0; i < 300; i++) writeNote(root, `d${i % 10}/n${i}.md`, `# N${i}\ncopper ${i}\n`);
  const index = openAt(root);
  let ticks = 0;
  let done = false;
  const tick = (): void => {
    if (done) return;
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);
  try {
    const report = await index.warm();
    done = true;
    assert.equal(report.added, 300);
    assert.equal(index.status().notes, 300);
    // One tick per slice at least: the walk, the reads and the row writes each yield.
    assert.ok(ticks >= 10, `event loop turns during the warm-up: ${ticks}`);
  } finally {
    done = true;
    index.close();
  }
});

test('one background sync at a time, and a note refreshed meanwhile stays (wrong: a second search starts a second walk, or the walk drops the note just written)', async () => {
  let clock = 9_000_000;
  const root = rootDir();
  for (let i = 0; i < 80; i++) writeNote(root, `n${i}.md`, `# N${i}\ncopper\n`);
  let listings = 0;
  const listDir = (dir: string): Dirent[] => {
    if (dir === root) listings += 1;
    return readdirSync(dir, { withFileTypes: true });
  };
  const index = openAt(root, { now: () => clock, listDir });
  try {
    index.sync({ force: true });
    listings = 0;
    clock += 60_000;
    const first = index.syncAsync({ gapMs: 1_000 });
    const second = index.syncAsync({ gapMs: 1_000 });
    assert.equal(second, first, 'the second caller shares the running sync');
    assert.equal(listings, 0, 'nothing was listed before the caller got its promise back');
    // Written after the walk listed the root, and indexed directly the way a search does.
    while (listings === 0) await new Promise<void>((done) => { setImmediate(done); });
    writeNote(root, 'zz-written.md', '# Written\nfreshlywritten\n');
    index.refresh('zz-written.md');
    await first;
    assert.equal(listings, 1);
    assert.deepEqual(pathsOf(index, 'freshlywritten'), ['zz-written.md']);
    assert.equal(index.status().notes, 81);
  } finally {
    index.close();
  }
});
