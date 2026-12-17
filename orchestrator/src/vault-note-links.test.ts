/**
 * Evening note-link pass: preview vs write, project index reason, skip on
 * change, marked block, no path escape. Invented notes only.
 *
 * `npm test -- --test-concurrency=2 src/vault-note-links.test.ts`
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-note-links-home-'));
await import('../tests/helpers/paid-license.js');

const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const {
  NOTE_LINKS_BLOCK_END,
  NOTE_LINKS_BLOCK_START,
  hasNoteLinksBlock,
} = await import('./vault-note-links-block.js');
const { recordAgentWrite, rewriteKeepingTrust } = await import('./vault.js');
const { applyLink, runNoteLinks, WORKDAY_NOTE_LINKS_SETTING } = await import('./vault-note-links.js');
const { rememberNote, prepareNote, REMEMBER_DIR } = await import('./vault-remember.js');

function tempVault(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'timon-note-links-vault-')));
}

function writeNote(root: string, rel: string, body: string): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, body, 'utf8');
}

test('preview reports a project-index link and writes nothing (setting off)', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Acme/00_INDEX.md', '# Acme\n');
  writeNote(vault, '90-Inbox/TIMON/orphan.md', '---\ngilt_fuer: Acme\n---\n# Orphan\nNo links yet.\n');
  setSetting(WORKDAY_NOTE_LINKS_SETTING, 'false');
  invalidateSettingsCache();

  const report = runNoteLinks({ root: vault, write: false });
  assert.equal(report.preview, true);
  assert.equal(report.linked, 1);
  assert.equal(report.leftWithoutReason, 0);
  assert.equal(report.items.every((i) => !i.path.endsWith('00_INDEX.md')), true);
  const item = report.items.find((i) => i.path === '90-Inbox/TIMON/orphan.md');
  assert.ok(item);
  assert.equal(item.action, 'linked');
  assert.equal(item.link, '60-Projekte/Acme/00_INDEX');
  assert.match(item.reason, /front matter|project/);
  const body = readFileSync(join(vault, '90-Inbox', 'TIMON', 'orphan.md'), 'utf8');
  assert.equal(hasNoteLinksBlock(body), false);
});

test('with writing on, the marked block is added and the person text stays', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Acme/00_INDEX.md', '# Acme\n');
  const original = '---\ngilt_fuer: Acme\n---\n# Orphan\nKeep this sentence.\n';
  writeNote(vault, '90-Inbox/TIMON/orphan.md', original);

  const report = runNoteLinks({ root: vault, write: true });
  assert.equal(report.preview, false);
  assert.equal(report.linked, 1);
  const body = readFileSync(join(vault, '90-Inbox', 'TIMON', 'orphan.md'), 'utf8');
  assert.ok(body.includes('Keep this sentence.'));
  assert.ok(body.includes(NOTE_LINKS_BLOCK_START));
  assert.ok(body.includes('[[60-Projekte/Acme/00_INDEX]]'));
  assert.ok(body.includes(NOTE_LINKS_BLOCK_END));
  // Second run is idempotent: the note is already linked, so it is not rewritten.
  const again = runNoteLinks({ root: vault, write: true });
  assert.equal(again.items.some((i) => i.path === '90-Inbox/TIMON/orphan.md'), false);
  const body2 = readFileSync(join(vault, '90-Inbox', 'TIMON', 'orphan.md'), 'utf8');
  assert.equal(body2.split(NOTE_LINKS_BLOCK_START).length - 1, 1);
  assert.ok(body2.includes('Keep this sentence.'));
});

test('same project folder is a reason; no index means left without a reason', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Beta/note.md', '# Beta note\nAlone.\n');
  const noIndex = runNoteLinks({ root: vault, write: false });
  assert.equal(noIndex.leftWithoutReason, 1);
  assert.equal(noIndex.linked, 0);

  writeNote(vault, '60-Projekte/Beta/00_INDEX.md', '# Beta\n');
  const withIndex = runNoteLinks({ root: vault, write: false });
  const item = withIndex.items.find((i) => i.path === '60-Projekte/Beta/note.md');
  assert.ok(item);
  assert.equal(item.action, 'linked');
  assert.equal(item.link, '60-Projekte/Beta/00_INDEX');
});

test('a note with no checkable reason stays unlinked and is counted', () => {
  const vault = tempVault();
  writeNote(vault, 'inbox/lonely.md', '# Lonely\nNothing names a project or note.\n');
  const report = runNoteLinks({ root: vault, write: true });
  assert.equal(report.leftWithoutReason, 1);
  assert.equal(report.linked, 0);
  const body = readFileSync(join(vault, 'inbox', 'lonely.md'), 'utf8');
  assert.equal(hasNoteLinksBlock(body), false);
});

test('a note changed meanwhile is skipped', () => {
  const vault = tempVault();
  const rel = '90-Inbox/TIMON/race.md';
  const abs = join(vault, ...rel.split('/'));
  const original = '---\ngilt_fuer: Acme\n---\n# Race\nOriginal.\n';
  writeNote(vault, rel, original);
  const st = statSync(abs);
  const stale = {
    rel,
    abs,
    id: rel.replace(/\.md$/i, ''),
    body: original,
    mtimeMs: st.mtimeMs,
  };
  writeNote(vault, rel, '---\ngilt_fuer: Acme\n---\n# Race\nChanged by a person.\n');
  const item = applyLink(stale, '60-Projekte/Acme/00_INDEX', true, new Date());
  assert.equal(item.action, 'skipped');
  assert.match(item.reason, /changed meanwhile/);
  const body = readFileSync(abs, 'utf8');
  assert.ok(body.includes('Changed by a person.'));
  assert.equal(hasNoteLinksBlock(body), false);
});

test('folders starting with _ or . and backups/ are never read', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Acme/00_INDEX.md', '# Acme\n');
  writeNote(vault, '_secret/hidden.md', '---\ngilt_fuer: Acme\n---\n# Hidden\n');
  writeNote(vault, 'backups/copy.md', '---\ngilt_fuer: Acme\n---\n# Backup copy\n');
  writeNote(vault, '.obsidian/app.md', '---\ngilt_fuer: Acme\n---\n# Obsidian\n');
  const report = runNoteLinks({ root: vault, write: true });
  assert.equal(report.items.some((i) => i.path.includes('_secret')), false);
  assert.equal(report.items.some((i) => i.path.includes('backups')), false);
  assert.equal(report.items.some((i) => i.path.includes('.obsidian')), false);
});

test('named note file and named issue are checkable reasons', () => {
  const vault = tempVault();
  writeNote(vault, 'hub/Target.md', '# Target\n');
  writeNote(vault, 'inbox/ref.md', '# Ref\nSee Target.md for context.\n');
  writeNote(vault, 'issues/ticket-42.md', '# Ticket 42\n');
  writeNote(vault, 'inbox/bug.md', '# Bug\nRelated to #42 in the tracker.\n');

  const report = runNoteLinks({ root: vault, write: false });
  const ref = report.items.find((i) => i.path === 'inbox/ref.md');
  const bug = report.items.find((i) => i.path === 'inbox/bug.md');
  assert.ok(ref);
  assert.equal(ref.action, 'linked');
  assert.equal(ref.link, 'hub/Target');
  assert.ok(bug);
  assert.equal(bug.action, 'linked');
  assert.equal(bug.link, 'issues/ticket-42');
});

test('Part A: rememberNote links to the project index when it exists', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Acme/00_INDEX.md', '# Acme\n');
  const note = rememberNote(vault, {
    title: 'Ship it',
    text: 'A decision for Acme.',
    kind: 'decision',
    project: 'Acme',
  }, 'tester', new Date('2026-12-16T12:00:00.000Z'));
  const body = readFileSync(join(vault, ...note.path.split('/')), 'utf8');
  assert.ok(body.includes(NOTE_LINKS_BLOCK_START));
  assert.ok(body.includes('[[60-Projekte/Acme/00_INDEX]]'));
  assert.ok(note.path.startsWith(REMEMBER_DIR));
});

test('Part A: no project or missing index adds no invented link', () => {
  const vault = tempVault();
  const noProject = prepareNote(vault, {
    title: 'No project',
    text: 'Just a fact.',
    kind: 'fact',
  }, null, new Date('2026-12-16T12:00:00.000Z'));
  assert.equal(hasNoteLinksBlock(noProject.body), false);

  const missingIndex = prepareNote(vault, {
    title: 'Missing index',
    text: 'Project without index.',
    kind: 'fact',
    project: 'Ghost',
  }, null, new Date('2026-12-16T12:01:00.000Z'));
  assert.equal(hasNoteLinksBlock(missingIndex.body), false);
});

test('gilt_fuer header from lessons is enough for Part A', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Acme/00_INDEX.md', '# Acme\n');
  const note = prepareNote(
    vault,
    { title: 'Lesson', text: 'Learned something.', kind: 'lesson' },
    null,
    new Date('2026-12-16T12:02:00.000Z'),
    [['gilt_fuer', 'Acme'], ['stufe', 'verified'], ['beleg', ['task:abc']], ['lesson_event', 'failure'], ['lesson_key', 'k']],
  );
  assert.ok(note.body.includes('[[60-Projekte/Acme/00_INDEX]]'));
});

test('notes without a reason do not use up the cap; a date in a name is no issue number', () => {
  const vault = tempVault();
  writeNote(vault, 'aaa/one.md', '# One\nNothing.\n');
  writeNote(vault, 'aaa/two.md', '# Two\nNothing.\n');
  writeNote(vault, 'aaa/handoff-2026-12-12.md', '# Day\n');
  writeNote(vault, 'aaa/bug.md', '# Bug\nSee #12 in the tracker.\n');
  writeNote(vault, 'hub/Target.md', '# Target\n');
  writeNote(vault, 'zzz/ref.md', '# Ref\nSee Target.md.\n');
  const report = runNoteLinks({ root: vault, write: false, noteCap: 1 });
  assert.equal(report.items.find((i) => i.path === 'zzz/ref.md')?.action, 'linked');
  assert.notEqual(report.items.find((i) => i.path === 'aaa/bug.md')?.action, 'linked');
});

test('an added link keeps the trust of the note: an agent note stays an agent note', () => {
  const vault = tempVault();
  const text = '---\nproject: Acme\n---\n# Note\nAgent text.\n';
  writeNote(vault, '60-Projekte/Acme/00_INDEX.md', '# Acme\n');
  writeNote(vault, 'inbox/by-agent.md', text);
  writeNote(vault, 'inbox/by-person.md', text);
  recordAgentWrite('inbox/by-agent.md', text);
  assert.equal(runNoteLinks({ root: vault, write: true }).linked, 2);
  const ledger = JSON.parse(readFileSync(join(process.env.TIMON_HOME!, 'vault', 'agent-written.json'), 'utf8')) as Record<string, string>;
  const hash = (rel: string) => createHash('sha256').update(readFileSync(join(vault, ...rel.split('/')), 'utf8')).digest('hex');
  assert.equal(ledger['inbox/by-agent.md'], hash('inbox/by-agent.md'));
  assert.equal(ledger['inbox/by-person.md'], undefined);

  // A write that fails leaves the record on the old text.
  const before = readFileSync(join(vault, 'inbox', 'by-agent.md'), 'utf8');
  assert.throws(() => rewriteKeepingTrust('inbox/by-agent.md', before, `${before}x`, () => { throw new Error('disk'); }));
  const after = JSON.parse(readFileSync(join(process.env.TIMON_HOME!, 'vault', 'agent-written.json'), 'utf8')) as Record<string, string>;
  assert.equal(after['inbox/by-agent.md'], hash('inbox/by-agent.md'));
});

test('a tag naming a project is a reason, spelled like its folder; another claimed project wins', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Acme/00_INDEX.md', '# Acme\n');
  writeNote(vault, 'inbox/inline.md', '---\ntags: [acme, lesson]\n---\n# A\n');
  writeNote(vault, 'inbox/listed.md', '---\ntags:\n  - lesson\n  - acme\nkind: fact\n---\n# B\n');
  writeNote(vault, 'inbox/other.md', '---\ntags: [acme]\ngilt_fuer: beta\n---\n# C\n');
  const at = (p: string) => runNoteLinks({ root: vault, write: false }).items.find((i) => i.path === p);
  assert.equal(at('inbox/inline.md')?.link, '60-Projekte/Acme/00_INDEX');
  assert.equal(at('inbox/listed.md')?.link, '60-Projekte/Acme/00_INDEX');
  assert.equal(at('inbox/other.md')?.action, 'left_without_reason');
});

test('a note in a collection folder goes to the project its front matter names', () => {
  const vault = tempVault();
  writeNote(vault, '60-Projekte/Acme-Tool/Acme-Tool.md', '# Acme Tool\n');
  writeNote(vault, '60-Projekte/Learnings/Acme-Tool/one.md', '---\nproject: "Acme Tool"\n---\n# One\n');
  const report = runNoteLinks({ root: vault, write: false });
  assert.equal(report.items.find((i) => i.path.endsWith('one.md'))?.link, '60-Projekte/Acme-Tool/Acme-Tool');
  assert.ok(!report.items.some((i) => i.path.endsWith('Acme-Tool.md') && i.action === 'linked'), 'never itself');
});
