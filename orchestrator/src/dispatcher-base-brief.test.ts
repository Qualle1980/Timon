/**
 * H3: when a task carries a base_branch, composeTaskPrompt states it near the
 * top so the General's brief cannot override the branch Timon already used.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeTaskPrompt } from './dispatcher.js';

const BASE_LINE = /Base branch \(set by Timon, overrides the brief\): feat\/plan-topic\. Your worktree is already on a branch from it\./;

test('a task with a base_branch gets an authoritative base line near the top of the prompt', () => {
  const prompt = composeTaskPrompt(
    'task-1',
    'Branch from main and add the export route.',
    [],
    '\n\n---\nPIPELINE',
    '',
    'feat/plan-topic',
  );
  assert.match(prompt.text, BASE_LINE);
  assert.ok(
    prompt.text.indexOf('Base branch (set by Timon') < prompt.text.indexOf('Branch from main'),
    'the base line comes before the brief prose',
  );
  assert.match(prompt.text, /^TASK_ID: task-1\n\nBase branch/);
});

test('a task without a base_branch gets no base line', () => {
  const prompt = composeTaskPrompt(
    'task-2',
    'Branch from main and add the export route.',
    [],
    '\n\n---\nPIPELINE',
  );
  assert.doesNotMatch(prompt.text, /Base branch \(set by Timon/);
  assert.equal(
    prompt.text,
    composeTaskPrompt('task-2', 'Branch from main and add the export route.', [], '\n\n---\nPIPELINE', '', null).text,
  );
});
