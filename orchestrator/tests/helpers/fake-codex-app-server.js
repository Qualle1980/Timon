/**
 * Stand-in `codex app-server` for usage-probe tests. Never the real Codex CLI.
 *
 * Answers come from, in order:
 * 1. `FAKE_*` environment variables (when the child inherits them — `codexCommand` tests),
 * 2. `fake-answers.json` next to this script (when started through `binary.converse` /
 *    a PATH shim, which only gets the system whitelist).
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';

/**
 * @param {string} dir
 * @returns {string} absolute path of the stand-in script
 */
export function writeFakeCodexAppServer(dir) {
  const script = join(dir, 'fake-codex-app-server.mjs');
  writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const here = dirname(fileURLToPath(import.meta.url));
const answersFile = join(here, 'fake-answers.json');
const fromFile = () => {
  try { return existsSync(answersFile) ? JSON.parse(readFileSync(answersFile, 'utf8')) : {}; }
  catch { return {}; }
};
const answer = (name, fallback) => {
  if (process.env[name]) {
    try { return JSON.parse(process.env[name]); } catch { /* fall through */ }
  }
  const file = fromFile();
  return name in file ? file[name] : fallback;
};

// The daemon asks a provider's program who it is before it talks to it; not an app-server start.
if (process.argv.includes('--version')) {
  console.log('codex-cli 0.0.0');
  process.exit(0);
}

if (process.env.FAKE_COUNT_FILE || fromFile().FAKE_COUNT_FILE) {
  appendFileSync(process.env.FAKE_COUNT_FILE || fromFile().FAKE_COUNT_FILE, 'x');
}
const pidFile = process.env.FAKE_PID_FILE || fromFile().FAKE_PID_FILE;
if (pidFile) writeFileSync(pidFile, String(process.pid));
const envFile = process.env.FAKE_ENV_FILE || fromFile().FAKE_ENV_FILE;
if (envFile) {
  writeFileSync(envFile, JSON.stringify({
    CODEX_HOME: process.env.CODEX_HOME ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    CODEX_API_KEY: process.env.CODEX_API_KEY ?? null,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null,
  }));
}

if (!process.argv.includes('app-server')) process.exit(2);

const mode = process.env.FAKE_MODE || fromFile().FAKE_MODE || 'ok';
if (mode === 'hang') {
  setInterval(() => {}, 60_000);
} else {
  const rl = readline.createInterface({ input: process.stdin });
  let initializeReplySent = false;
  let initializedNotify = false;
  rl.on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === 'initialize' && m.id != null) {
      process.stdout.write(JSON.stringify({ id: m.id, result: { ok: true } }) + '\\n', () => {
        initializeReplySent = true;
      });
    } else if (m.method === 'initialized') {
      if (initializeReplySent) initializedNotify = true;
    } else if (m.method === 'account/rateLimits/read' && m.id != null) {
      if (!initializeReplySent || !initializedNotify) {
        process.stdout.write(JSON.stringify({ id: m.id, error: { code: -32002, message: 'not initialized' } }) + '\\n');
      } else if (mode === 'error') {
        process.stdout.write(JSON.stringify({ id: m.id, error: { code: -32000, message: 'boom' } }) + '\\n');
      } else if (mode === 'not_signed_in') {
        process.stdout.write(JSON.stringify({
          id: m.id,
          error: { code: -32600, message: 'codex account authentication required to read rate limits' },
        }) + '\\n');
      } else {
        const result = answer('FAKE_RATE_LIMITS', {});
        process.stdout.write(JSON.stringify({ id: m.id, result }) + '\\n');
      }
    }
  });
}
`);
  try { chmodSync(script, 0o755); } catch { /* Windows */ }
  return script;
}

/**
 * @param {string} scriptDir directory that holds the stand-in (and `fake-answers.json`)
 * @param {Record<string, unknown>} answers
 */
export function writeFakeAnswers(scriptDir, answers) {
  writeFileSync(join(scriptDir, 'fake-answers.json'), JSON.stringify(answers));
}

/**
 * @param {string} script
 * @returns {[string, string]}
 */
export function fakeCodexCommand(script) {
  return [process.execPath, script];
}

/**
 * @param {number} [fiveHour]
 * @param {number} [weekly]
 * @param {number} [fiveHourReset]
 * @param {number} [weeklyReset]
 */
export function fakeRateLimits(
  fiveHour = 42,
  weekly = 6,
  fiveHourReset = 1_786_636_800,
  weeklyReset = 1_787_221_536,
) {
  return {
    rateLimits: {
      primary: { usedPercent: fiveHour, windowDurationMins: 300, resetsAt: fiveHourReset },
      secondary: { usedPercent: weekly, windowDurationMins: 10_080, resetsAt: weeklyReset },
    },
  };
}

/** @param {number} [fiveHour] @param {number} [weekly] */
export function fakeRateLimitsJson(fiveHour = 42, weekly = 6) {
  return JSON.stringify(fakeRateLimits(fiveHour, weekly));
}

/**
 * Install a `codex` / `codex.cmd` shim on PATH that runs the stand-in script.
 * @param {string} dir
 * @param {string} script
 * @returns {() => void} restore PATH
 */
export function installFakeCodexOnPath(dir, script) {
  const previous = process.env.PATH ?? '';
  if (process.platform === 'win32') {
    // The shape of an npm shim: the only `.cmd` the daemon starts to check a provider's program
    // (`resolveNpmShim`). A hand-written batch file is refused before the stand-in is reached.
    const beside = relative(dir, script);
    const body = beside && !beside.startsWith('..') && !isAbsolute(beside)
      ? `@ECHO off\r\nnode "%~dp0\\${beside}" %*\r\n`
      : `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`;
    writeFileSync(join(dir, 'codex.cmd'), body);
    writeFileSync(join(dir, 'codex.bat'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    const shim = join(dir, 'codex');
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
    try { chmodSync(shim, 0o755); } catch { /* ignore */ }
  }
  process.env.PATH = `${dir}${delimiter}${previous}`;
  return () => { process.env.PATH = previous; };
}
