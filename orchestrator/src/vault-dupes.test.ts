/**
 * Duplicate candidates over a throw-away vault. Nothing here reads a real
 * vault or the real Timon home.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

const HOME = mkdtempSync(join(tmpdir(), 'timon-vault-dupes-home-'));
process.env.TIMON_HOME = HOME;

const {
  findVaultDuplicates,
  VAULT_DUPES_ALL_PAIRS_MAX,
  VAULT_DUPES_CONTAINMENT,
  VAULT_DUPES_MAX_NOTE_BYTES,
  VAULT_DUPES_MIN_SHINGLES,
  VAULT_DUPES_NEAR_JACCARD,
  VAULT_DUPES_NOTE_CAP,
  VAULT_DUPES_WEAK_JACCARD,
} = await import('./vault-dupes.js');

function rootDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'timon-vault-dupes-')));
}

function writeNote(root: string, rel: string, text: string): string {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
  return abs;
}

/** Letter tokens only, so a fixture does not look like a version number. */
function token(i: number): string {
  let n = i;
  let s = '';
  do {
    s = String.fromCharCode(97 + (n % 26)) + s;
    n = Math.floor(n / 26);
  } while (n > 0);
  return `w${s}`;
}

function sequence(start: number, count: number): string {
  const words: string[] = [];
  for (let i = 0; i < count; i += 1) words.push(token(start + i));
  return words.join(' ');
}

function matter(title: string, tags: string[], body: string): string {
  const tagLine = tags.length === 0 ? '' : `tags: [${tags.join(', ')}]\n`;
  return `---\ntitle: ${title}\n${tagLine}---\n${body}\n`;
}

function kinds(root: string, opts?: { allPairs?: boolean; maxNotes?: number; maxNoteBytes?: number }) {
  return findVaultDuplicates(root, opts);
}

test('thresholds and caps are the agreed starting values', () => {
  assert.equal(VAULT_DUPES_NEAR_JACCARD, 0.8);
  assert.equal(VAULT_DUPES_WEAK_JACCARD, 0.55);
  assert.equal(VAULT_DUPES_CONTAINMENT, 0.9);
  assert.equal(VAULT_DUPES_MIN_SHINGLES, 12);
  assert.equal(VAULT_DUPES_ALL_PAIRS_MAX, 2_000);
  assert.equal(VAULT_DUPES_NOTE_CAP, 20_000);
  assert.equal(VAULT_DUPES_MAX_NOTE_BYTES, 1_000_000);
});

test('an exact copy is one exact pair and the byte hash is reported', () => {
  const root = rootDir();
  const text = '# Same\nHello vault.\n';
  writeNote(root, 'a.md', text);
  writeNote(root, 'b.md', text);
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  const hash = createHash('sha256').update(text).digest('hex');
  assert.equal(pair.kind, 'exact');
  assert.deepEqual([pair.a, pair.b], ['a.md', 'b.md']);
  assert.equal(pair.hashA, hash);
  assert.equal(pair.hashB, hash);
  assert.equal(pair.jaccard, null);
  assert.equal(pair.contained, null);
  assert.ok(pair.reasons.includes('same-folder'));
});

test('whitespace, line endings and front matter leave a normalized pair', () => {
  const root = rootDir();
  writeNote(root, 'space/a.md', 'alpha   beta\r\n\r\ngamma\n');
  writeNote(root, 'space/b.md', 'alpha beta\ngamma\n');
  writeNote(root, 'meta/a.md', matter('First title', ['one'], 'delta epsilon zeta eta'));
  writeNote(root, 'meta/b.md', matter('Second title', ['two'], 'delta epsilon zeta eta'));
  const scan = kinds(root);
  assert.deepEqual(scan.candidates.map((pair) => pair.kind), ['normalized', 'normalized']);
  assert.deepEqual(scan.candidates.map((pair) => [pair.a, pair.b]), [
    ['meta/a.md', 'meta/b.md'],
    ['space/a.md', 'space/b.md'],
  ]);
  for (const pair of scan.candidates) assert.notEqual(pair.hashA, pair.hashB);
});

