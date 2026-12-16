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
  projectIndexWikilink,
  resolveProjectIndex,
} = await import('./vault-project-index.js');

test('safe project names and index paths', () => {
  assert.equal(isSafeProjectName('Acme'), true);
  assert.equal(isSafeProjectName('AK-References'), true);
  assert.equal(isSafeProjectName('../x'), false);
  assert.equal(isSafeProjectName('.hidden'), false);
  assert.equal(isSafeProjectName('a/b'), false);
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

test('the folder note is the index when there is no 00_INDEX; spellings and follow-up names match', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'timon-proj-names-')));
  for (const name of ['Gie\u00DFplan', 'Claude-Code', 'Acme', 'Acme Shop', 'Empty']) mkdirSync(join(root, '60-Projekte', name), { recursive: true });
  for (const name of ['Gie\u00DFplan', 'Claude-Code', 'Acme', 'Acme Shop']) writeFileSync(join(root, '60-Projekte', name, `${name}.md`), '# x\n');
  const link = (project: string) => projectIndexWikilink(root, project);
  assert.equal(link('giessplan'), '60-Projekte/Gie\u00DFplan/Gie\u00DFplan');
  assert.equal(link('Claude Code'), '60-Projekte/Claude-Code/Claude-Code');
  assert.equal(link('acme-2'), '60-Projekte/Acme/Acme');
  assert.equal(link('acme-shop-2'), '60-Projekte/Acme Shop/Acme Shop', 'the longest project name wins');
  assert.equal(link('acmeshop'), null, 'a name that only begins alike is another project');
  assert.equal(link('Empty'), null);
  writeFileSync(join(root, '60-Projekte', 'Acme', '00_INDEX.md'), '# x\n');
  assert.equal(link('acme'), '60-Projekte/Acme/00_INDEX');
});
