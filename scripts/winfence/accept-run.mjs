/**
 * Invoked by accept.mjs under `node --import tsx` with cwd = orchestrator.
 * Runs the self-test against --home and writes the protocol to --out.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { release as osRelease } from 'node:os';
import { dirname, join } from 'node:path';
import {
  acceptWinfence,
  formatAcceptanceProtocol,
  runSelfTest,
} from '../../orchestrator/src/host/windows-acceptance.ts';

function flag(argv, name) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
}

const argv = process.argv.slice(2);
const home = flag(argv, 'home');
const runC = flag(argv, 'run-c') || null;
const out = flag(argv, 'out');
if (!home || !out) {
  process.stderr.write('accept-run: --home and --out required\n');
  process.exit(2);
}

const manifestPath = join(home, 'winfence', 'manifest.json');
const bindingPath = join(home, 'winfence', 'binding.json');
const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
};

const deps = {
  timonHome: () => home,
  readManifest: () => readJson(manifestPath),
  readBinding: () => readJson(bindingPath),
  windowsBuild: () => {
    const rel = String(osRelease());
    return rel.split('.')[2] || rel;
  },
  protectedPaths: () => [home],
  sha256File: (path) => {
    try {
      return createHash('sha256').update(readFileSync(path)).digest('hex');
    } catch { return null; }
  },
  callerAllowed: () => !process.env.TIMON_MISSION_ID,
  runCProtocol: runC,
};

const report = await runSelfTest(deps);
const protocol = formatAcceptanceProtocol(report);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, protocol, { mode: 0o600 });
process.stdout.write(protocol);

if (runC) {
  const result = await acceptWinfence(deps);
  if (!result.written) {
    process.stderr.write(`accept-run: binding not written (${result.reason})\n`);
    process.exit(1);
  }
  process.stdout.write(`binding written: ${bindingPath}\n`);
} else if (!report.ok) {
  process.exit(1);
}

// Silence unused import guard when only reporting.
void existsSync;
