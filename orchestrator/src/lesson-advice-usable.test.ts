/**
 * Advice that is a review verdict dump or raw JSON creates no rule, and an
 * existing bad row is neither shown nor put into a worker's order.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, dbApi } from './db.js';
import {
  ensureLessonPatternSchema,
  getPattern,
  improveAdvice,
  listRules,
  listShownRules,
  patternsOfCandidate,
  proposeRule,
  recordOccurrence,
} from './lesson-patterns.js';
import { lessonSummary } from './lesson-summary.js';
import { knownErrorsDirective } from './lesson-hints.js';
import { setSetting } from './settings.js';

ensureLessonPatternSchema();

const VERDICT = 'verdict: changes_requested checks: git rev-parse HEAD ... -> pass';
const JSON_DUMP = '{"findings":["rounding off by one"],"suggested_fixes":"fix the total"}';

test('a verdict dump creates no pattern (wrong: it becomes a rule)', () => {
  const before = listRules().length;
  const made = recordOccurrence(
    { candidateKey: `verdict-${Date.now()}`, taskId: 't1', taskType: 'code', project: 'p', at: Date.now() },
    [{ fingerprint: `fp-verdict-${Date.now()}`, label: 'verdict dump', advice: VERDICT }],
  );
  assert.deepEqual(made, []);
  assert.equal(listRules().length, before);
});

test('raw JSON advice creates no pattern', () => {
  const made = recordOccurrence(
    { candidateKey: `json-${Date.now()}`, taskId: 't2', taskType: 'code', project: 'p', at: Date.now() },
    [{ fingerprint: `fp-json-${Date.now()}`, label: 'json dump', advice: JSON_DUMP }],
  );
  assert.deepEqual(made, []);
});

test('improveAdvice and proposeRule refuse a verdict dump', () => {
  assert.equal(proposeRule(VERDICT, { taskType: 'code', project: 'p' }), false);
  const key = `improve-${Date.now()}`;
  recordOccurrence(
    { candidateKey: key, taskId: 't3', taskType: 'code', project: 'p', at: Date.now() },
    [{ fingerprint: `fp-ok-${Date.now()}`, label: 'ok', advice: 'Take the lock first.' }],
  );
  const own = patternsOfCandidate(key);
  assert.equal(own.length, 1);
  improveAdvice(key, VERDICT);
  assert.equal(getPattern(own[0]!.id)!.model_advice, null);
});
test('an existing bad rule stays in the table but is not shown or hinted', () => {
  const id = `bad-rule-${Date.now()}`;
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, first_at, last_at, state, occurrences, rule_at)
     VALUES (?, 'bad', ?, 1, 1, 'rule', 2, 1)`,
  ).run(id, VERDICT);
  assert.ok(listRules().some((row) => row.id === id), 'the row is kept');
  assert.ok(!listShownRules().some((row) => row.id === id), 'it is not shown to workers');
  assert.ok(!lessonSummary(Date.now()).recentRules.some((row) => row.id === id));

  setSetting('TIMON_LESSON_HINTS_ENABLED', '1');
  const taskId = `hint-${Date.now()}`;
  dbApi.createTask(taskId, 'Add a route', 'lesson.coder', { type: 'code', project: 'p' });
  const hint = knownErrorsDirective(dbApi.getTask(taskId)!);
  assert.doesNotMatch(hint, /verdict: changes_requested/);
});

test('a one-line file remark creates no pattern and is not shown', () => {
  const remark = 'src/slots.js:12 (medium): addDays(...)';
  const made = recordOccurrence(
    { candidateKey: `line-${Date.now()}`, taskId: 't-line', taskType: 'review', project: 'p', at: Date.now() },
    [{ fingerprint: `fp-line-${Date.now()}`, label: 'slots.js:12', advice: remark }],
  );
  assert.deepEqual(made, []);
  assert.equal(proposeRule(remark, { taskType: 'review', project: 'p' }), false);

  const id = `line-rule-${Date.now()}`;
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, first_at, last_at, state, occurrences, rule_at)
     VALUES (?, 'line', ?, 1, 1, 'rule', 2, 1)`,
  ).run(id, remark);
  assert.ok(listRules().some((row) => row.id === id));
  assert.ok(!listShownRules().some((row) => row.id === id));
  assert.ok(!lessonSummary(Date.now()).recentRules.some((row) => row.id === id));
});

test('a sentence after a line locator is stored without the line', () => {
  const raw = 'src/slots.js:12 (medium): Check the date helper before calling addDays.';
  const sentence = 'Check the date helper before calling addDays.';
  const fp = `fp-line-sentence-${Date.now()}`;
  const at = Date.now();
  const key = `line-sentence-${at}`;
  recordOccurrence(
    { candidateKey: key, taskId: 't-line-sentence', taskType: 'review', project: 'p', at },
    [{ fingerprint: fp, label: 'date helper', advice: raw }],
  );
  const stored = patternsOfCandidate(key);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.advice, sentence);
  // The second time it is the same mistake, it becomes a rule, still without the line.
  const made = recordOccurrence(
    { candidateKey: `${key}-2`, taskId: 't-line-sentence-2', taskType: 'review', project: 'p', at: at + 1 },
    [{ fingerprint: fp, label: 'date helper', advice: raw }],
  );
  assert.equal(made.length, 1);
  assert.equal(made[0]!.advice, sentence);
});

test('a trailing checks dump is stripped on write and on display; the stored dump row is untouched', () => {
  const withDump = 'Prefer an atomic rename. checks: git rev-parse HEAD ... -> pass';
  const fp = `fp-checks-${Date.now()}`;
  const at = Date.now();
  recordOccurrence(
    { candidateKey: `checks-a-${at}`, taskId: 't-checks-a', taskType: 'code', project: 'p', at },
    [{ fingerprint: fp, label: 'checks dump', advice: withDump }],
  );
  const made = recordOccurrence(
    { candidateKey: `checks-b-${at}`, taskId: 't-checks-b', taskType: 'code', project: 'p', at: at + 1 },
    [{ fingerprint: fp, label: 'checks dump', advice: withDump }],
  );
  assert.equal(made.length, 1);
  assert.equal(made[0]!.advice, 'Prefer an atomic rename.');

  const id = `stored-dump-${Date.now()}`;
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, first_at, last_at, state, occurrences, rule_at)
     VALUES (?, 'stored', ?, 1, 1, 'rule', 2, 1)`,
  ).run(id, withDump);
  assert.equal(getPattern(id)!.advice, withDump, 'stored rows stay as written');
  const shown = lessonSummary(Date.now()).recentRules.find((row) => row.id === id);
  assert.equal(shown?.advice, 'Prefer an atomic rename.');
});
