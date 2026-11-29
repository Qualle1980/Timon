/**
 * Codex account usage through the official `codex app-server` (JSON-RPC over
 * stdio). The probe never reads `auth.json` and never calls the network: tests
 * drive a stand-in Node script instead of the real `codex` binary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  normalizeCodexUsage,
  windowsByDuration,
  createCodexUsage,
  readRateLimitsFromConversation,
  codexProbeHome,
  isRateLimitsAuthError,
  capProbe,
} from '../../official-providers/provider-codex/lib/usage.js';
import { providerRuntime } from '../backends/provider-runtime.js';
import { isUsageNotSignedInError } from '../backends/usage-error.js';
import { homedir } from 'node:os';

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

test('300 minutes maps to five_hour (wrong: dropped or labelled seven_day)', () => {
  const usage = normalizeCodexUsage({
    rateLimits: {
      primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: FIVE_HOUR },
      secondary: { usedPercent: 2, windowDurationMins: 10_080, resetsAt: WEEKLY },
    },
  });
  assert.equal(usage.windows.five_hour?.utilization, 10);
  assert.equal(usage.windows.seven_day?.utilization, 2);
});

test('360 minutes maps to five_hour even beside a weekly window (wrong: becomes seven_day or is dropped)', () => {
  const alone = normalizeCodexUsage({
    rateLimits: {
      primary: { usedPercent: 33, windowDurationMins: 360, resetsAt: FIVE_HOUR },
    },
  });
  assert.equal(alone.windows.five_hour?.utilization, 33, '360 alone is five_hour');
  assert.equal(alone.windows.seven_day, undefined, '360 alone must not become seven_day');

  const withWeekly = normalizeCodexUsage({
    rateLimits: {
      primary: { usedPercent: 33, windowDurationMins: 360, resetsAt: FIVE_HOUR },
      secondary: { usedPercent: 7, windowDurationMins: 10_080, resetsAt: WEEKLY },
    },
  });
  assert.equal(withWeekly.windows.five_hour?.utilization, 33, '360 stays five_hour beside weekly');
  assert.equal(withWeekly.windows.seven_day?.utilization, 7);
});

test('incomplete canonical 300 must not erase a valid 360 five_hour (wrong: null wins by canonical precedence)', () => {
  const incomplete300 = { usedPercent: 10, windowDurationMins: 300, resetsAt: null };
  const valid360 = { usedPercent: 44, windowDurationMins: 360, resetsAt: FIVE_HOUR };

  const validFirst = normalizeCodexUsage({
    rateLimits: { primary: valid360, secondary: incomplete300 },
  });
  assert.equal(validFirst.windows.five_hour?.utilization, 44, '360 then incomplete 300');

  const incompleteFirst = normalizeCodexUsage({
    rateLimits: { primary: incomplete300, secondary: valid360 },
  });
  assert.equal(incompleteFirst.windows.five_hour?.utilization, 44, 'incomplete 300 then 360');
});

test('an incomplete codex-bucket 300 does not hide a complete legacy 300 (wrong: first entry per duration wins even when empty)', () => {
  const usage = normalizeCodexUsage({
    rateLimitsByLimitId: { codex: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null } } },
    rateLimits: { primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: FIVE_HOUR } },
  });
  assert.equal(usage.windows.five_hour?.utilization, 37);
});

test('10080 minutes maps to seven_day (wrong: five_hour)', () => {
  const usage = normalizeCodexUsage({
    rateLimits: {
      primary: { usedPercent: 8, windowDurationMins: 10_080, resetsAt: WEEKLY },
    },
  });
  assert.equal(usage.windows.seven_day?.utilization, 8);
  assert.equal(usage.windows.five_hour, undefined);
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
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

if (process.env.FAKE_COUNT_FILE) appendFileSync(process.env.FAKE_COUNT_FILE, 'x');
// Concurrency probe: each fake logs its start time (a hard kill on Windows skips exit handlers).
if (process.env.FAKE_START_LOG) appendFileSync(process.env.FAKE_START_LOG, Date.now() + '\\n');
const FAKE_DELAY_MS = Number(process.env.FAKE_DELAY_MS || 0);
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

// A per-account override (only in temp account folders made by the tests).
const modeFile = process.env.CODEX_HOME ? process.env.CODEX_HOME + '/fake-mode' : '';
const mode = (modeFile && existsSync(modeFile) ? readFileSync(modeFile, 'utf8').trim() : process.env.FAKE_MODE) || 'ok';
if (mode === 'hang') {
  setInterval(() => {}, 60_000);
} else {
  const answer = () => {
    try { return JSON.parse(process.env.FAKE_RATE_LIMITS || '{}'); }
    catch { return {}; }
  };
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
        setTimeout(() => process.stdout.write(JSON.stringify({ id: m.id, result: answer() }) + '\\n'), FAKE_DELAY_MS);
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

test('a timed-out probe does not leave the next queued account pending (wrong: the queue waits on the hung probe)', async () => {
  const { getCodexAccountUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const hungHome = mkdtempSync(join(tmpdir(), 'timon-codex-hung-'));
  writeFileSync(join(hungHome, 'fake-mode'), 'hang');
  const okHome = mkdtempSync(join(tmpdir(), 'timon-codex-after-hang-'));
  // Both are queued at once: the first hangs and times out, the second must still answer.
  const [hung, account] = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(33, 1) }, () =>
    Promise.allSettled([
      getCodexAccountUsage(hungHome, probeOpts(400)),
      getCodexAccountUsage(okHome, probeOpts(4_000)),
    ]));
  assert.equal(hung.status, 'rejected');
  assert.equal(account.status, 'fulfilled', String((account as PromiseRejectedResult).reason ?? ''));
  assert.equal((account as PromiseFulfilledResult<Awaited<ReturnType<typeof getCodexAccountUsage>>>).value.windows.five_hour?.utilization, 33);
});

test('a caller queued behind full slots answers within its own deadline, queue time included (wrong: it waits a wave per hung probe ahead)', async () => {
  const { getCodexAccountUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const homes = [0, 1, 2].map((k) => {
    const home = mkdtempSync(join(tmpdir(), `timon-codex-queue-${k}-`));
    writeFileSync(join(home, 'fake-mode'), 'hang');
    return home;
  });
  const keepAlive = setInterval(() => {}, 50);
  try {
    const started = Date.now();
    let thirdTook = -1;
    const [, , third] = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(33, 1) }, () =>
      Promise.allSettled([
        // Two callers hold both slots for about 4 s.
        getCodexAccountUsage(homes[0]!, probeOpts(4_000)),
        getCodexAccountUsage(homes[1]!, probeOpts(4_000)),
        // The third has 400 ms + 2 s grace from ITS start, and spends it in the queue.
        getCodexAccountUsage(homes[2]!, probeOpts(400)).finally(() => { thirdTook = Date.now() - started; }),
      ]));
    assert.equal(third.status, 'rejected');
    assert.ok(thirdTook >= 2_000 && thirdTook < 3_500, `the queued caller answered after ${thirdTook} ms`);
  } finally {
    clearInterval(keepAlive);
  }
});

test('a probe that never settles answers unavailable after its cap, counted from its start (wrong: the caller waits forever / the cap runs from enqueue)', async () => {
  const never = new Promise<never>(() => { /* a child that never emits exit */ });
  // capProbe's timer is unref'd (it must not hold the daemon open); keep the loop alive here.
  const keepAlive = setInterval(() => {}, 50);
  const started = Date.now();
  try {
    await assert.rejects(capProbe(never, 200), /Codex usage unavailable/);
  } finally {
    clearInterval(keepAlive);
  }
  const took = Date.now() - started;
  assert.ok(took >= 190 && took < 2_000, `cap after ${took} ms`);
  // A probe that answers in time keeps its answer.
  assert.equal(await capProbe(Promise.resolve(7), 200), 7);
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

