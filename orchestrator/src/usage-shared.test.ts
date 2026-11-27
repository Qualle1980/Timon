/**
 * One quota, one reader (P12-Q): ChatGPT Plan and Codex draw on the same ChatGPT
 * pool, so the plan entry reuses the Codex probe instead of reading it a second
 * way. Nothing here contacts the network: `fetch` is a stub, the Codex sign-in a
 * file in a temporary folder. Each test names the wrong variant it catches.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
await mountOfficialProviders();
const { registerProfile } = await import('./backends/registry.js');
const { catalogBackend } = await import('./backends/catalog.js');
const { CHATGPT_PLAN_PROFILE } = await import('../official-providers/provider-chatgpt-plan/lib/profile.js');

test('the ChatGPT Plan profile reads its usage from codex (wrong: a second reader for the same pool)', () => {
  assert.equal((CHATGPT_PLAN_PROFILE as { usageFrom?: string }).usageFrom, 'codex');
});

test('a profile with usageFrom reaches the catalogue and counts as measurable (wrong: listed as "no probe")', () => {
  const release = registerProfile('usage-shared-witness', {
    id: 'shared-witness', dialect: 'claude', label: 'Shared witness', custom: true,
    usageFrom: 'codex', models: [], defaultModel: null,
  });
  const plain = registerProfile('usage-shared-witness-2', {
    id: 'plain-witness', dialect: 'claude', label: 'Plain witness', custom: true, models: [], defaultModel: null,
  });
  try {
    const shared = catalogBackend('shared-witness');
    assert.equal(shared?.usageFrom, 'codex');
    assert.equal(shared?.accountUsage, true, 'probed through its source, not "unsupported"');
    const control = catalogBackend('plain-witness');
    assert.equal(control?.usageFrom, undefined);
    assert.equal(control?.accountUsage, false, 'a custom profile without a source still has no gauge');
  } finally {
    release();
    plain();
  }
});

// ── Step 2: the usage service runs the source backend's probe ────────────────
const { mkdtempSync, writeFileSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { collectUsageFor, collectBackendUsage, resetForcedUsageProbes } = await import('./usage.js');

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

/** A JWT the probe accepts: only `exp` is read, the signature never. */
function jwt(exp: number): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'RS256' })}.${part({ exp })}.c2ln`;
}

/** The host's Codex sign-in, in a folder of its own: the real `~/.codex` is never read. */
function codexSignIn(signedIn: boolean): void {
  const dir = mkdtempSync(join(tmpdir(), 'timon-usage-shared-'));
  if (signedIn) {
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({
      tokens: { access_token: jwt(Math.floor(Date.now() / 1000) + 3600), account_id: 'acct' },
    }));
  }
  process.env.CODEX_AUTH_DIR = dir;
}

/** `fetch` answering the usage endpoint only; anything else is a test failure, never the network. */
function stubUsageFetch(t: import('node:test').TestContext, utilization = 42): { calls: number } {
  const seen = { calls: 0 };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== USAGE_URL) throw new Error(`unexpected network: ${url}`);
    seen.calls += 1;
    return Response.json({ rate_limit: { primary_window: { used_percent: utilization, limit_window_seconds: 18_000, reset_at: 1_900_000_000 } } });
  });
  return seen;
}

function sharedWitness(source: string): () => void {
  return registerProfile('usage-shared-witness', {
    id: 'shared-witness', dialect: 'claude', label: 'Shared witness', custom: true,
    usageFrom: source, models: [], defaultModel: null,
  });
}

test('a shared entry shows the source figures, says whose they are and when they were read (wrong: "no probe" or a second reader)', async (t) => {
  codexSignIn(true);
  const fetched = stubUsageFetch(t, 42);
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    const before = Date.now();
    // A ↻ on codex reads fresh; the shared entry right after must ride on that reading.
    const codex = await collectBackendUsage('codex', null, { force: true });
    assert.equal(codex?.available, true);
    const entry = await collectUsageFor(catalogBackend('shared-witness')!);
    assert.equal(entry.available, true);
    assert.equal(entry.connected, true);
    assert.equal(entry.usage?.windows.five_hour?.utilization, 42);
    assert.equal(entry.sharedWith, 'codex');
    assert.equal(entry.backend, 'shared-witness', 'the entry stays its own, only the figures are shared');
    assert.ok(entry.readAt && Date.parse(entry.readAt) >= before - 1000, `readAt is an ISO time: ${entry.readAt}`);
    assert.equal(fetched.calls, 1, 'the codex cache covered the shared entry: one request, not two');
  } finally {
    release();
    resetForcedUsageProbes();
  }
});

test('a Codex that is not signed in reads as not connected on the shared entry (wrong: an error or a zero gauge)', async (t) => {
  codexSignIn(false);
  const fetched = stubUsageFetch(t);
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    // Forced, so a figure cached by the test above is not what answers.
    const entry = await collectUsageFor(catalogBackend('shared-witness')!, { force: true });
    assert.equal(entry.available, false);
    assert.equal(entry.usage, null);
    assert.equal(entry.connected, false);
    assert.equal(entry.reason, 'not_signed_in');
    assert.equal(entry.error, undefined);
    assert.equal(entry.sharedWith, 'codex');
    assert.equal(fetched.calls, 0, 'no sign-in, no request');
  } finally {
    release();
    resetForcedUsageProbes();
  }
});

test('a source backend that does not exist is "source unavailable", never another backend\'s figures (wrong: fall back or throw)', async (t) => {
  const fetched = stubUsageFetch(t);
  const release = sharedWitness('no-such-backend');
  try {
    const entry = await collectUsageFor(catalogBackend('shared-witness')!);
    assert.deepEqual(
      { available: entry.available, usage: entry.usage, connected: entry.connected, reason: entry.reason, sharedWith: entry.sharedWith, error: entry.error },
      { available: false, usage: null, connected: false, reason: 'usage_source_unavailable', sharedWith: 'no-such-backend', error: undefined },
    );
    assert.equal(fetched.calls, 0);
  } finally {
    release();
  }
});

test('codex and the shared entry probed together cost one request, and share its read time (wrong: two fetches for one pool)', async (t) => {
  codexSignIn(true);
  const fetched = stubUsageFetch(t, 64);
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    // Both forced, as a ↻ on the panel does: each entry is past its floor and skips the cache.
    const [codex, shared] = await Promise.all([
      collectUsageFor(catalogBackend('codex')!, { force: true }),
      collectUsageFor(catalogBackend('shared-witness')!, { force: true }),
    ]);
    assert.equal(fetched.calls, 1);
    assert.equal(codex.usage?.windows.five_hour?.utilization, 64);
    assert.equal(shared.usage?.windows.five_hour?.utilization, 64);
    const readAt = (codex.usage as { read_at?: string } | null)?.read_at;
    assert.ok(readAt, 'the codex reading carries its time');
    assert.equal(shared.readAt, readAt, 'readAt is the time of the underlying reading, not of this call');
  } finally {
    release();
    resetForcedUsageProbes();
  }
});