test('one changed sentence is a near pair at the strong threshold', () => {
  const root = rootDir();
  const shared = sequence(0, 100);
  const tailA = sequence(1_000, 4);
  const tailB = sequence(2_000, 4);
  writeNote(root, 'a.md', matter('Same title', [], `${shared} ${tailA}`));
  writeNote(root, 'b.md', matter('Same title', [], `${shared} ${tailB}`));
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  assert.equal(pair.kind, 'near');
  assert.ok(pair.jaccard !== null && pair.jaccard >= 0.8);
  assert.ok(pair.reasons.includes('same-title'));
  assert.equal(pair.reasons.includes('differs-negation'), false);
  assert.equal(pair.reasons.includes('differs-number'), false);
});

test('a negation that is the only change is reported and not removed', () => {
  const root = rootDir();
  const before = sequence(0, 40);
  const after = sequence(100, 40);
  writeNote(root, 'a.md', matter('Rule', [], `${before} ist erlaubt ${after}`));
  writeNote(root, 'b.md', matter('Rule', [], `${before} ist nicht erlaubt ${after}`));
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  assert.equal(pair.kind, 'near');
  assert.ok(pair.jaccard !== null && pair.jaccard >= 0.8);
  assert.ok(pair.reasons.includes('differs-negation'));
  assert.equal(pair.reasons.includes('differs-number'), false);
});

test('a version number that is the only change is reported and not removed', () => {
  const root = rootDir();
  const before = sequence(0, 40);
  const after = sequence(100, 40);
  writeNote(root, 'a.md', matter('Release', [], `${before} Version 4.6 ${after}`));
  writeNote(root, 'b.md', matter('Release', [], `${before} Version 4.7 ${after}`));
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  assert.equal(pair.kind, 'near');
  assert.ok(pair.jaccard !== null && pair.jaccard >= 0.8);
  assert.ok(pair.reasons.includes('differs-number'));
  assert.equal(pair.reasons.includes('differs-negation'), false);
});

test('a shorter note inside a longer one is contained in that direction', () => {
  const root = rootDir();
  const part = sequence(0, 40);
  const rest = sequence(40, 80);
  writeNote(root, 'full.md', matter('Full', [], `${part} ${rest}`));
  writeNote(root, 'part.md', matter('Part', [], part));
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  assert.equal(pair.kind, 'contained');
  assert.deepEqual([pair.a, pair.b], ['full.md', 'part.md']);
  assert.equal(pair.contained, 'part.md');
  assert.ok(pair.containment !== null && pair.containment >= 0.9);
  assert.ok(pair.jaccard !== null && pair.jaccard < 0.55);
});

test('similar short notes are not a near pair', () => {
  const root = rootDir();
  writeNote(root, 'a.md', sequence(0, 8));
  writeNote(root, 'b.md', `${sequence(0, 7)} ${token(99)}`);
  const scan = kinds(root);
  assert.deepEqual(scan.candidates, []);
  const full = kinds(root, { allPairs: true });
  assert.deepEqual(full.candidates, []);
});

test('the same template with different detail is not a pair', () => {
  const root = rootDir();
  const head = sequence(0, 30);
  writeNote(root, 'a.md', matter('Weekly status', ['status'], `${head} ${sequence(1_000, 80)}`));
  writeNote(root, 'b.md', matter('Weekly status', ['status'], `${head} ${sequence(2_000, 80)}`));
  assert.deepEqual(kinds(root).candidates, []);
  assert.deepEqual(kinds(root, { allPairs: true }).candidates, []);
});