test('probes of several accounts run two at a time (wrong: one per account at once, or strictly one after another)', async () => {
  const { getCodexAccountUsage, getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const startLog = join(mkdtempSync(join(tmpdir(), 'timon-codex-starts-')), 'starts');
  const homes = [1, 2, 3, 4, 5].map((n) => mkdtempSync(join(tmpdir(), `timon-codex-acct${n}-`)));
  const delayMs = 300;
  const results = await withFakeEnv(
    { FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(11, 1), FAKE_START_LOG: startLog, FAKE_DELAY_MS: String(delayMs) },
    () => Promise.all([getCodexUsage(probeOpts()), ...homes.map((home) => getCodexAccountUsage(home, probeOpts()))]),
  );
  assert.equal(results.length, 6);
  for (const usage of results) assert.equal(usage.windows.five_hour?.utilization, 11, 'every account answered');
  const starts = readFileSync(startLog, 'utf8').trim().split('\n').map(Number).sort((a, b) => a - b);
  assert.equal(starts.length, 6, 'one app-server per account');
  // Two at a time: a third start waits for an answer (>= delayMs after the start two places back),
  // and some pair starts together (strict one-by-one would space every start by delayMs).
  const third = starts.slice(2).map((t, i) => t - starts[i]);
  assert.ok(Math.min(...third) >= delayMs - 20, `starts two apart (ms): ${third.join(',')}`);
  const next = starts.slice(1).map((t, i) => t - starts[i]);
  assert.ok(Math.min(...next) < delayMs / 2, `some probes run side by side (ms): ${next.join(',')}`);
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

test('only a missing sign-in is not_signed_in, an auth outage stays unavailable (wrong: any "auth"/"session" text disconnects the gauge)', () => {
  assert.equal(isRateLimitsAuthError('codex account authentication required to read rate limits'), true);
  assert.equal(isRateLimitsAuthError('not signed in'), true);
  assert.equal(isRateLimitsAuthError('login required'), true);
  assert.equal(isRateLimitsAuthError('authentication service temporarily unavailable'), false);
  assert.equal(isRateLimitsAuthError('session store busy, retry'), false);
});

test('an outage is cached briefly, and force asks again (wrong: the second call starts another app-server)', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const countFile = join(mkdtempSync(join(tmpdir(), 'timon-codex-outage-')), 'count');
  await withFakeEnv({ FAKE_MODE: 'error', FAKE_COUNT_FILE: countFile }, async () => {
    const opts = { codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]] };
    await assert.rejects(getCodexUsage(opts), /Codex usage unavailable/);
    await assert.rejects(getCodexUsage(opts), /Codex usage unavailable/);
  });
  assert.equal(readFileSync(countFile, 'utf8').length, 1, 'the cached outage must not start a second app-server');
  const usage = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(42, 6) }, () =>
    getCodexUsage(probeOpts()));
  assert.equal(usage.windows.five_hour?.utilization, 42);
});

