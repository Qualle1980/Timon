/**
 * One quota, one reader (P12-Q): ChatGPT Plan and Codex draw on the same ChatGPT
 * pool, so the plan entry reuses the Codex probe instead of reading it a second
 * way. The Codex probe talks to a stand-in `codex app-server` on PATH — never the
 * real CLI, never the undocumented wham HTTP route. Each test names the wrong
 * variant it catches.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
const { collectUsageFor, collectBackendUsage, resetForcedUsageProbes } = await import('./usage.js');
const {
  writeFakeCodexAppServer,
  writeFakeAnswers,
  installFakeCodexOnPath,
  fakeRateLimits,
} = await import('../tests/helpers/fake-codex-app-server.js');

const FAKE_ROOT = mkdtempSync(join(tmpdir(), 'timon-usage-shared-fake-'));
const FAKE_SCRIPT = writeFakeCodexAppServer(FAKE_ROOT);
let unique = 0;

/** Host CODEX_HOME for the probe (real ~/.codex is never used). */
function codexHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'timon-usage-shared-home-'));
  process.env.CODEX_AUTH_DIR = dir;
  return dir;
}

function sharedWitness(source: string): () => void {
  return registerProfile('usage-shared-witness', {
    id: 'shared-witness', dialect: 'claude', label: 'Shared witness', custom: true,
    usageFrom: source, models: [], defaultModel: null,
  });
}

/**
 * Put the stand-in on PATH and point its answers file at `utilization`.
 * Returns `{ starts, restore }`.
 */
function withFakeCodex(utilization = 42): { starts(): number; restore(): void } {
  const countFile = join(FAKE_ROOT, `starts-${++unique}`);
  writeFileSync(countFile, '');
  writeFakeAnswers(FAKE_ROOT, {
    FAKE_MODE: 'ok',
    FAKE_RATE_LIMITS: fakeRateLimits(utilization, 6),
    FAKE_COUNT_FILE: countFile,
  });
  const restorePath = installFakeCodexOnPath(FAKE_ROOT, FAKE_SCRIPT);
  codexHome();
  return {
    starts: () => readFileSync(countFile, 'utf8').length,
    restore: restorePath,
  };
}

test('a shared entry shows the source figures, says whose they are and when they were read (wrong: "no probe" or a second reader)', async () => {
  const fake = withFakeCodex(42);
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    const before = Date.now();
    const codex = await collectBackendUsage('codex', null, { force: true });
    assert.equal(codex?.available, true);
    const entry = await collectUsageFor(catalogBackend('shared-witness')!);
    assert.equal(entry.available, true);
    assert.equal(entry.connected, true);
    assert.equal(entry.usage?.windows.five_hour?.utilization, 42);
    assert.equal(entry.sharedWith, 'codex');
    assert.equal(entry.backend, 'shared-witness', 'the entry stays its own, only the figures are shared');
    assert.ok(entry.readAt && Date.parse(entry.readAt) >= before - 1000, `readAt is an ISO time: ${entry.readAt}`);
    assert.equal(fake.starts(), 1, 'the codex cache covered the shared entry: one app-server start, not two');
  } finally {
    release();
    fake.restore();
    resetForcedUsageProbes();
  }
});

test('a Codex app-server failure reads as unavailable on the shared entry (wrong: a zero gauge)', async () => {
  writeFakeAnswers(FAKE_ROOT, { FAKE_MODE: 'error' });
  const restorePath = installFakeCodexOnPath(FAKE_ROOT, FAKE_SCRIPT);
  codexHome();
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    const entry = await collectUsageFor(catalogBackend('shared-witness')!, { force: true });
    assert.equal(entry.available, false);
    assert.equal(entry.usage, null);
    assert.ok(entry.error, 'probe failure surfaces as an error, not a zero');
    assert.doesNotMatch(entry.error ?? '', /0\s*%|free|wham/i);
    assert.equal(entry.sharedWith, 'codex');
  } finally {
    release();
    restorePath();
    resetForcedUsageProbes();
  }
});

test('a source backend that does not exist is "source unavailable", never another backend\'s figures (wrong: fall back or throw)', async () => {
  const release = sharedWitness('no-such-backend');
  try {
    const entry = await collectUsageFor(catalogBackend('shared-witness')!);
    assert.deepEqual(
      { available: entry.available, usage: entry.usage, connected: entry.connected, reason: entry.reason, sharedWith: entry.sharedWith, error: entry.error },
      { available: false, usage: null, connected: undefined, reason: 'usage_source_unavailable', sharedWith: 'no-such-backend', error: undefined },
    );
  } finally {
    release();
  }
});

