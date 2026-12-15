/**
 * A reviewer's finding written as a JSON object reaches the coder and the rule book as a sentence
 * (two rules stood in the Learning tile as raw JSON, 15/12/2026). Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-finding-text-'));
const { db } = await import('./db.js');
const { ensureLessonPatternSchema, getPattern } = await import('./lesson-patterns.js');
const { findingText, parseReviewVerdict } = await import('./review-verdict.js');

const finding = { severity: 'medium', file: 'src/training.js:77', evidence: 'createEntry("62,5")\nreturns 62.5.', fix: 'Compare with round2(w).' };
const sentence = 'src/training.js:77 (medium): createEntry("62,5") returns 62.5. Fix: Compare with round2(w).';

test('an object finding is read as a sentence, a text finding stays, an unknown shape is kept whole', () => {
  assert.equal(findingText(finding), sentence);
  assert.equal(findingText({ code: 7 }), null);
  const said = (findings: unknown[]): string | null =>
    parseReviewVerdict(`verdict: changes_requested\n${JSON.stringify({ findings })}`).feedback;
  assert.equal(said([finding, 'Plain words', { code: 7 }]), `- ${sentence}\n- Plain words\n- {"code":7}`);
});

test('a stored rule in raw JSON, cut short, is repaired once; other rules stay as they are', () => {
  const insert = db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, first_at, last_at) VALUES (?, 'x', ?, 1, 1)`,
  );
  insert.run('raw', `${JSON.stringify(finding).slice(0, -8)}…`);
  insert.run('words', 'Use {"a":1} as the example.');
  ensureLessonPatternSchema();
  assert.equal(getPattern('raw')!.advice, `${sentence.slice(0, -6)}…`);
  assert.equal(getPattern('words')!.advice, 'Use {"a":1} as the example.');
});
