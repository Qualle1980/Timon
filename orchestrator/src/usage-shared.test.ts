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
      // No `connected: false`: that would stop the monitor polling every other entry.
      { available: false, usage: null, connected: undefined, reason: 'usage_source_unavailable', sharedWith: 'no-such-backend', error: undefined },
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

// ── Codex review p12qcodex1 ──────────────────────────────────────────────────
await import('../tests/helpers/paid-license.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { invalidateSettingsCache } = await import('./settings.js');
const { dbApi } = await import('./db.js');
const accounts = await import('./backends/accounts.js');
const { getBackend } = await import('./backends/index.js');

test('a shared entry never shows a private account source to a viewer who may not use it (wrong: the quota and the id leak through usageFrom)', async (t) => {
  stubUsageFetch(t, 77);
  const owner = createTestAccount(dbApi, { email: 'p12q-owner@example.com', name: 'owner', passwordHash: 'x', isSuperadmin: false });
  const other = createTestAccount(dbApi, { email: 'p12q-other@example.com', name: 'other', passwordHash: 'x', isSuperadmin: false });
  const row = accounts.createBackendAccount({ backend: 'codex', name: 'Private', ownerUserId: owner.id });
  writeFileSync(join(accounts.accountConfigDir(row.id), 'auth.json'), JSON.stringify({
    tokens: { access_token: jwt(Math.floor(Date.now() / 1000) + 3600), account_id: 'acct-private' },
  }));
  const source = accounts.accountInstance(row);
  assert.ok(catalogBackend(source)?.account, `the account instance is in the catalogue: ${source}`);
  const release = sharedWitness(source);
  resetForcedUsageProbes();
  try {
    const ownerView = await collectBackendUsage('shared-witness', { id: owner.id, isSuperadmin: false, permissions: [] }, { force: true });
    assert.equal(ownerView?.available, true, 'the owner sees the figures');
    assert.equal(ownerView?.sharedWith, source);
    const otherView = await collectBackendUsage('shared-witness', { id: other.id, isSuperadmin: false, permissions: [] }, { force: true });
    assert.equal(otherView?.available, false);
    assert.equal(otherView?.usage, null);
    assert.equal(otherView?.sharedWith, undefined, 'the source id does not leak');
    assert.equal(otherView?.readAt, undefined);
    const anonymous = await collectBackendUsage('shared-witness', null);
    assert.equal(anonymous?.usage, null, 'no viewer, no account');
  } finally {
    release();
    resetForcedUsageProbes();
  }
});

test('a forced refresh of codex then of the shared entry inside the floor reads upstream once (wrong: the floor keyed by row id)', async (t) => {
  codexSignIn(true);
  const fetched = stubUsageFetch(t, 12);
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    await collectBackendUsage('codex', null, { force: true });
    // The first request has settled; a second forced read of the same pool is inside the 5 s floor.
    const shared = await collectBackendUsage('shared-witness', null, { force: true });
    assert.equal(shared?.usage?.windows.five_hour?.utilization, 12);
    assert.equal(fetched.calls, 1, 'one upstream request for one pool inside the floor');
  } finally {
    release();
    resetForcedUsageProbes();
  }
});

test('a codex denied for work still feeds the shared gauge, and stays unstartable (wrong: gauge lost, or the deny list bypassed)', async (t) => {
  codexSignIn(true);
  const fetched = stubUsageFetch(t, 55);
  const release = sharedWitness('codex');
  const previous = process.env.TIMON_DENIED_BACKENDS;
  process.env.TIMON_DENIED_BACKENDS = 'codex';
  invalidateSettingsCache();
  resetForcedUsageProbes();
  try {
    assert.throws(() => getBackend('codex'), /denied by TIMON_DENIED_BACKENDS/, 'no mission can start on codex');
    const shared = await collectBackendUsage('shared-witness', null, { force: true });
    assert.equal(shared?.available, true, `read through the probe alone: ${JSON.stringify(shared)}`);
    assert.equal(shared?.usage?.windows.five_hour?.utilization, 55);
    assert.equal(shared?.sharedWith, 'codex');
    assert.equal(fetched.calls, 1);
    assert.equal(await collectBackendUsage('codex', null), null, 'the denied backend has no entry of its own');
    assert.throws(() => getBackend('codex'), /denied/, 'reading the gauge did not enable it');
  } finally {
    if (previous === undefined) delete process.env.TIMON_DENIED_BACKENDS;
    else process.env.TIMON_DENIED_BACKENDS = previous;
    invalidateSettingsCache();
    release();
    resetForcedUsageProbes();
  }
});

