/**
 * The vault map: folder counts, key notes by incoming wikilinks, one summary
 * line per note, and a cache that drops when Timon writes.
 * A throw-away folder only. No real vault is touched.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import '../tests/helpers/all-backends.js';
process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-vault-map-home-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { vaultMap, VAULT_MAP_BUDGET, VAULT_MAP_MAX_LIMIT } = await import('./vault-map.js');
const { VaultError } = await import('./vault.js');
const { rememberNote } = await import('./vault-remember.js');

function writeNote(root: string, rel: string, text: string): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

interface MapOverview {
  notes: number;
  truncated: boolean;
  omittedFolders: number;
  omittedNotes: number;
  folders: Array<{
    path: string;
    notes: number;
    children: Array<{ path: string; notes: number }>;
    keyNotes: Array<{ path: string; title: string; links: number }>;
  }>;
}

interface MapFolder {
  folder: string;
  notes: Array<{
    path: string;
    title: string;
    summary: string | null;
    date: string;
    trust: string;
    links: number;
  }>;
  subfolders: Array<{ path: string; notes: number }>;
  total: number;
  limit: number;
  offset: number;
}

function asOverview(value: unknown): MapOverview {
  assert.ok(value !== null && typeof value === 'object' && 'folders' in value, 'expected the overview');
  return value as MapOverview;
}

function asFolder(value: unknown): MapFolder {
  assert.ok(value !== null && typeof value === 'object' && 'subfolders' in value, 'expected a folder');
  return value as MapFolder;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'timon-vault-map-')));
writeNote(root, 'Alpha/hub.md', '---\ndate: 2024-01-01\n---\n# Hub\nThe note other notes point at.\n');
writeNote(root, 'Alpha/older.md', '---\ndate: 2020-01-01\n---\n# Older\nSee [[hub]].\n');
writeNote(root, 'Alpha/newer.md', '---\ndate: 2023-06-01\n---\n# Newer\nSee [[hub]] and [[older]].\n');
writeNote(root, 'Alpha/nested/deep.md', '---\ndate: 2022-02-02\n---\n# Deep\nSee [[Alpha/hub]].\n');
writeNote(root, 'Beta/one.md', '---\ndate: 2021-03-03\ndescription: A beta summary.\n---\n# One\nSee [[hub]].\n');
writeNote(root, 'Beta/sub/two.md', '---\ndate: 2024-08-08\n---\n# Two\nKurz: nested kurz line.\n');
writeNote(root, 'Sums/described.md', '---\ndate: 2024-05-05\ndescription: From the description field.\n---\n# D\nKurz: not this line.\nFirst sentence ignored.\n');
writeNote(root, 'Sums/kurz.md', '---\ndate: 2024-04-04\n---\n# K\nKurz: From the kurz line.\nThe first sentence is later.\n');
writeNote(root, 'Sums/sentence.md', '---\ndate: 2024-03-03\n---\n# S\n\nThis is the first sentence. This is the second.\n');
writeNote(root, 'Sums/secret.md', '---\ndate: 2024-02-02\ndescription: token ghp_abcdefghijklmnopqrstuvwxyz0123456789\n---\n# Secret\nA public sentence.\n');
writeNote(root, 'Sums/long.md', `---\ndate: 2024-01-01\ndescription: ${'word '.repeat(40).trim()}\n---\n# Long\n`);
writeNote(root, 'Sums/kurz-secret.md', '---\ndate: 2023-12-01\n---\n# KS\nKurz: password: hunter2hunter2\nA later sentence.\n');
writeNote(root, 'Plain/bare.md', '# Bare\n\nNo date here.\n');
writeNote(root, '.obsidian/hidden.md', '# Hidden\nobsidian-state-marker\n');
writeNote(root, 'backups/old.md', '# Old backup\nbackup-marker-text\n');
writeNote(root, '_searchable/mirror.md', '# Mirror\nmirror-marker-text\n');

const LISTED = ['date', 'links', 'path', 'summary', 'title', 'trust'];

test('the overview counts notes under each folder and ranks key notes by incoming links', () => {
  const map = asOverview(vaultMap(root));
  const json = JSON.stringify(map);
  console.log(`[vault-map] overview chars ${json.length} truncated ${map.truncated}`);
  assert.equal(map.notes, 13);
  assert.equal(map.truncated, false);
  assert.equal(map.omittedFolders, 0);
  assert.equal(map.omittedNotes, 0);
  assert.ok(json.length <= VAULT_MAP_BUDGET);
  assert.deepEqual(map.folders.map((folder) => folder.path), ['Sums', 'Alpha', 'Beta', 'Plain']);
  assert.deepEqual(map.folders.map((folder) => folder.notes), [6, 4, 2, 1]);
  const alpha = map.folders[1]!;
  assert.deepEqual(alpha.children, [{ path: 'Alpha/nested', notes: 1 }]);
  assert.deepEqual(alpha.keyNotes.map((note) => note.path), [
    'Alpha/hub.md', 'Alpha/older.md', 'Alpha/newer.md', 'Alpha/nested/deep.md',
  ]);
  assert.equal(alpha.keyNotes[0]!.links, 4);
  assert.equal(alpha.keyNotes[1]!.links, 1);
  assert.deepEqual(Object.keys(alpha.keyNotes[0]!).sort(), ['links', 'path', 'title']);
  assert.equal(json.includes('obsidian-state-marker'), false);
  assert.equal(json.includes('backup-marker-text'), false);
  assert.equal(json.includes('mirror-marker-text'), false);
  assert.equal(json.includes('This is the second'), false);
  assert.equal(map.folders.some((folder) => folder.path === '.obsidian' || folder.path === 'backups' || folder.path === '_searchable'), false);
});

test('a folder lists its own notes, summary rules and pages', () => {
  const sums = asFolder(vaultMap(root, { folder: 'Sums' }));
  assert.equal(sums.folder, 'Sums');
  assert.equal(sums.total, 6);
  assert.equal(sums.limit, 50);
  assert.equal(sums.offset, 0);
  assert.deepEqual(sums.subfolders, []);
  assert.deepEqual(sums.notes.map((note) => note.path), [
    'Sums/described.md', 'Sums/kurz.md', 'Sums/sentence.md', 'Sums/secret.md', 'Sums/long.md', 'Sums/kurz-secret.md',
  ]);
  const byPath = new Map(sums.notes.map((note) => [note.path, note]));
  assert.equal(byPath.get('Sums/described.md')?.summary, 'From the description field.');
  assert.equal(byPath.get('Sums/kurz.md')?.summary, 'From the kurz line.');
  assert.equal(byPath.get('Sums/sentence.md')?.summary, 'This is the first sentence.');
  assert.equal(byPath.get('Sums/secret.md')?.summary, null);
  assert.equal(byPath.get('Sums/kurz-secret.md')?.summary, null);
  const long = byPath.get('Sums/long.md');
  assert.ok(long?.summary);
  assert.ok(long.summary.length <= 140);
  assert.ok(long.summary.length >= 130);
  assert.equal(long.summary.includes('\n'), false);
  assert.equal(long.summary.startsWith('word'), true);
  for (const note of sums.notes) {
    assert.deepEqual(Object.keys(note).sort(), LISTED);
    assert.equal(note.trust, 'person');
  }
  assert.equal(JSON.stringify(sums).includes('ghp_'), false);
  assert.equal(JSON.stringify(sums).includes('hunter2'), false);

  const page = asFolder(vaultMap(root, { folder: 'Sums', limit: 2, offset: 2 }));
  assert.deepEqual(page.notes.map((note) => note.path), ['Sums/sentence.md', 'Sums/secret.md']);
  assert.equal(page.total, 6);
  assert.equal(page.limit, 2);
  assert.equal(page.offset, 2);
  const capped = asFolder(vaultMap(root, { folder: 'Sums', limit: 500 }));
  assert.equal(capped.limit, VAULT_MAP_MAX_LIMIT);
  assert.equal(capped.notes.length, 6);

  const alpha = asFolder(vaultMap(root, { folder: 'Alpha' }));
  assert.equal(alpha.total, 3);
  assert.deepEqual(alpha.notes.map((note) => [note.path, note.links, note.date]), [
    ['Alpha/hub.md', 4, '2024-01-01'],
    ['Alpha/older.md', 1, '2020-01-01'],
    ['Alpha/newer.md', 0, '2023-06-01'],
  ]);
  assert.deepEqual(alpha.subfolders, [{ path: 'Alpha/nested', notes: 1 }]);
  const plain = asFolder(vaultMap(root, { folder: 'Plain' }));
  assert.equal(plain.notes[0]?.date, new Date().toISOString().slice(0, 10));
  assert.equal(plain.notes[0]?.summary, 'No date here.');
});

test('a folder path cannot leave the vault, and case follows the platform', () => {
  for (const folder of ['../outside', 'Alpha/../../outside', '/etc/passwd', 'C:/Windows/note', 'C:\\Windows\\note']) {
    assert.throws(
      () => vaultMap(root, { folder }),
      (err: unknown) => err instanceof VaultError && err.code === 'path_outside_vault',
      folder,
    );
  }
  for (const folder of ['backups', '.obsidian', '_searchable', 'Alpha/backups']) {
    assert.throws(
      () => vaultMap(root, { folder }),
      (err: unknown) => err instanceof VaultError && err.code === 'path_protected',
      folder,
    );
  }
  assert.throws(
    () => vaultMap(root, { folder: 'No/Such' }),
    (err: unknown) => err instanceof VaultError && err.code === 'path_invalid',
  );
  if (process.platform === 'win32') {
    assert.equal(asFolder(vaultMap(root, { folder: 'sums' })).folder, 'Sums');
  } else {
    assert.throws(
      () => vaultMap(root, { folder: 'sums' }),
      (err: unknown) => err instanceof VaultError && err.code === 'path_invalid',
    );
  }
});

test('an outside edit stays cached and a note Timon writes shows up at once', () => {
  const cacheRoot = realpathSync(mkdtempSync(join(tmpdir(), 'timon-vault-map-cache-')));
  writeNote(cacheRoot, 'Keep/a.md', '# A\nAlready here.\n');
  assert.equal(asOverview(vaultMap(cacheRoot)).notes, 1);
  writeNote(cacheRoot, 'Keep/b.md', '# B\nWritten outside Timon.\n');
  assert.equal(asOverview(vaultMap(cacheRoot)).notes, 1, 'an outside edit waits for the next fingerprint check');
  const remembered = rememberNote(cacheRoot, { title: 'Fresh marker', text: 'fresh-marker arrived from timon' }, 'tester');
  const refreshed = asOverview(vaultMap(cacheRoot));
  assert.equal(refreshed.notes, 3);
  assert.ok(refreshed.folders.some((folder) => folder.path === '90-Inbox'));
  const inbox = asFolder(vaultMap(cacheRoot, { folder: '90-Inbox/TIMON' }));
  const note = inbox.notes.find((item) => item.path === remembered.path);
  assert.ok(note, remembered.path);
  assert.equal(note?.trust, 'agent');
  const kept = asFolder(vaultMap(cacheRoot, { folder: 'Keep' }));
  assert.ok(kept.notes.some((item) => item.path === 'Keep/b.md'));
});

test('a wide overview is cut to 8000 characters and keeps the fullest folder', () => {
  const wide = realpathSync(mkdtempSync(join(tmpdir(), 'timon-vault-map-size-')));
  for (let i = 0; i < 8; i++) writeNote(wide, `Kept/n-${i}.md`, `# Kept ${i}\nText.\n`);
  const title = 'T'.repeat(80);
  for (let i = 0; i < 180; i++) {
    const name = `tiny-${String(i).padStart(3, '0')}-${'x'.repeat(24)}`;
    writeNote(wide, `${name}/only.md`, `# ${title}\nOne note.\n`);
  }
  const map = asOverview(vaultMap(wide));
  const json = JSON.stringify(map);
  console.log(`[vault-map] capped overview chars ${json.length} truncated ${map.truncated} omittedFolders ${map.omittedFolders}`);
  assert.equal(map.truncated, true);
  assert.ok(json.length <= VAULT_MAP_BUDGET);
  assert.equal(map.folders[0]?.path, 'Kept');
  assert.ok(map.omittedFolders > 0);
  const shown = map.folders.reduce((sum, folder) => sum + folder.notes, 0);
  assert.equal(shown + map.omittedNotes, map.notes);
});

test('a cold map of 2500 notes finishes, and the next call reuses it', () => {
  const perf = realpathSync(mkdtempSync(join(tmpdir(), 'timon-vault-map-perf-')));
  for (let folder = 0; folder < 50; folder++) mkdirSync(join(perf, `box-${folder}`));
  for (let i = 0; i < 2500; i++) {
    writeFileSync(join(perf, `box-${i % 50}`, `n-${i}.md`), `# N ${i}\nA sentence about note ${i}. See [[n-0]].\n`);
  }
  const coldStart = performance.now();
  const coldMap = asOverview(vaultMap(perf));
  const cold = performance.now() - coldStart;
  const warmStart = performance.now();
  const warmMap = asOverview(vaultMap(perf));
  const warm = performance.now() - warmStart;
  console.log(`[vault-map] cold ${cold.toFixed(1)}ms warm ${warm.toFixed(1)}ms notes ${coldMap.notes} chars ${JSON.stringify(coldMap).length}`);
  assert.equal(coldMap.notes, 2500);
  assert.equal(warmMap.notes, 2500);
  assert.ok(JSON.stringify(coldMap).length <= VAULT_MAP_BUDGET);
  assert.ok(cold < 15_000, `cold ${cold.toFixed(1)}ms`);
  assert.ok(warm < 500, `warm ${warm.toFixed(1)}ms`);
});