test('a code fence and a link stay in the comparison, so a code change is not exact', () => {
  const root = rootDir();
  const prose = sequence(0, 80);
  const other = sequence(500, 80);
  writeNote(root, 'code-a.md', `${prose}\n\n\`\`\`\nreturn a + b;\n\`\`\`\n`);
  writeNote(root, 'code-b.md', `${prose}\n\n\`\`\`\nreturn a - b;\n\`\`\`\n`);
  writeNote(root, 'link-a.md', `${other}\nSee the [guide](notes/guide.md) for details.\n`);
  writeNote(root, 'link-b.md', `${other}\nSee the [guide](notes/other.md) for details.\n`);
  const scan = kinds(root);
  const pairs = scan.candidates.map((pair) => [pair.a, pair.b, pair.kind]).sort((p, q) => (p[0]! < q[0]! ? -1 : 1));
  assert.deepEqual(pairs, [
    ['code-a.md', 'code-b.md', 'near'],
    ['link-a.md', 'link-b.md', 'near'],
  ]);
  for (const pair of scan.candidates) assert.notEqual(pair.hashA, pair.hashB);
});

test('unicode composed and decomposed letters normalize to one pair', () => {
  const root = rootDir();
  const nfc = 'The note is \u00e4hnlich enough to match.';
  const nfd = 'The note is a\u0308hnlich enough to match.';
  writeNote(root, 'nfc.md', nfc);
  writeNote(root, 'nfd.md', nfd);
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  assert.equal(pair.kind, 'normalized');
  assert.deepEqual([pair.a, pair.b], ['nfc.md', 'nfd.md']);
  assert.notEqual(pair.hashA, pair.hashB);
});

test('matching neighbours do not pull in the pair that does not match', () => {
  const root = rootDir();
  writeNote(root, 'left/a.md', matter('Alpha', ['chain-ab'], sequence(0, 120)));
  writeNote(root, 'left/b.md', matter('Beta', ['chain-ab', 'chain-bc'], sequence(8, 120)));
  writeNote(root, 'right/c.md', matter('Gamma', ['chain-bc'], sequence(16, 120)));
  const blocked = kinds(root);
  const full = kinds(root, { allPairs: true });
  assert.equal(blocked.candidates.length, 2);
  assert.deepEqual(full.candidates.map((pair) => [pair.a, pair.b, pair.kind]), [
    ['left/a.md', 'left/b.md', 'near'],
    ['left/b.md', 'right/c.md', 'near'],
  ]);
  assert.deepEqual(blocked.candidates, full.candidates);
  for (const pair of blocked.candidates) assert.ok(pair.jaccard !== null && pair.jaccard >= 0.8);
  assert.equal(blocked.candidates.some((pair) => pair.a === 'left/a.md' && pair.b === 'right/c.md'), false);
});

test('a moderate overlap counts only with the same folder, title or link', () => {
  const root = rootDir();
  writeNote(root, 'same/a.md', matter('Left', [], sequence(0, 100)));
  writeNote(root, 'same/b.md', matter('Right', [], sequence(20, 100)));
  writeNote(root, 'one/c.md', matter('Far', [], sequence(1_000, 100)));
  writeNote(root, 'two/d.md', matter('Other', [], sequence(1_020, 100)));
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  assert.deepEqual([pair.a, pair.b], ['same/a.md', 'same/b.md']);
  assert.equal(pair.kind, 'near');
  assert.ok(pair.jaccard !== null && pair.jaccard >= 0.55 && pair.jaccard < 0.8);
  assert.ok(pair.reasons.includes('same-folder'));
  const full = kinds(root, { allPairs: true });
  assert.deepEqual(full.candidates.map((item) => [item.a, item.b]), [['same/a.md', 'same/b.md']]);
});

test('a shared wikilink puts two strong notes in one block', () => {
  const root = rootDir();
  writeNote(root, 'hub.md', 'Hub page only.');
  const body = `${sequence(0, 80)} See [[hub]] for the source.`;
  const changed = `${sequence(0, 78)} ${token(9_000)} ${token(9_001)} See [[hub]] for the source.`;
  writeNote(root, 'p/one.md', matter('One', [], body));
  writeNote(root, 'q/two.md', matter('Two', [], changed));
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  const pair = scan.candidates[0]!;
  assert.equal(pair.kind, 'near');
  assert.deepEqual([pair.a, pair.b], ['p/one.md', 'q/two.md']);
  assert.ok(pair.reasons.includes('shared-link:hub.md'));
  assert.equal(pair.reasons.includes('same-folder'), false);
});

