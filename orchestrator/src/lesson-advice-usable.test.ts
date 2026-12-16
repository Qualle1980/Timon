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
