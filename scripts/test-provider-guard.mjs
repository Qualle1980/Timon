/**
 * Test preload set by scripts/run-tests.mjs in NODE_OPTIONS: no Node process of
 * a test run starts a provider CLI installed on this machine.
 *
 * Why: on 24/11/2026 a mission test put the real `spawn` back while a turn
 * could still switch to another backend, and the operator's codex started with
 * the operator's account. Each test replaces its own spawn; this is the floor
 * under all of them. CI has no such CLI, so only a developer machine shows it.
 *
 * A blocked start fails the way a missing program does (ENOENT): that is what
 * the same test sees on CI. A double is a program a test wrote under the temp
 * directory, or a fixture of this repository: those start as usual.
 *
 * Contract limit: the program itself, or the first word of a shell command. A
 * script that starts a CLI further down is not read.
 */
import cp from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const CLIS = new Set([
  'claude', 'codex', 'grok', 'gemini', 'copilot', 'opencode', 'pi', 'cursor-agent', 'ollama', 'kimi', 'qwen', 'vibe',
]);
const SHELLS = new Set(['cmd', 'sh', 'bash', 'zsh', 'dash', 'powershell', 'pwsh']);
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const LOADED = Symbol.for('timon.test-provider-guard');

const nameOf = (file) => basename(file.replaceAll('\\', '/')).toLowerCase().replace(/\.(exe|cmd|bat|ps1|com)$/, '');

function real(path) {
  try { return realpathSync.native(path); } catch { return resolve(path); }
}

function inside(path, root) {
  const [a, b] = WIN ? [path.toLowerCase(), root.toLowerCase()] : [path, root];
  return a.startsWith(b.endsWith(sep) ? b : b + sep);
}

/** The file the OS would run, or null when there is none. */
function resolveProgram(file, { env, cwd } = {}) {
  const exts = WIN ? ['.exe', '.cmd', '.bat', '.ps1', '.com', ''] : [''];
  const base = resolve(cwd instanceof URL ? fileURLToPath(cwd) : String(cwd ?? process.cwd()));
  const path = Object.entries(env ?? process.env).find(([k]) => (WIN ? k.toUpperCase() : k) === 'PATH')?.[1] ?? '';
  const found = isAbsolute(file) || /[\\/]/.test(file);
  const dirs = found ? [''] : [...(WIN ? [base] : []), ...String(path).split(delimiter).filter(Boolean)];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = resolve(base, dir, file + ext);
      if (statSync(full, { throwIfNoEntry: false })?.isFile()) return full;
    }
  }
  return null;
}

function isDouble(full) {
  const target = real(full);
  const temps = [process.env.TIMON_TEST_REAL_TMPDIR, tmpdir()].filter(Boolean).map(real);
  if (temps.some((t) => inside(target, t))) return true;
  return inside(target, real(REPO)) && !target.split(sep).includes('node_modules');
}

/** The installed provider CLI that `file args` would start, or null. */
export function blockedProgram(file, args = [], options = {}) {
  let program = String(file);
  if (SHELLS.has(nameOf(program))) {
    const at = args.findIndex((a) => /^(\/c|-[a-z]*c|-command)$/i.test(String(a)));
    if (at < 0) return null;
    // `cmd /d /s /c ""C:\a b\codex.cmd" exec"`: the first word, its quotes dropped.
    const line = args.slice(at + 1).join(' ').trim().replace(/^"(?=")/, '');
    const word = /^"([^"]+)"|^'([^']+)'|^((?:\^.|[^\s^"])+)|^"([^\s"]+)/.exec(line);
    program = (word?.slice(1).find(Boolean) ?? '').replace(/\^/g, '');
  }
  if (!CLIS.has(nameOf(program))) return null;
  const full = resolveProgram(program, options);
  return full && !isDouble(full) ? full : null;
}

function refuse(full) {
  const name = nameOf(full);
  process.stderr.write(`[run-tests] a test tried to start the installed ${name}; it was not started (scripts/test-provider-guard.mjs)\n`);
  return join(tmpdir(), 'timon-test-blocked', name);
}

if (process.env.TIMON_TEST_RSS_DIR && !globalThis[LOADED]) {
  globalThis[LOADED] = true;

  // Every async start (spawn, exec, execFile, fork) ends here, whatever name imported it.
  const start = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function guardedSpawn(options) {
    const pairs = options?.envPairs?.map((p) => [p.slice(0, p.indexOf('=', 1)), p.slice(p.indexOf('=', 1) + 1)]);
    const env = pairs && Object.fromEntries(pairs);
    const full = options?.file
      ? blockedProgram(options.file, options.args?.slice(1) ?? [], { env, cwd: options.cwd }) : null;
    return start.call(this, full ? { ...options, file: refuse(full) } : options);
  };

  for (const name of ['spawnSync', 'execFileSync']) {
    const run = cp[name];
    cp[name] = (file, ...rest) => {
      const [args, options] = Array.isArray(rest[0]) ? [rest[0], rest[1] ?? {}] : [[], rest[0] ?? {}];
      const full = options.shell
        ? blockedProgram('sh', ['-c', [file, ...args].join(' ')], options) : blockedProgram(file, args, options);
      return full ? run(refuse(full), args, { ...options, shell: false }) : run(file, ...rest);
    };
  }
  const execSync = cp.execSync;
  cp.execSync = (command, options = {}) => {
    const full = blockedProgram('sh', ['-c', command], options);
    return full ? cp.execFileSync(refuse(full), [], { ...options, shell: false }) : execSync(command, options);
  };
  syncBuiltinESMExports();
}