test('a scan does not change the vault or the Timon home', () => {
  const root = rootDir();
  writeNote(root, 'notes/a.md', matter('Kept', [], sequence(0, 40)));
  writeNote(root, 'notes/b.md', matter('Kept', [], `${sequence(0, 36)} ${sequence(80, 4)}`));
  writeNote(root, '.obsidian/secret.md', matter('Kept', [], sequence(0, 40)));
  writeNote(root, 'backups/secret.md', matter('Kept', [], sequence(0, 40)));
  const beforeVault = snapshotTree(root);
  const beforeHome = snapshotTree(HOME);
  const scan = kinds(root);
  assert.equal(scan.candidates.length, 1);
  assert.deepEqual(snapshotTree(root), beforeVault);
  assert.deepEqual(snapshotTree(HOME), beforeHome);
});

test('the same vault produces the same candidates on a second run', () => {
  const root = rootDir();
  writeNote(root, 'a.md', matter('Same', ['x'], sequence(0, 50)));
  writeNote(root, 'b.md', matter('Same', ['x'], `${sequence(0, 46)} ${sequence(90, 4)}`));
  writeNote(root, 'c.md', sequence(0, 8));
  writeNote(root, 'd.md', `${sequence(0, 7)} ${token(3)}`);
  const first = kinds(root);
  const second = kinds(root);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.ok(first.candidates.length >= 1);
});

test('folders the search skips are ignored', () => {
  const root = rootDir();
  const text = matter('Visible', [], sequence(0, 30));
  writeNote(root, 'notes/a.md', text);
  for (const rel of [
    '.obsidian/a.md', 'backups/a.md', 'wiki-backups/a.md', '_searchable/a.md', '_sources/a.md',
    'node_modules/a.md', '.git/a.md', '.trash/a.md', '_pilot-backup/a.md',
  ]) writeNote(root, rel, text);
  const scan = kinds(root);
  assert.equal(scan.notes, 1);
  assert.deepEqual(scan.candidates, []);
});

test('folders given as prefixes are skipped at their own depth only', () => {
  const root = rootDir();
  const text = matter('Visible', [], sequence(0, 30));
  writeNote(root, 'keep/a.md', text);
  writeNote(root, 'keep/b.md', text);
  writeNote(root, 'gen/log/a.md', text);
  writeNote(root, 'gen/log/deeper/b.md', text);
  writeNote(root, 'gen/logbook/c.md', text);
  writeNote(root, 'other/gen/log/d.md', text);
  const scan = findVaultDuplicates(root, { skipPrefixes: ['gen\\log/', ' '] });
  assert.equal(scan.notes, 4, 'gen/logbook and other/gen/log stay in');
  const paths = new Set(scan.candidates.flatMap((pair) => [pair.a, pair.b]));
  assert.ok(![...paths].some((rel) => rel.startsWith('gen/log/')));
  assert.ok(paths.has('gen/logbook/c.md') && paths.has('other/gen/log/d.md'));
});

test('a note whose front matter says status: checkpoint is a snapshot and is not compared', () => {
  const root = rootDir();
  const snap = (body: string) => `---\nstatus: "Checkpoint"\ncomponent: work-state\n---\n${body}\n`;
  writeNote(root, 's/one.md', snap(sequence(0, 30)));
  writeNote(root, 's/two.md', snap(sequence(0, 30)));
  writeNote(root, 's/three.md', snap(sequence(0, 29)));
  writeNote(root, 'n/plain.md', `${sequence(0, 30)}\n`);
  const scan = kinds(root);
  assert.equal(scan.notes, 1);
  assert.deepEqual(scan.candidates, []);
});

