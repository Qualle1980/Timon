// french-ok-file: the French locale of the permission text under test
/**
 * The permission card speaks the reader's language and names the tool so a
 * person can read it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { permissionRequestText } from './permission-request';
import { setLocale } from './i18n';
import './i18n-test-locales';

test('the heading is translated and carries the tool', () => {
  try {
    setLocale('en');
    assert.equal(permissionRequestText('Bash', {}).heading, 'The agent asks permission to use Bash');
    setLocale('fr');
    assert.equal(permissionRequestText('Bash', {}).heading, "L'agent demande l'autorisation d'utiliser Bash");
  } finally {
    setLocale('en');
  }
});

test('an MCP tool reads by its server and action, its identifier kept apart', () => {
  setLocale('en');
  const text = permissionRequestText('mcp__timon__kanban_add', { title: 'x' });
  assert.equal(text.heading, 'The agent asks permission to use Timon · Kanban Add');
  assert.equal(text.rawName, 'mcp__timon__kanban_add');
  assert.equal(text.intent, null, 'the heading already says what it does');
});

test('a built-in tool keeps no identifier line, and says what the call does', () => {
  try {
    setLocale('fr');
    const write = permissionRequestText('Write', { file_path: '/work/stats.py', content: 'print(1)' });
    assert.equal(write.rawName, null);
    assert.equal(write.intent, 'Écrit stats.py');
    const shell = permissionRequestText('Bash', { command: 'python3 stats.py', description: 'Run the stats script' });
    assert.equal(shell.intent, 'Run the stats script', "the agent's own description comes first");
    assert.equal(permissionRequestText('Bash', { command: 'python3 stats.py' }).intent, 'Exécute python3');
  } finally {
    setLocale('en');
  }
});

test('an input that is not an object reads as no detail', () => {
  setLocale('en');
  const text = permissionRequestText('Bash', 'raw');
  assert.equal(text.intent, null);
  assert.equal(text.rawName, null);
});

test('the General\'s merge card says what lands where, in words (wrong: the person reads only "Task Integrate")', () => {
  try {
    setLocale('en');
    const text = permissionRequestText('mcp__timon__task_integrate', { task_id: 't1', title: 'Coupon codes', branch: 'timon/task/t1', base: 'main' });
    assert.equal(text.intent, 'Merge “Coupon codes” (branch timon/task/t1) into main? Timon merges it once you allow it.');
    assert.equal(text.rawName, 'mcp__timon__task_integrate');
    // With the reviewed commit, the card names its first 12 characters.
    const withSha = permissionRequestText('mcp__timon__task_integrate', { task_id: 't1', title: 'Coupon codes', branch: 'timon/task/t1', base: 'main', sha: '0123456789abcdef0123' });
    assert.equal(withSha.intent, 'Merge “Coupon codes” (branch timon/task/t1) into main? Timon merges it once you allow it. Reviewed commit 0123456789ab: your yes holds for this commit only.');
    // The General's summary comes first, above what lands where.
    const withSummary = permissionRequestText('mcp__timon__task_integrate', { task_id: 't1', title: 'Coupon codes', branch: 'timon/task/t1', base: 'main', summary: 'I ran npm test: 42 passed. I recommend yes.' });
    assert.equal(withSummary.intent, 'I ran npm test: 42 passed. I recommend yes.\n\nMerge “Coupon codes” (branch timon/task/t1) into main? Timon merges it once you allow it.');
  } finally {
    setLocale('en');
  }
});

test('the General\'s delete card names every path in full, what it is and how much (Wrong: the person reads only "Path Delete")', () => {
  try {
    setLocale('en');
    const text = permissionRequestText('mcp__timon__path_delete', {
      reason: 'old copies',
      items: [
        { path: 'D:\\Old stuff', kind: 'directory', files: 12, bytes: 4_200_000, empty: false },
        { path: 'D:\\Nothing', kind: 'directory', files: 0, bytes: 0, empty: true },
        { path: 'D:\\Big', kind: 'directory', files: 20000, bytes: 9_000_000_000, empty: false, resolvedFrom: 'D:\\link\\Big' },
        { path: 'D:\\one.txt', kind: 'file', files: 1, bytes: 900, empty: false },
      ],
    });
    assert.match(text.intent ?? '', /\n\nReason: old copies\n\nNothing is deleted for good/);
    assert.match(text.intent ?? '', /- D:\\Old stuff: folder, 12 files, 4\.2 MB/);
    assert.match(text.intent ?? '', /- D:\\Nothing: empty folder/);
    assert.match(text.intent ?? '', /- D:\\Big: folder, 20,?000 files, 9 GB \(named as D:\\link\\Big\)/);
    assert.match(text.intent ?? '', /- D:\\one\.txt: file, 900 byte/);
    assert.equal(text.heading, 'Move these 4 items to the Recycle Bin?');
    // Every path is on the card, so the raw input and the tool's identifier stay out of it.
    assert.equal(text.complete, true);
    assert.equal(text.rawName, null);
    assert.equal(text.allowLabel, 'Move to Recycle Bin');
    // An input the card cannot name whole is still shown raw.
    const odd = permissionRequestText('mcp__timon__path_delete', { items: [{ kind: 'file' }] });
    assert.equal(odd.complete, false);
    assert.equal(odd.rawName, 'mcp__timon__path_delete');
    const one = permissionRequestText('mcp__timon__path_delete', { items: [{ path: 'D:\\x', kind: 'file', bytes: 1 }] });
    assert.equal(one.heading, 'Move this item to the Recycle Bin?');
    setLocale('de');
    assert.match(permissionRequestText('mcp__timon__path_delete', { items: [{ path: 'D:\\x', kind: 'directory', files: 1, bytes: 10 }] }).intent ?? '', /Ordner, 1 Datei[\s\S]*Papierkorb/);
  } finally {
    setLocale('en');
  }
});

test('a project approval lists all 24 projects and a Git ownership warning', () => {
  try {
    setLocale('de');
    const items = Array.from({ length: 24 }, (_, i) => ({
      slug: `test-${i}`, name: `Projekt ${i}`, agents: 3, state: 'keep',
    }));
    const text = permissionRequestText('mcp__timon__project_delete', {
      reason: 'Abgeschlossen',
      items: [...items.slice(0, -1), { ...items[23], state: 'trash', path: 'D:\test-23', bytes: 42, warnings: ['dubiousOwnership'] }],
    });
    assert.equal(text.complete, true);
    assert.equal(text.rawName, null);
    assert.match(text.heading, /24 Projekte/);
    assert.equal(text.intent?.split('\n').filter((line) => line.startsWith('- ')).length, 24);
    assert.match(text.intent ?? '', /- Projekt 23 \(test-23\) · 3 Agenten werden entfernt · .*Papierkorb verschieben/);
    assert.match(text.intent ?? '', /anderen Benutzer gehört/);
    assert.match(text.intent ?? '', /Gelernte Lektionen bleiben erhalten/);
  } finally { setLocale('en'); }
});
