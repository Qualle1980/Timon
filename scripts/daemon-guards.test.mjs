/**
 * scripts/daemon-guards.mjs — the guard list names real files CI also runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listDaemonGuardTests } from './daemon-guards.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORCH = join(ROOT, 'orchestrator');

test('listDaemonGuardTests names existing files under orchestrator/', () => {
  const files = listDaemonGuardTests();
  assert.ok(files.length > 10, `expected a real guard set, got ${files.length}`);
  for (const rel of files) {
    assert.ok(rel.startsWith('src/'), rel);
    assert.ok(rel.endsWith('.test.ts'), rel);
    assert.ok(existsSync(join(ORCH, rel)), `missing ${rel}`);
  }
});

test('listDaemonGuardTests includes the guards that bite a file-scoped run', () => {
  const files = listDaemonGuardTests();
  assert.ok(files.some((f) => f.endsWith('owned-routes.test.ts')), files.join('\n'));
  assert.ok(files.some((f) => f.endsWith('launch-inventory.test.ts')), files.join('\n'));
  assert.ok(files.some((f) => /english-messages\.test\.ts$/.test(f)), files.join('\n'));
  assert.ok(!files.some((f) => /containers-policy\.test/.test(f)));
  assert.ok(!files.some((f) => /owned-http\.test/.test(f)));
});
