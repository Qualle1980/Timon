/**
 * Codex account usage through the official `codex app-server` (JSON-RPC over
 * stdio). The probe never reads `auth.json` and never calls the network: tests
 * drive a stand-in Node script instead of the real `codex` binary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  normalizeCodexUsage,
  windowsByDuration,
  createCodexUsage,
} from '../../official-providers/provider-codex/lib/usage.js';
import { providerRuntime } from '../backends/provider-runtime.js';

const FIVE_HOUR = 1_786_636_800;
const WEEKLY = 1_787_221_536;

test('normalises app-server windows by duration and keeps the resets', () => {
  const usage = normalizeCodexUsage({
    rateLimits: {
      primary: { usedPercent: 6, windowDurationMins: 10_080, resetsAt: WEEKLY },
      secondary: { usedPercent: 27, windowDurationMins: 300, resetsAt: FIVE_HOUR },
    },
  });

  assert.deepEqual(usage, {
    windows: {
      seven_day: { utilization: 6, resets_at: '2026-08-20T10:25:36.000Z' },
      five_hour: { utilization: 27, resets_at: '2026-08-13T16:00:00.000Z' },
    },
    extra: null,
  });
});

test('the codex bucket wins over the legacy single view', () => {
  const found = windowsByDuration({
    rateLimits: {
      primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: FIVE_HOUR },
    },
    rateLimitsByLimitId: {
      codex: {
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: FIVE_HOUR },
        secondary: { usedPercent: 4, windowDurationMins: 10_080, resetsAt: WEEKLY },
      },
    },
  });
  assert.equal(found.get(300)?.usedPercent, 12);
  assert.equal(found.get(10_080)?.usedPercent, 4);
});

test('ignores a missing or invalid window instead of making up a zero', () => {
  const usage = normalizeCodexUsage({
    rateLimits: {
      primary: null,
      secondary: { usedPercent: 'unknown', windowDurationMins: 300 },
    },
  });
  assert.deepEqual(usage, { windows: { five_hour: null }, extra: null });
});

/** Minimal services: production uses `binary.converse`; these tests pass `codexCommand`. */
function services() {
  return {
    runtime: providerRuntime,
    binary: {
      async converse() {
        throw new Error('tests must pass codexCommand; never start the real codex');
      },
    },
  };
}

