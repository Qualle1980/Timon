/**
 * A package's acceptance criteria travel into the worker's brief and the
 * review's, and a `pass` that says one is not met is not a pass (phase 3).
 *
 * `npm test -- src/plan-acceptance-brief.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { dbApi } = await import('./db.js');
const { acceptanceSection } = await import('./plugins-bundled/kanban/todo-promote.js');
const { reviewCriteriaSection } = await import('./verification-loop.js');
const { parseReviewVerdict, parseCriteria } = await import('./review-verdict.js');

const criteria = ['the list survives a reload of the page', 'an empty list shows a hint'];

function packageWithRoot() {
  const { items } = dbApi.createPlanWithItems({
    project: 'shop', title: 'Brief', items: [{ text: 'Save the list', kind: 'code', acceptance: criteria, base: 'main' }],
  });
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Save the list', 'shop.coder', { type: 'code' });
  dbApi.setTaskTodoId(rootId, items[0]!.id);
  return { item: items[0]!, root: dbApi.getTask(rootId)! };
}

test('the worker brief carries the numbered criteria', () => {
  const { item } = packageWithRoot();
  assert.equal(acceptanceSection(item), '\n\n## Acceptance criteria\n1. the list survives a reload of the page\n2. an empty list shows a hint');
  assert.equal(acceptanceSection({ acceptance: null }), '', 'a plain idea carries none');
});

test('the review brief carries the criteria and the duty to judge each one', () => {
  const { root } = packageWithRoot();
  const text = reviewCriteriaSection(root).join('\n');
  assert.match(text, /## Acceptance criteria/);
  assert.match(text, /1\. the list survives a reload of the page/);
  assert.match(text, /criterion <n>: met/);
  const loose = randomUUID();
  dbApi.createTask(loose, 'no plan', 'shop.coder', { type: 'code' });
  assert.deepEqual(reviewCriteriaSection(dbApi.getTask(loose)!), []);
});

test('a pass with a criterion not met counts as changes_requested', () => {
  const lines = parseReviewVerdict('verdict: pass\nchecks: npm test -> pass\ncriterion 1: met\ncriterion 2: not met - no hint shown');
  assert.equal(lines.verdict, 'changes_requested');
  assert.match(lines.feedback ?? '', /Acceptance criteria not met: 2/);
  const json = parseReviewVerdict('verdict: pass\n{"criteria": [{"n": 1, "met": true}, {"n": 2, "met": false}], "findings": []}');
  assert.equal(json.verdict, 'changes_requested');
  assert.deepEqual(json.criteria, [{ n: 1, met: true }, { n: 2, met: false }]);
});

test('every criterion met stays a pass; no criteria field keeps today\'s meaning', () => {
  const met = parseReviewVerdict('verdict: pass\ncriterion 1: met\ncriterion 2: met');
  assert.equal(met.verdict, 'pass');
  assert.deepEqual(met.criteria, [{ n: 1, met: true }, { n: 2, met: true }]);
  const plain = parseReviewVerdict('verdict: pass\nchecks: npm test -> pass');
  assert.equal(plain.verdict, 'pass');
  assert.equal(plain.criteria, undefined);
  // A criterion named twice keeps its worst answer.
  assert.deepEqual(parseCriteria('criterion 1: met\ncriterion 1: not met'), [{ n: 1, met: false }]);
});
