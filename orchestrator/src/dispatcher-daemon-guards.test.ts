/**
 * When a repository ships `test:daemon-guards`, the worker brief names it.
 *
 * `npm test -- src/dispatcher-daemon-guards.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonGuardsBriefHint, worktreeDirective } from './dispatcher.js';
import { dbApi, type TaskRow } from './db.js';
import { randomUUID } from 'node:crypto';

test('daemonGuardsBriefHint is empty when the script is absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-guards-none-'));
  try {
    assert.equal(daemonGuardsBriefHint(dir), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('daemonGuardsBriefHint names the command when orchestrator defines it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-guards-yes-'));
  try {
    mkdirSync(join(dir, 'orchestrator'), { recursive: true });
    writeFileSync(
      join(dir, 'orchestrator', 'package.json'),
      JSON.stringify({ scripts: { 'test:daemon-guards': 'node ../scripts/daemon-guards.mjs' } }),
    );
    const hint = daemonGuardsBriefHint(dir);
    assert.match(hint, /npm run test:daemon-guards/);
    assert.match(hint, /owned routes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('worktreeDirective includes the guards hint for a repo that ships them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-guards-brief-'));
  try {
    mkdirSync(join(dir, 'orchestrator'), { recursive: true });
    writeFileSync(
      join(dir, 'orchestrator', 'package.json'),
      JSON.stringify({ scripts: { 'test:daemon-guards': 'node ../scripts/daemon-guards.mjs' } }),
    );
    const id = randomUUID();
    dbApi.createTask(id, 'daemon change', 'guards.coder', { type: 'code' });
    const task = dbApi.getTask(id)! as TaskRow;
    const brief = worktreeDirective(task, {
      taskId: id, path: join(dir, 'wt'), branch: 'timon/code/x', base: 'main', sourceRepo: dir,
    });
    assert.match(brief, /npm run test:daemon-guards/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