test('a link out of the vault is not read', (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'timon-vault-dupes-outside-'));
  const text = matter('Visible', [], sequence(0, 30));
  writeFileSync(join(outside, 'secret.md'), text);
  const root = rootDir();
  writeNote(root, 'notes/a.md', text);
  try {
    symlinkSync(outside, join(root, 'linked'), 'junction');
  } catch {
    t.skip('cannot create a directory link here');
    return;
  }
  try { symlinkSync(join(outside, 'secret.md'), join(root, 'secret.md'), 'file'); } catch { /* a file link needs extra rights */ }
  const scan = kinds(root);
  assert.equal(scan.notes, 1);
  assert.deepEqual(scan.candidates, []);
});

test('the note cap and the byte cap drop what the walk drops', () => {
  const root = rootDir();
  const text = sequence(0, 20);
  writeNote(root, 'a.md', text);
  writeNote(root, 'b.md', text);
  writeNote(root, 'c.md', text);
  const capped = kinds(root, { maxNotes: 2 });
  assert.equal(capped.capped, true);
  assert.equal(capped.notes, 2);
  assert.deepEqual(capped.candidates.map((pair) => [pair.a, pair.b]), [['a.md', 'b.md']]);

  const sized = rootDir();
  writeNote(sized, 'small.md', 'short text');
  writeNote(sized, 'large.md', `short text ${'x'.repeat(80)}`);
  const skipped = kinds(sized, { maxNoteBytes: 40 });
  assert.equal(skipped.skippedLarge, 1);
  assert.equal(skipped.notes, 1);
  assert.deepEqual(skipped.candidates, []);
});

test('a missing root reports nothing', () => {
  const scan = kinds(join(tmpdir(), 'timon-vault-dupes-missing', String(Date.now())));
  assert.equal(scan.rootMissing, true);
  assert.deepEqual(scan.candidates, []);
});

test('two thousand notes finish within the budget', (t) => {
  const root = rootDir();
  try {
    for (let i = 0; i < 1998; i += 1) {
      writeNote(root, `g${Math.floor(i / 10)}/n${i}.md`, `# T${token(i)}\n${sequence(10_000 + i * 50, 40)}\n`);
    }
    const planted = matter('Planted', [], sequence(0, 30));
    writeNote(root, 'z/copy-a.md', planted);
    writeNote(root, 'z/copy-b.md', planted);

    const started = performance.now();
    const blocked = kinds(root);
    const blockedMs = performance.now() - started;
    const fullStarted = performance.now();
    const full = kinds(root, { allPairs: true });
    const fullMs = performance.now() - fullStarted;

    assert.equal(blocked.notes, 2_000);
    assert.equal(full.notes, 2_000);
    assert.equal(blocked.candidates.length, 1);
    assert.equal(blocked.candidates[0]?.kind, 'exact');
    assert.deepEqual(full.candidates.map((pair) => [pair.a, pair.b, pair.kind]), [
      ['z/copy-a.md', 'z/copy-b.md', 'exact'],
    ]);
    assert.ok(blockedMs < 20_000, `blocked scan took ${blockedMs.toFixed(0)} ms`);
    assert.ok(fullMs < 20_000, `all-pairs scan took ${fullMs.toFixed(0)} ms`);
    t.diagnostic(`blocked ${blockedMs.toFixed(0)} ms, all pairs ${fullMs.toFixed(0)} ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function snapshotTree(root: string): string[] {
  const lines: string[] = [];
  const walk = (dir: string, rel: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    entries.sort((p, q) => (p.name < q.name ? -1 : p.name > q.name ? 1 : 0));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      const st = lstatSync(abs);
      if (entry.isSymbolicLink()) {
        lines.push(`link ${child} ${st.mtimeMs} ${st.size}`);
        continue;
      }
      if (entry.isDirectory()) {
        lines.push(`dir ${child} ${Math.round(st.mtimeMs)}`);
        walk(abs, child);
        continue;
      }
      const sha = createHash('sha256').update(readFileSync(abs)).digest('hex');
      lines.push(`file ${child} ${Math.round(st.mtimeMs)} ${st.size} ${sha}`);
    }
  };
  walk(root, '');
  return lines;
}
