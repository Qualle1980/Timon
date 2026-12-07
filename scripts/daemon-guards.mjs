#!/usr/bin/env node
/**
 * Global daemon architecture guards — the tests CI runs that a file-scoped
 * `npm test -- src/foo.test.ts` misses (owned-routes, launch-inventory,
 * english-*, parity, policy, …).
 *
 * Usage (from orchestrator/):
 *   npm run test:daemon-guards
 *   npm run test:daemon-guards -- --list
 *
 * Selection matches the maintainers' pre-upload check. Runs through
 * scripts/run-tests.mjs (memory and time caps). No new dependency.
 */
import { readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const ORCH_SRC = join(ROOT, 'orchestrator', 'src');
const RUN_TESTS = join(HERE, 'run-tests.mjs');

/** Same family as the maintainers' pre-upload guard list. */
const INCLUDE = /inventory|coverage|english|owned|no-provider|\/imports\.test|parity|telemetry-v2|db-downgrade|policy|catalog|manifest|portab|boundary|registry|messages/;
/** Local Windows noise; green under Linux CI. */
const EXCLUDE = /containers-policy\.test|owned-http\.test/;

/**
 * Relative paths under orchestrator/ of the guard test files (posix separators).
 * @param {string} [srcDir]
 * @returns {string[]}
 */
export function listDaemonGuardTests(srcDir = ORCH_SRC) {
  const out = [];
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!name.endsWith('.test.ts')) continue;
      const rel = relative(join(srcDir, '..'), full).split('\\').join('/');
      if (!INCLUDE.test(rel) || EXCLUDE.test(rel)) continue;
      out.push(rel);
    }
  }
  walk(srcDir);
  return out.sort();
}

function main(argv) {
  const listOnly = argv.includes('--list');
  const files = listDaemonGuardTests();
  if (files.length === 0) {
    console.error('[daemon-guards] no guard test files matched under orchestrator/src');
    process.exit(2);
  }
  if (listOnly) {
    for (const f of files) console.log(f);
    return;
  }
  const child = spawn(process.execPath, [RUN_TESTS, ...files], {
    cwd: join(ROOT, 'orchestrator'),
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code, signal) => {
    if (signal) process.exit(1);
    process.exit(code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