// ── Codex review p12qcodex2 ──────────────────────────────────────────────────
const { deniedUsageProbe, inactiveProfiles } = await import('./backends/index.js');

test('a denied backend whose usage probe starts its CLI is never probed (wrong: a quota refresh starts a denied process)', () => {
  const previous = process.env.TIMON_DENIED_BACKENDS;
  process.env.TIMON_DENIED_BACKENDS = 'copilot,codex';
  invalidateSettingsCache();
  try {
    assert.ok(inactiveProfiles().some((entry) => entry.id === 'copilot' && /denied/.test(entry.reason)), 'copilot is installed and denied here');
    assert.equal(deniedUsageProbe('copilot'), null, 'the Copilot probe is a process start');
    assert.notEqual(deniedUsageProbe('codex'), null, 'the Codex probe reads a file and calls HTTPS only');
  } finally {
    if (previous === undefined) delete process.env.TIMON_DENIED_BACKENDS;
    else process.env.TIMON_DENIED_BACKENDS = previous;
    invalidateSettingsCache();
  }
});

test('a shared entry on an account instance that is not in the catalogue names no source (wrong: the private instance id leaks as sharedWith)', async (t) => {
  const fetched = stubUsageFetch(t);
  const release = sharedWitness('codex@0123456789');
  try {
    const entry = await collectBackendUsage('shared-witness', null);
    assert.equal(entry?.available, false);
    assert.equal(entry?.sharedWith, undefined);
    assert.equal(entry?.reason, undefined);
    assert.equal(fetched.calls, 0);
  } finally {
    release();
  }
});

test('a viewer who may not see the source does not use up its refresh floor (wrong: the owner gets cached figures right after)', async (t) => {
  const fetched = stubUsageFetch(t, 33);
  const owner = createTestAccount(dbApi, { email: 'p12q-owner2@example.com', name: 'owner2', passwordHash: 'x', isSuperadmin: false });
  const other = createTestAccount(dbApi, { email: 'p12q-other2@example.com', name: 'other2', passwordHash: 'x', isSuperadmin: false });
  const row = accounts.createBackendAccount({ backend: 'codex', name: 'Private2', ownerUserId: owner.id });
  writeFileSync(join(accounts.accountConfigDir(row.id), 'auth.json'), JSON.stringify({
    tokens: { access_token: jwt(Math.floor(Date.now() / 1000) + 3600), account_id: 'acct-private2' },
  }));
  const release = sharedWitness(accounts.accountInstance(row));
  const ownerViewer = { id: owner.id, isSuperadmin: false, permissions: [] };
  resetForcedUsageProbes();
  try {
    await collectBackendUsage('shared-witness', ownerViewer, { force: true });
    assert.equal(fetched.calls, 1, 'the owner read once, the probe now holds a cached figure');
    resetForcedUsageProbes();
    await collectBackendUsage('shared-witness', { id: other.id, isSuperadmin: false, permissions: [] }, { force: true });
    await collectBackendUsage('shared-witness', ownerViewer, { force: true });
    assert.equal(fetched.calls, 2, "the owner's refresh still reaches the provider");
  } finally {
    release();
    resetForcedUsageProbes();
  }
});
