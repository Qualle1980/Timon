/**
 * A skill's description written as a YAML block (`>-`, `|`) is its text, not the marker:
 * the Skills page showed ">-" for such a skill.
 *
 * `npm test -- src/skill-registry-description.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-skill-description-'));
const { describeSkill, parseFrontmatter } = await import('./skill-registry.js');

const skill = (head: string) => `---\nname: demo\n${head}\n---\n\n# Demo\n\nBody line.\n`;

test('a folded description is its lines, joined', () => {
  const { fm } = parseFrontmatter(skill('description: >-\n  First part,\n  second part.\nmodel: opus'));
  assert.equal(fm.description, 'First part, second part.');
  assert.equal(fm.model, 'opus', 'the key after the block is still read');
});

test('a literal description keeps its lines, and the catalogue shows one line', () => {
  const content = skill('description: |\n  One.\n  Two.');
  assert.equal(parseFrontmatter(content).fm.description, 'One.\nTwo.');
  assert.equal(describeSkill(content), 'One. Two.');
});

test('CRLF files read the same', () => {
  assert.equal(parseFrontmatter(skill('description: >\n  A\n  B').replace(/\n/g, '\r\n')).fm.description, 'A B');
});

test('an empty block falls back to the first paragraph, and a plain value is untouched', () => {
  assert.equal(describeSkill(skill('description: >-')), 'Body line.');
  assert.equal(parseFrontmatter(skill('description: "Plain > text"')).fm.description, 'Plain > text');
});
