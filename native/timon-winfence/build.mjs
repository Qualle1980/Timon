#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Builds timon-winfence, the Windows mission launcher (src/main.rs), as one
// statically linked executable (`+crt-static`: no Visual C++ runtime needed).
//
//   node native/timon-winfence/build.mjs [--out FILE] [--optional]
//
// Output: native/timon-winfence/build/win32-x64/timon-winfence.exe, where the
// daemon of a source checkout looks for it (orchestrator/src/host/
// windows-fence-binary.ts), or FILE with --out. The crate has no dependency:
// `cargo build --release --locked --offline` never reaches the network.
//
// Cargo: $TIMON_WINFENCE_CARGO, else `cargo` on PATH. --optional reports a
// missing cargo, or a machine that is not Windows x64, and exits 0: the
// launcher is a bonus there, and the daemon reports the fence as unsupported.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
import { arch as hostArch, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const WINFENCE_SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
export const WINFENCE_ARCHES = ['x64'];

/** Where a source checkout keeps the launcher. */
export function winfenceBuildOutput(arch = 'x64', dir = WINFENCE_SOURCE_DIR) {
  return join(dir, 'build', `win32-${arch}`, 'timon-winfence.exe');
}

export function cargoCommand(env = process.env) {
  return env.TIMON_WINFENCE_CARGO || 'cargo';
}

/** RUSTFLAGS with the static C runtime added to what the caller already set. */
export function winfenceRustflags(env = process.env) {
  return [env.RUSTFLAGS, '-C target-feature=+crt-static'].filter(Boolean).join(' ');
}

function available(cargo) {
  try {
    execFileSync(cargo, ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** Builds and copies the launcher; returns the output path, or null when cargo is missing. */
export function buildWinfence(out = winfenceBuildOutput(), { env = process.env, log = console.log } = {}) {
  const cargo = cargoCommand(env);
  if (!available(cargo)) return null;
  execFileSync(cargo, ['build', '--release', '--locked', '--offline'], {
    cwd: WINFENCE_SOURCE_DIR,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...env, RUSTFLAGS: winfenceRustflags(env) },
  });
  const built = join(WINFENCE_SOURCE_DIR, 'target', 'release', 'timon-winfence.exe');
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(built, out);
  // The copy must run here: a launcher that cannot even print its version is no launcher.
  execFileSync(out, ['--version'], { stdio: 'ignore', windowsHide: true });
  log(`[timon-winfence] win32-x64: ${out} (${statSync(out).size} bytes)`);
  return out;
}

function parseArgs(argv) {
  const opts = { out: null, optional: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--optional') opts.optional = true;
    else if (flag === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${flag}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (platform() !== 'win32' || !WINFENCE_ARCHES.includes(hostArch())) {
    const message = `[timon-winfence] not built: Windows ${WINFENCE_ARCHES.join('/')} only (this is ${platform()}-${hostArch()})`;
    if (opts.optional) { console.log(message); return; }
    throw new Error(message);
  }
  if (buildWinfence(opts.out ?? winfenceBuildOutput())) return;
  const message = `[timon-winfence] cargo not found (${cargoCommand()})`;
  if (opts.optional) { console.warn(`${message}: skipped`); return; }
  throw new Error(`${message}. Install Rust (rustup, stable-x86_64-pc-windows-msvc).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
