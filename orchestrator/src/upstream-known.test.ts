/**
 * What the install already contains, read from its own files. A temporary tree, no network, no model.
 *
 * `npm test -- src/upstream-known.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readKnownChanges, KNOWN_CHANGELOG_MAX_CHARS } from './upstream-known.js';

test('fragments and the newest changelog lines are read, the PR numbers they cite are listed', () => {
  const root = mkdtempSync(join(tmpdir(), 'known-'));
  try {
    mkdirSync(join(root, 'changes'));
    writeFileSync(join(root, 'changes', 'README.md'), 'not a fragment');
    writeFileSync(join(root, 'changes', 'a-thing.md'), '---\ntype: fixed\n---\nThe thing works again (#465).\n');
    writeFileSync(join(root, 'CHANGELOG.md'), '# Changelog\n\n## 0.1.16\n\n- Older line (#12)\n- Another line\n');
    const known = readKnownChanges(root);
    assert.match(known.text, /Changes not yet released:\n- The thing works again \(#465\)\./);
    assert.match(known.text, /Newest entries of the changelog:\n- Older line \(#12\)\n- Another line/);
    assert.doesNotMatch(known.text, /not a fragment/);
    assert.deepEqual(known.prs, [12, 465]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a folder without these files is an empty answer, and the changelog part is bounded', () => {
  const root = mkdtempSync(join(tmpdir(), 'known-'));
  try {
    assert.deepEqual(readKnownChanges(root), { text: '', prs: [] });
    writeFileSync(join(root, 'CHANGELOG.md'), Array.from({ length: 2000 }, (_, i) => `- Entry number ${i} with some words`).join('\n'));
    const known = readKnownChanges(root);
    assert.ok(known.text.length < KNOWN_CHANGELOG_MAX_CHARS + 200);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the real install root reads without throwing', () => {
  const known = readKnownChanges();
  assert.ok(Array.isArray(known.prs));
});