test('host probe uses CODEX_AUTH_DIR or ~/.codex (wrong: falls back to CODEX_HOME)', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const fakeHome = mkdtempSync(join(tmpdir(), 'timon-codex-sign-in-home-'));
  const otherHome = mkdtempSync(join(tmpdir(), 'timon-codex-other-home-'));
  const envFile = join(FIXTURES, `home-env-${Date.now()}.json`);
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    CODEX_HOME: process.env.CODEX_HOME,
    CODEX_AUTH_DIR: process.env.CODEX_AUTH_DIR,
  };
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.CODEX_HOME = otherHome;
  delete process.env.CODEX_AUTH_DIR;
  try {
    assert.equal(
      codexProbeHome(undefined),
      join(homedir(), '.codex'),
      'probe home must match mission auth (CODEX_AUTH_DIR else ~/.codex)',
    );
    assert.notEqual(codexProbeHome(undefined), otherHome, 'CODEX_HOME alone must not win');
    await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(9, 1), FAKE_ENV_FILE: envFile }, () =>
      getCodexUsage(probeOpts()));
    const seen = JSON.parse(readFileSync(envFile, 'utf8')) as { CODEX_HOME: string };
    assert.equal(seen.CODEX_HOME, join(homedir(), '.codex'));
    assert.notEqual(seen.CODEX_HOME, otherHome);

    // CODEX_AUTH_DIR set: the child must get exactly that folder (wrong: always ~/.codex).
    const authDir = mkdtempSync(join(tmpdir(), 'timon-codex-auth-dir-'));
    process.env.CODEX_AUTH_DIR = authDir;
    resetCodexUsageCache();
    const envFile2 = join(FIXTURES, `home-env2-${Date.now()}.json`);
    await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(9, 1), FAKE_ENV_FILE: envFile2 }, () =>
      getCodexUsage(probeOpts()));
    const seen2 = JSON.parse(readFileSync(envFile2, 'utf8')) as { CODEX_HOME: string };
    assert.equal(seen2.CODEX_HOME, authDir);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('successful cache lasts 60s (wrong: 5 min lifetime)', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const countFile = join(FIXTURES, `ttl-${Date.now()}`);
  writeFileSync(countFile, '');
  const t0 = 1_700_000_000_000;
  await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(15, 2), FAKE_COUNT_FILE: countFile }, async () => {
    const base = { codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]] };
    const first = await getCodexUsage({ ...base, now: t0 }) as { read_at?: string };
    const at59 = await getCodexUsage({ ...base, now: t0 + 59_000 }) as { read_at?: string };
    assert.equal(at59.read_at, first.read_at, 'reused at 59 s');
    assert.equal(readFileSync(countFile, 'utf8').length, 1, 'still one start at 59 s');
    const at61 = await getCodexUsage({ ...base, now: t0 + 61_000 }) as { read_at?: string };
    assert.notEqual(at61.read_at, first.read_at, 'refreshed at 61 s');
    assert.equal(readFileSync(countFile, 'utf8').length, 2, 'second start at 61 s');
  });
});

