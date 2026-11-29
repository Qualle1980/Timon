#!/usr/bin/env node
/**
 * Regenerate scripts/winfence/plan-steps.json from planProvision (P16c-1).
 *
 *   node scripts/winfence/export-plan.mjs
 *   node scripts/winfence/export-plan.mjs --stdout
 *
 * Uses the orchestrator's tsx so the TypeScript module loads without a build.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const ORCH = join(ROOT, 'orchestrator');
const EXPORT_TS = join(ORCH, 'src', 'host', 'windows-fence-plan-export.ts');

const extra = process.argv.slice(2);
const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', EXPORT_TS, ...extra],
  {
    cwd: ORCH,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status !== 0) {
  process.stderr.write(result.error ? String(result.error) : '');
  process.exit(result.status ?? 1);
}