test('codex and the shared entry probed together cost one app-server start, and share its read time (wrong: two starts for one pool)', async () => {
  const fake = withFakeCodex(64);
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    const [codex, shared] = await Promise.all([
      collectUsageFor(catalogBackend('codex')!, { force: true }),
      collectUsageFor(catalogBackend('shared-witness')!, { force: true }),
    ]);
    assert.equal(fake.starts(), 1);
    assert.equal(codex.usage?.windows.five_hour?.utilization, 64);
    assert.equal(shared.usage?.windows.five_hour?.utilization, 64);
    const readAt = (codex.usage as { read_at?: string } | null)?.read_at;
    assert.ok(readAt, 'the codex reading carries its time');
    assert.equal(shared.readAt, readAt, 'readAt is the time of the underlying reading, not of this call');
  } finally {
    release();
    fake.restore();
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

test('a shared entry never shows a private account source to a viewer who may not use it (wrong: the quota and the id leak through usageFrom)', async () => {
  const fake = withFakeCodex(77);
  const owner = createTestAccount(dbApi, { email: 'p12q-owner@example.com', name: 'owner', passwordHash: 'x', isSuperadmin: false });
  const other = createTestAccount(dbApi, { email: 'p12q-other@example.com', name: 'other', passwordHash: 'x', isSuperadmin: false });
  const row = accounts.createBackendAccount({ backend: 'codex', name: 'Private', ownerUserId: owner.id });
  // Account home for the probe (app-server uses CODEX_HOME = configDir).
  writeFileSync(join(accounts.accountConfigDir(row.id), '.keep'), '');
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
    fake.restore();
    resetForcedUsageProbes();
  }
});

test('a forced refresh of codex then of the shared entry inside the floor starts app-server once (wrong: the floor keyed by row id)', async () => {
  const fake = withFakeCodex(12);
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  try {
    await collectBackendUsage('codex', null, { force: true });
    const shared = await collectBackendUsage('shared-witness', null, { force: true });
    assert.equal(shared?.usage?.windows.five_hour?.utilization, 12);
    assert.equal(fake.starts(), 1, 'one app-server start for one pool inside the floor');
  } finally {
    release();
    fake.restore();
    resetForcedUsageProbes();
  }
});

test('a codex denied for work starts app-server only to read the quota for the shared gauge, and stays denied for work (wrong: the ChatGPT Plan gauge stays empty / the deny list opens for work)', async () => {
  const fake = withFakeCodex(55);
  const release = sharedWitness('codex');
  const previous = process.env.TIMON_DENIED_BACKENDS;
  process.env.TIMON_DENIED_BACKENDS = 'codex';
  invalidateSettingsCache();
  resetForcedUsageProbes();
  try {
    assert.throws(() => getBackend('codex'), /denied by TIMON_DENIED_BACKENDS/, 'no mission can start on codex');
    const shared = await collectBackendUsage('shared-witness', null, { force: true });
    assert.equal(shared?.available, true, 'the read-only quota probe runs while Codex is denied');
    assert.equal(shared?.usage?.windows.five_hour?.utilization, 55);
    assert.equal(fake.starts(), 1, 'one app-server start, for the quota only');
    assert.equal(await collectBackendUsage('codex', null), null, 'the denied backend has no entry of its own');
    assert.throws(() => getBackend('codex'), /denied/, 'reading the gauge did not enable it');
  } finally {
    if (previous === undefined) delete process.env.TIMON_DENIED_BACKENDS;
    else process.env.TIMON_DENIED_BACKENDS = previous;
    invalidateSettingsCache();
    release();
    fake.restore();
    resetForcedUsageProbes();
  }
});

// ── Codex review p12qcodex2 ──────────────────────────────────────────────────
const { deniedUsageProbe, inactiveProfiles } = await import('./backends/index.js');

test('a denied backend whose usage probe starts its CLI is not probed, except a read-only quota probe the owner allowed (wrong: a quota refresh starts a denied process / the ChatGPT Plan gauge stays empty while Codex is denied)', () => {
  const previous = process.env.TIMON_DENIED_BACKENDS;
  process.env.TIMON_DENIED_BACKENDS = 'copilot,codex';
  invalidateSettingsCache();
  try {
    assert.ok(inactiveProfiles().some((entry) => entry.id === 'copilot' && /denied/.test(entry.reason)), 'copilot is installed and denied here');
    assert.equal(deniedUsageProbe('copilot'), null, 'the Copilot probe is a process start');
    // Codex: app-server with initialize + account/rateLimits/read only, allowed by the owner (2026-11-29).
    const codexDenied = inactiveProfiles().some((entry) => entry.id === 'codex' && /denied/.test(entry.reason));
    if (codexDenied) assert.equal(typeof deniedUsageProbe('codex'), 'function', 'the read-only Codex quota probe runs while denied');
    assert.equal(deniedUsageProbe('codex@0123456789'), null, 'an account instance of a denied backend stays unreadable');
  } finally {
    if (previous === undefined) delete process.env.TIMON_DENIED_BACKENDS;
    else process.env.TIMON_DENIED_BACKENDS = previous;
    invalidateSettingsCache();
  }
});

test('a shared entry on an account instance that is not in the catalogue names no source (wrong: the private instance id leaks as sharedWith)', async () => {
  const release = sharedWitness('codex@0123456789');
  try {
    const entry = await collectBackendUsage('shared-witness', null);
    assert.equal(entry?.available, false);
    assert.equal(entry?.sharedWith, undefined);
    assert.equal(entry?.reason, undefined);
  } finally {
    release();
  }
});

test('a viewer who may not see the source does not use up its refresh floor (wrong: the owner gets cached figures right after)', async () => {
  const fake = withFakeCodex(33);
  const owner = createTestAccount(dbApi, { email: 'p12q-owner2@example.com', name: 'owner2', passwordHash: 'x', isSuperadmin: false });
  const other = createTestAccount(dbApi, { email: 'p12q-other2@example.com', name: 'other2', passwordHash: 'x', isSuperadmin: false });
  const row = accounts.createBackendAccount({ backend: 'codex', name: 'Private2', ownerUserId: owner.id });
  writeFileSync(join(accounts.accountConfigDir(row.id), '.keep'), '');
  const release = sharedWitness(accounts.accountInstance(row));
  const ownerViewer = { id: owner.id, isSuperadmin: false, permissions: [] };
  resetForcedUsageProbes();
  try {
    await collectBackendUsage('shared-witness', ownerViewer, { force: true });
    assert.equal(fake.starts(), 1, 'the owner read once, the probe now holds a cached figure');
    resetForcedUsageProbes();
    await collectBackendUsage('shared-witness', { id: other.id, isSuperadmin: false, permissions: [] }, { force: true });
    await collectBackendUsage('shared-witness', ownerViewer, { force: true });
    assert.equal(fake.starts(), 2, "the owner's refresh still reaches the provider");
  } finally {
    release();
    fake.restore();
    resetForcedUsageProbes();
  }
});

test('outside the quota probe, and for any other command, a denied backend stays denied (wrong: the exception opens the CLI for everything)', async () => {
  const { isAllowedQuotaCommand, runReadOnlyQuotaProbe } = await import('./backends/quota-probe-scope.js');
  assert.equal(isAllowedQuotaCommand('codex', ['app-server']), false, 'no scope, no exception');
  await runReadOnlyQuotaProbe('codex', async () => {
    assert.equal(isAllowedQuotaCommand('codex', ['app-server']), true, 'the quota command inside the probe');
    assert.equal(isAllowedQuotaCommand('codex', ['exec', 'hi']), false, 'any other command stays denied');
    assert.equal(isAllowedQuotaCommand('codex', ['app-server', '--listen']), false, 'no extra arguments');
    assert.equal(isAllowedQuotaCommand('copilot', ['app-server']), false, 'only the scoped backend');
  });
  await runReadOnlyQuotaProbe('copilot', async () => {
    assert.equal(isAllowedQuotaCommand('copilot', ['app-server']), false, 'a backend without a quota command gets nothing');
  });
});

test('a shared entry still being measured already says whose pool it is (wrong: the monitor draws ChatGPT twice)', async () => {
  const { bulkProbe, resetBulkUsage, USAGE_STILL_MEASURING } = await import('./usage.js');
  const fake = withFakeCodex(42);
  const row = accounts.createBackendAccount({
    backend: 'codex', name: 'Hidden', ownerUserId: createTestAccount(dbApi, { email: 'p12q-slow@example.com', name: 'slow', passwordHash: 'x', isSuperadmin: false }).id,
  });
  const release = sharedWitness('codex');
  resetForcedUsageProbes();
  resetBulkUsage();
  try {
    const item = catalogBackend('shared-witness')!;
    const waiting = await bulkProbe(item, { force: true }, new Set(), 0);
    assert.equal(waiting.reason, USAGE_STILL_MEASURING);
    assert.equal(waiting.sharedWith, 'codex');
    const hidden = await bulkProbe({ ...item, usageFrom: accounts.accountInstance(row) }, { force: true }, new Set(), 0);
    assert.equal(hidden.sharedWith, undefined, 'a source the viewer may not see stays unnamed');
    await bulkProbe(item, { force: true }, new Set(), 20_000); // joins the running probe, so it ends inside the test
  } finally {
    release();
    fake.restore();
    resetForcedUsageProbes();
    resetBulkUsage();
  }
});