/** Stand-in app-server script. Behaviour is selected by env (FAKE_*). */
function writeFakeAppServer(dir: string): string {
  const script = join(dir, 'fake-codex-app-server.mjs');
  writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

if (process.env.FAKE_COUNT_FILE) appendFileSync(process.env.FAKE_COUNT_FILE, 'x');
if (process.env.FAKE_PID_FILE) writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
if (process.env.FAKE_ENV_FILE) {
  writeFileSync(process.env.FAKE_ENV_FILE, JSON.stringify({
    CODEX_HOME: process.env.CODEX_HOME ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    CODEX_API_KEY: process.env.CODEX_API_KEY ?? null,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null,
  }));
}

if (!process.argv.includes('app-server')) process.exit(2);

const mode = process.env.FAKE_MODE || 'ok';
if (mode === 'hang') {
  setInterval(() => {}, 60_000);
} else {
  const answer = () => {
    try { return JSON.parse(process.env.FAKE_RATE_LIMITS || '{}'); }
    catch { return {}; }
  };
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === 'initialize' && m.id != null) {
      process.stdout.write(JSON.stringify({ id: m.id, result: { ok: true } }) + '\\n');
    } else if (m.method === 'account/rateLimits/read' && m.id != null) {
      if (mode === 'error') {
        process.stdout.write(JSON.stringify({ id: m.id, error: { code: -32000, message: 'boom' } }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ id: m.id, result: answer() }) + '\\n');
      }
    }
  });
}
`);
  try { chmodSync(script, 0o755); } catch { /* Windows */ }
  return script;
}

const FIXTURES = mkdtempSync(join(tmpdir(), 'timon-codex-usage-fake-'));
const FAKE_SCRIPT = writeFakeAppServer(FIXTURES);
const NODE = process.execPath;

function rateLimitsJson(fiveHour = 42, weekly = 6): string {
  return JSON.stringify({
    rateLimits: {
      primary: { usedPercent: fiveHour, windowDurationMins: 300, resetsAt: FIVE_HOUR },
      secondary: { usedPercent: weekly, windowDurationMins: 10_080, resetsAt: WEEKLY },
    },
  });
}

async function withFakeEnv<T>(extra: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(extra)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  // Witness keys that must be stripped before they reach the stand-in.
  previous.OPENAI_API_KEY = process.env.OPENAI_API_KEY;
  previous.CODEX_API_KEY = process.env.CODEX_API_KEY;
  previous.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
  process.env.OPENAI_API_KEY = 'leak-openai';
  process.env.CODEX_API_KEY = 'leak-codex';
  process.env.OPENROUTER_API_KEY = 'leak-openrouter';
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function probeOpts(timeoutMs?: number) {
  return {
    force: true as const,
    timeoutMs,
    codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]],
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('successful app-server answer → percentages and reset', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const usage = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(42, 6) }, () =>
    getCodexUsage(probeOpts()));
  assert.equal(usage.windows.five_hour?.utilization, 42);
  assert.equal(usage.windows.seven_day?.utilization, 6);
  assert.equal(usage.windows.five_hour?.resets_at, '2026-08-13T16:00:00.000Z');
  assert.equal(usage.windows.seven_day?.resets_at, '2026-08-20T10:25:36.000Z');
});

test('timeout → unknown, and the process is ended', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const pidFile = join(FIXTURES, `pid-${Date.now()}`);
  await assert.rejects(
    withFakeEnv({ FAKE_MODE: 'hang', FAKE_PID_FILE: pidFile }, () => getCodexUsage(probeOpts(400))),
    (error: Error) => error.message === 'Codex usage unavailable',
  );
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0, `pid file: ${pid}`);
  // Give the killer a moment after the reject settles.
  const deadline = Date.now() + 3_000;
  while (alive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(alive(pid), false, `stand-in pid ${pid} must be gone after timeout`);
});

test('missing binary → unknown', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  await assert.rejects(
    getCodexUsage({
      force: true,
      codexCommand: [join(FIXTURES, 'no-such-codex-binary'), 'ignored'] as [string, ...string[]],
    }),
    (error: Error) => error.message === 'Codex usage unavailable',
  );
});

test('RPC error → unknown, never 0 % or free', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  await assert.rejects(
    withFakeEnv({ FAKE_MODE: 'error' }, () => getCodexUsage(probeOpts())),
    (error: Error) => {
      assert.equal(error.message, 'Codex usage unavailable');
      assert.doesNotMatch(error.message, /0\s*%|free/i);
      return true;
    },
  );
});

test('no auth.json read and no fetch call', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();

  // The module must not use the old path: no credential-file read, no wham URL, no fetch.
  const source = readFileSync(new URL('../../official-providers/provider-codex/lib/usage.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /auth\.json|readFileSync|wham\/usage|chatgpt\.com\/backend-api|\bfetch\b/);

  const originalFetch = globalThis.fetch;
  let fetched = false;
  globalThis.fetch = (async () => {
    fetched = true;
    throw new Error('fetch must not be called');
  }) as typeof fetch;

  // No auth.json anywhere the probe could look: CODEX_AUTH_DIR is an empty temp folder.
  const emptyHome = mkdtempSync(join(tmpdir(), 'timon-codex-no-auth-'));
  const previousAuth = process.env.CODEX_AUTH_DIR;
  process.env.CODEX_AUTH_DIR = emptyHome;
  try {
    const usage = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(11, 2) }, () =>
      getCodexUsage(probeOpts()));
    assert.equal(usage.windows.five_hour?.utilization, 11);
    assert.equal(fetched, false, 'fetch must not be called');
  } finally {
    globalThis.fetch = originalFetch;
    if (previousAuth === undefined) delete process.env.CODEX_AUTH_DIR;
    else process.env.CODEX_AUTH_DIR = previousAuth;
  }
});

test('API keys are cleared for the app-server child', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const envFile = join(FIXTURES, `env-${Date.now()}.json`);
  await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(), FAKE_ENV_FILE: envFile }, () =>
    getCodexUsage(probeOpts()));
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as {
    OPENAI_API_KEY: string | null;
    CODEX_API_KEY: string | null;
    OPENROUTER_API_KEY: string | null;
    CODEX_HOME: string | null;
  };
  assert.equal(seen.OPENAI_API_KEY, '');
  assert.equal(seen.CODEX_API_KEY, '');
  assert.equal(seen.OPENROUTER_API_KEY, '');
  assert.ok(seen.CODEX_HOME, 'CODEX_HOME is set for the ChatGPT login');
});

test('an account probe uses that account directory as CODEX_HOME', async () => {
  const { getCodexAccountUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const dir = mkdtempSync(join(tmpdir(), 'timon-codex-account-home-'));
  const envFile = join(FIXTURES, `account-env-${Date.now()}.json`);
  const usage = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(22, 3), FAKE_ENV_FILE: envFile }, () =>
    getCodexAccountUsage(dir, probeOpts()));
  assert.equal(usage.windows.five_hour?.utilization, 22);
  const seen = JSON.parse(readFileSync(envFile, 'utf8')) as { CODEX_HOME: string };
  assert.equal(seen.CODEX_HOME, dir);
});

test('two simultaneous probes share one app-server start', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const countFile = join(FIXTURES, `starts-${Date.now()}`);
  writeFileSync(countFile, '');
  await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(64, 1), FAKE_COUNT_FILE: countFile }, async () => {
    const opts = { codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]] };
    const [a, b] = await Promise.all([getCodexUsage(opts), getCodexUsage(opts)]);
    assert.deepEqual(a.windows, b.windows);
    assert.equal(readFileSync(countFile, 'utf8').length, 1);
  });
});

test('a reading carries the time it was made, a cached one included', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const countFile = join(FIXTURES, `cache-${Date.now()}`);
  writeFileSync(countFile, '');
  await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(7, 1), FAKE_COUNT_FILE: countFile }, async () => {
    const opts = { codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]] };
    const before = Date.now();
    const first = await getCodexUsage(opts) as { read_at?: string };
    assert.ok(first.read_at && Date.parse(first.read_at) >= before);
    await new Promise((r) => setTimeout(r, 15));
    const cached = await getCodexUsage(opts) as { read_at?: string };
    assert.equal(readFileSync(countFile, 'utf8').length, 1, 'served from the cache');
    assert.equal(cached.read_at, first.read_at);
  });
});

test('an outage is cached briefly, and force asks again', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  await withFakeEnv({ FAKE_MODE: 'error' }, async () => {
    const opts = { codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]] };
    await assert.rejects(getCodexUsage(opts), /Codex usage unavailable/);
    await assert.rejects(getCodexUsage(opts), /Codex usage unavailable/);
  });
  const usage = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(42, 6) }, () =>
    getCodexUsage(probeOpts()));
  assert.equal(usage.windows.five_hour?.utilization, 42);
});