/** Broken handshake against the stand-in: expect refusal, never a rateLimits result. */
async function expectFakeRefusesRateLimits(
  script: string,
  sequence: Array<Record<string, unknown>>,
  opts: { pipeline?: boolean } = {},
): Promise<void> {
  const { spawnAppServerConversation } = await import('../../official-providers/provider-codex/lib/usage.js');
  const conversation = spawnAppServerConversation(NODE, [script, 'app-server'], {
    ...process.env,
    FAKE_MODE: 'ok',
    FAKE_RATE_LIMITS: rateLimitsJson(3, 1),
  }, 2_000);
  try {
    const pending = new Promise<never>((_resolve, reject) => {
      let buffer = '';
      const off = conversation.onData((chunk) => {
        buffer += Buffer.from(chunk).toString('utf8');
        let nl;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          let msg: { id?: number; result?: unknown; error?: { message?: string } };
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id === 2) {
            off();
            if (msg.error) {
              reject(new Error(msg.error.message ?? `RPC error without message (code ${String((msg.error as { code?: unknown }).code)})`));
              return;
            }
            reject(new Error('fake answered rateLimits without a complete handshake (wrong)'));
          }
        }
      });
      if (opts.pipeline) {
        conversation.write(sequence.map((message) => `${JSON.stringify(message)}\n`).join(''));
      } else {
        for (const message of sequence) conversation.write(`${JSON.stringify(message)}\n`);
      }
      void conversation.exited.then(() => reject(new Error('Codex usage unavailable')));
      setTimeout(() => reject(new Error('Codex usage unavailable')), 1_500).unref();
    });
    await assert.rejects(pending, (error: Error) => {
      // Only a protocol refusal counts; a timeout or a crashed fake must not pass.
      assert.match(error.message, /not initialized/i);
      return true;
    });
  } finally {
    await conversation.stop();
  }
}

test('a reader that skips initialize fails (wrong: fake answers rateLimits without handshake)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-codex-hs-'));
  await expectFakeRefusesRateLimits(writeFakeAppServer(dir), [{
    method: 'account/rateLimits/read',
    id: 2,
    params: { excludeResetCreditDetails: true },
  }]);
});

test('a reader that skips initialized fails (wrong: fake answers before initialized notification)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-codex-hs2-'));
  await expectFakeRefusesRateLimits(writeFakeAppServer(dir), [
    {
      method: 'initialize',
      id: 1,
      params: { clientInfo: { name: 'timon', title: 'TIMON', version: '0' } },
    },
    {
      method: 'account/rateLimits/read',
      id: 2,
      params: { excludeResetCreditDetails: true },
    },
  ]);
});

test('production reader waits for initialize before initialized+read (wrong: pipelined handshake)', async () => {
  const order: string[] = [];
  const listeners = new Set<(chunk: Uint8Array) => void>();
  let initReplied = false;
  let exitResolve: (value: unknown) => void = () => {};
  const conversation = {
    write(data: string | Uint8Array) {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      for (const line of text.split('\n').filter(Boolean)) {
        const msg = JSON.parse(line) as { method?: string; id?: number };
        if (msg.method === 'initialized' || msg.method === 'account/rateLimits/read') {
          assert.equal(initReplied, true, 'must not pipeline: wait for the initialize reply');
        }
        order.push(msg.method ?? `id:${msg.id}`);
        if (msg.method === 'initialize' && msg.id != null) {
          const initId = msg.id;
          setImmediate(() => {
            initReplied = true;
            const reply = Buffer.from(JSON.stringify({ id: initId, result: { ok: true } }) + '\n');
            for (const listener of [...listeners]) listener(reply);
          });
        } else if (msg.method === 'account/rateLimits/read' && msg.id != null) {
          const reply = Buffer.from(`${JSON.stringify({
            id: msg.id,
            result: {
              rateLimits: {
                primary: { usedPercent: 4, windowDurationMins: 300, resetsAt: FIVE_HOUR },
                secondary: { usedPercent: 5, windowDurationMins: 10_080, resetsAt: WEEKLY },
              },
            },
          })}\n`);
          for (const listener of [...listeners]) listener(reply);
        }
      }
    },
    onData(listener: (chunk: Uint8Array) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async stop() { exitResolve({ code: 0, signal: null }); },
    exited: new Promise((resolve) => { exitResolve = resolve; }),
  };
  const result = await readRateLimitsFromConversation(conversation);
  assert.ok(result);
  assert.deepEqual(order, ['initialize', 'initialized', 'account/rateLimits/read']);
});

test('rate-limit RPC without a session is not_signed_in (wrong: generic unavailable / stale figures)', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  await assert.rejects(
    withFakeEnv({ FAKE_MODE: 'not_signed_in' }, () => getCodexUsage(probeOpts())),
    (error: unknown) => {
      assert.equal(isUsageNotSignedInError(error), true, 'must be typed not_signed_in');
      return true;
    },
  );
});

