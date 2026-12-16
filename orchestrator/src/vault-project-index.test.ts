/**
 * Project index path helpers for note linking.
 *
 * `npm test -- --test-concurrency=2 src/vault-project-index.test.ts`
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-proj-index-home-'));

const {
  isSafeProjectName,
  notePathForbidden,
  projectFromFrontMatter,
  projectFromNotePath,
  projectIndexRel,
  projectIndexWikilink,
  resolveProjectIndex,
} = await import('./vault-project-index.js');

test('safe project names and index paths', () => {
  assert.equal(isSafeProjectName('Acme'), true);
  assert.equal(isSafeProjectName('AK-References'), true);
  assert.equal(isSafeProjectName('../x'), false);
  assert.equal(isSafeProjectName('.hidden'), false);
  assert.equal(isSafeProjectName('a/b'), false);
  assert.equal(projectIndexRel('Acme'), '60-Projekte/Acme/00_INDEX.md');
});

test('resolveProjectIndex only when the file exists inside the vault', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'timon-proj-index-')));
  mkdirSync(join(root, '60-Projekte', 'Acme'), { recursive: true });
  assert.equal(resolveProjectIndex(root, 'Acme'), null);
  writeFileSync(join(root, '60-Projekte', 'Acme', '00_INDEX.md'), '# Acme\n');
  const hit = resolveProjectIndex(root, 'Acme');
  assert.ok(hit);
  assert.equal(hit.rel, '60-Projekte/Acme/00_INDEX.md');
  assert.equal(projectIndexWikilink(root, 'acme'), '60-Projekte/Acme/00_INDEX', 'the folder gives the spelling');
});

test('project from path and front matter', () => {
  assert.equal(projectFromNotePath('60-Projekte/Acme/note.md'), 'Acme');
  assert.equal(projectFromNotePath('60-Projekte/Acme/00_INDEX.md'), null);
  assert.equal(projectFromNotePath('inbox/x.md'), null);
  assert.equal(projectFromFrontMatter({ gilt_fuer: 'Acme' }), 'Acme');
  assert.equal(projectFromFrontMatter({ project: '"Beta"' }), 'Beta');
  assert.equal(notePathForbidden('_raw/a.md'), true);
  assert.equal(notePathForbidden('backups/a.md'), true);
  assert.equal(notePathForbidden('90-Inbox/TIMON/a.md'), false);
});
