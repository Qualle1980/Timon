/**
 * The doc prompts describe the librarian's real vault: a plain Obsidian vault
 * as cwd (rules in `_Start.md`, no `vault/`, no `wiki/`) must not be told to
 * read `vault/CLAUDE.md` nor to write a `vault/wiki/...` tree.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TaskRow } from './db.js';
import { vaultLayout } from './vault-layout.js';
import { buildDocDescription } from './doc-task.js';

const task = { id: 't-1', title: 'Echtlauf', type: 'research', done_comment: 'ok' } as TaskRow;

test('a plain vault as cwd: no vault/ prefix, its own rules file, existing folders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-plain-'));
  writeFileSync(join(dir, '_Start.md'), '# Start');
  mkdirSync(join(dir, 'Fehler'));
  const layout = vaultLayout(dir);
  assert.deepEqual(layout, { prefix: '', rules: '_Start.md', wiki: false });
  const text = buildDocDescription(task, null, layout);
  assert.ok(text.includes('Read `_Start.md`'));
  assert.ok(text.includes('your cwd IS the vault root'));
  assert.ok(text.includes('Never create `vault/` or `wiki/` trees'));
  assert.ok(!text.includes('vault/CLAUDE.md'));
  assert.ok(!text.includes('vault/wiki/'));
});

test('a repo with vault/CLAUDE.md and vault/wiki keeps the original paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-repo-'));
  mkdirSync(join(dir, 'vault', 'wiki'), { recursive: true });
  writeFileSync(join(dir, 'vault', 'CLAUDE.md'), '# rules');
  const layout = vaultLayout(dir);
  assert.deepEqual(layout, { prefix: 'vault/', rules: 'vault/CLAUDE.md', wiki: true });
  const text = buildDocDescription(task, 'acme', layout);
  assert.ok(text.includes('Read `vault/CLAUDE.md`'));
  assert.ok(text.includes('`vault/wiki/projects/acme/`'));
  assert.ok(text.includes('every path is prefixed with `vault/`'));
  assert.ok(!text.includes('override any'));
});

test('an unknown cwd falls back to the original layout', () => {
  assert.deepEqual(vaultLayout(undefined), { prefix: 'vault/', rules: 'vault/CLAUDE.md', wiki: true });
  assert.deepEqual(vaultLayout(join(tmpdir(), 'does-not-exist-vault')), { prefix: 'vault/', rules: 'vault/CLAUDE.md', wiki: true });
});

test('a vault without any rules file says so', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vault-bare-'));
  const text = buildDocDescription(task, null, vaultLayout(dir));
  assert.ok(text.includes('This vault has no rules file'));
});