test('a "not signed in" answer is reused for a short while, so the next poll shows the sign-in hint (wrong: every poll re-probes and the row stays "still measuring")', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const t0 = 1_700_000_000_000;
  const unforced = (now: number) => ({ ...probeOpts(), force: false, now });
  const notSignedIn = (error: unknown) => isUsageNotSignedInError(error);
  await assert.rejects(withFakeEnv({ FAKE_MODE: 'not_signed_in' }, () => getCodexUsage(unforced(t0))), notSignedIn);
  // Signed in meanwhile; within the short window the answer is reused without a probe.
  await assert.rejects(withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(10, 1) }, () => getCodexUsage(unforced(t0 + 10_000))), notSignedIn);
  // After it, or forced (the ↻), the sign-in shows.
  const later = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(10, 1) }, () => getCodexUsage(unforced(t0 + 16_000)));
  assert.equal(later.windows.five_hour?.utilization, 10);
  resetCodexUsageCache();
  await assert.rejects(withFakeEnv({ FAKE_MODE: 'not_signed_in' }, () => getCodexUsage(unforced(t0))), notSignedIn);
  const forced = await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(12, 1) }, () => getCodexUsage({ ...probeOpts(), now: t0 + 1_000 }));
  assert.equal(forced.windows.five_hour?.utilization, 12);
});

test('cache time is the probe completion, not its start (wrong: TTL and read_at dated from start)', async () => {
  const { getCodexUsage, resetCodexUsageCache } = createCodexUsage(services());
  resetCodexUsageCache();
  const countFile = join(FIXTURES, `clock-${Date.now()}`);
  writeFileSync(countFile, '');
  let ticks = 0;
  const clock = () => {
    ticks += 1;
    // First call = cache miss check / start; second = completion after load.
    return ticks === 1 ? 1_700_000_000_000 : 1_700_000_025_000;
  };
  await withFakeEnv({ FAKE_MODE: 'ok', FAKE_RATE_LIMITS: rateLimitsJson(19, 3), FAKE_COUNT_FILE: countFile }, async () => {
    const first = await getCodexUsage({
      codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]],
      now: clock,
    }) as { read_at?: string };
    assert.equal(first.read_at, new Date(1_700_000_025_000).toISOString(), 'read_at is completion time');
    // 59 s after completion still reuses; 59 s after start would have expired if start were used.
    const reused = await getCodexUsage({
      codexCommand: [NODE, FAKE_SCRIPT] as [string, ...string[]],
      now: 1_700_000_025_000 + 59_000,
    }) as { read_at?: string };
    assert.equal(reused.read_at, first.read_at, 'still cached 59 s after completion');
    assert.equal(readFileSync(countFile, 'utf8').length, 1);
  });
});

const PIPELINE_HANDSHAKE = [
  {
    method: 'initialize',
    id: 1,
    params: { clientInfo: { name: 'timon', title: 'TIMON', version: '0' } },
  },
  { method: 'initialized' },
  {
    method: 'account/rateLimits/read',
    id: 2,
    params: { excludeResetCreditDetails: true },
  },
];

test('inline fake refuses a pipelined handshake before the initialize reply is flushed (wrong: accepts same-write lines)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-codex-pipeline-inline-'));
  await expectFakeRefusesRateLimits(writeFakeAppServer(dir), PIPELINE_HANDSHAKE, { pipeline: true });
});

test('helper fake refuses a pipelined handshake before the initialize reply is flushed (wrong: accepts same-write lines)', async () => {
  const { writeFakeCodexAppServer } = await import('../../tests/helpers/fake-codex-app-server.js');
  const dir = mkdtempSync(join(tmpdir(), 'timon-codex-pipeline-helper-'));
  await expectFakeRefusesRateLimits(writeFakeCodexAppServer(dir), PIPELINE_HANDSHAKE, { pipeline: true });
});
