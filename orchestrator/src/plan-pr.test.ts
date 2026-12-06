/**
 * One pull request per work plan (D10): the plan's branch is chosen once and
 * shared by its code packages.
 *
 * `npm test -- src/plan-pr.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { dbApi } from './db.js';
import { planBranchFor } from './plan-pr.js';
import { updateProjectIntegration } from './project-integration.js';

const REMOTE_URL = 'git@github.com:acme/app.git';

function project(mode: 'pr' | 'local'): string {
  const slug = `p-${randomUUID().slice(0, 8)}`;
  dbApi.upsertProject(slug, { cwd: process.cwd() });
  if (mode === 'pr') updateProjectIntegration(slug, { mode: 'pr', account: 'ai-bot', remote_url: REMOTE_URL });
  return slug;
}

function plan(slug: string, title: string) {
  return dbApi.createPlanWithItems({
    project: slug, title, items: [{ text: 'Do it', kind: 'code', acceptance: ['the thing is done and tested'], base: 'main' }],
  }).plan;
}

test('a project that merges locally gives the plan no branch', () => {
  const p = plan(project('local'), 'Local work');
  assert.deepEqual(planBranchFor(p), { kind: 'local' });
  assert.equal(dbApi.getPlan(p.id)?.branch ?? null, null);
});

test('a project that lands through pull requests gives the plan one branch, chosen once', () => {
  const slug = project('pr');
  const p = plan(slug, 'Shopping list: keep the items');
  const first = planBranchFor(p);
  assert.deepEqual(first, { kind: 'pr', branch: 'feat/shopping-list-keep-the-items' });
  // Read again from the row: the name is stored, not drawn again.
  assert.deepEqual(planBranchFor(dbApi.getPlan(p.id)!), first);
});

test('a second plan with the same title gets its own branch', () => {
  const slug = project('pr');
  const a = planBranchFor(plan(slug, 'Same title twice'));
  const b = planBranchFor(plan(slug, 'Same title twice'));
  assert.deepEqual(a, { kind: 'pr', branch: 'feat/same-title-twice' });
  assert.deepEqual(b, { kind: 'pr', branch: 'feat/same-title-twice-2' });
});

test('a title that gives no name falls back on a plain one; an invalid setting refuses', () => {
  const slug = project('pr');
  assert.deepEqual(planBranchFor(plan(slug, '!!!')), { kind: 'pr', branch: 'feat/work-plan' });
  const broken = project('local');
  dbApi.setProjectIntegration(broken, '{"mode":"pr"');
  assert.equal(planBranchFor(plan(broken, 'Broken')).kind, 'refused');
});
