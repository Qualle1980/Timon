#!/usr/bin/env node
/**
 * Print MCP tool-schema token costs per TIMON_MCP_PROFILE.
 *
 *   node scripts/measure-tool-schemas.mjs
 *   node scripts/measure-tool-schemas.mjs --json
 *
 * Re-executes under `tsx` so it can import the TypeScript module (same pattern
 * as `node --import tsx scripts/context-replay.mts`).
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const underTsx = process.execArgv.some((arg) => arg === 'tsx' || arg.includes('tsx'));
if (!underTsx) {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', self, ...process.argv.slice(2)],
    { stdio: 'inherit', cwd: process.cwd() },
  );
  process.exit(result.status ?? 1);
}

const { formatTable, measureProfiles } = await import('../src/tool-schema-tokens.ts');

const report = await measureProfiles();
if (process.argv.includes('--json')) {
  // Exactly one JSON object on stdout (no table).
  process.stdout.write(`${JSON.stringify(report)}\n`);
} else {
  process.stdout.write(`${formatTable(report)}\n`);
}
