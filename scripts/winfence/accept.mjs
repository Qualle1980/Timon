#!/usr/bin/env node
/**
 * Thin shell for the Windows fence acceptance protocol (P16d-8 / plan Risiko 4).
 *
 * Writes PASS/FAIL per check, launcher hash and Windows build under reviews/.
 * Does NOT touch the operator's real TIMON_HOME unless --home is given; prefer
 * a throwaway home. Never run this against a live home from an agent.
 *
 *   node scripts/winfence/accept.mjs --home <dir> [--run-c <protocol>] [--out <file>]
 *
 * Uses the orchestrator's tsx loader (same pattern as export-plan.mjs) without
 * spawnSync: the child is started with spawn and awaited.
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const ORCH = join(ROOT, 'orchestrator');
const RUNNER = join(HERE, 'accept-run.mjs');

function flag(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
}

const argv = process.argv.slice(2);
const home = flag(argv, 'home');
const runC = flag(argv, 'run-c');
const out = flag(argv, 'out') || join(ROOT, 'reviews', `winfence-accept-${Date.now()}.txt`);

if (!home) {
  process.stderr.write('usage: node scripts/winfence/accept.mjs --home <TIMON_HOME> [--run-c <protocol>] [--out <file>]\n');
  process.exit(2);
}

const childArgv = [
  '--import', 'tsx',
  RUNNER,
  '--home', home,
  ...(runC ? ['--run-c', runC] : []),
  '--out', out,
];

mkdirSync(dirname(out), { recursive: true });

const child = spawn(process.execPath, childArgv, {
  cwd: ORCH,
  env: { ...process.env, TIMON_HOME: home },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});

let stdout = '';
let stderr = '';
child.stdout.on('data', (c) => { stdout += c; });
child.stderr.on('data', (c) => { stderr += c; });

child.on('error', (err) => {
  process.stderr.write(`accept.mjs: ${err.message}\n`);
  process.exit(1);
});

child.on('close', (code) => {
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  if (code === 0 && !stdout.includes('protocolDigest:')) {
    // Runner prints the protocol; also ensure the out file exists as a marker.
    try { writeFileSync(out, stdout || 'FAIL: empty protocol\n', { mode: 0o600 }); } catch { /* */ }
  }
  process.exit(code ?? 1);
});
