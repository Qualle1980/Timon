/**
 * `ctx.usage` on the daemon side: the aggregated view of quotas and the probes a
 * plugin can provide (§10.15).
 *
 * The risk computation is no longer here: it belongs to the plugin that
 * shows it (`examples/plugin-quota-monitor`), with its thresholds. The daemon returns
 * measures, not a judgement.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-usage-global-test-'));
const {
  collectUsage, collectBackendUsage, collectUsageFor,
  registerUsageCollector, usageCollectorBackends, resetForcedUsageProbes,
} = await import('./usage.js');
await import('../tests/helpers/claude-provider.js');

const { PERMISSION_MODELS, RATE_LIMIT_REPORTINGS } = await import('./backends/types.js');

/** Catalogue entry of a provider brought by a plugin: no first-party probe. */
function pluginProvider(id: string) {
  return {
    id, label: id, models: [], defaultModel: null,
    permissionModel: PERMISSION_MODELS[0]!, rateLimitReporting: RATE_LIMIT_REPORTINGS[0]!,
    accountUsage: false, sessionResumable: false,
  };
}

test('a plugin probe covers a backend the product does not measure', async () => {
  const item = pluginProvider('acme-llm');
  assert.deepEqual(await collectUsageFor(item), {
    backend: 'acme-llm', label: 'acme-llm', vendor: 'acme-llm', brand: null,
    available: false, usage: null,
  }, 'without a probe: unavailable and WITHOUT a figure, never a zero');

  const remove = registerUsageCollector('acme-plugin', 'acme-llm', async () => ({
    windows: { week: { utilization: 42, resets_at: null } },
    extra: null,
  }));
  assert.deepEqual(usageCollectorBackends(), ['acme-llm']);
  const measured = await collectUsageFor(item);
  assert.equal(measured.available, true);
  assert.equal(measured.usage?.windows.week?.utilization, 42);

  // Two probes for the same account would tell two truths: the second is
  // refused, naming the owner of the first.
  assert.throws(() => registerUsageCollector('other-plugin', 'acme-llm', async () => null), /acme-plugin/);

  remove();
  assert.deepEqual(usageCollectorBackends(), []);
  assert.equal((await collectUsageFor(item)).available, false, 'probe removed, no figure any more');
});

test('a collector without a cache that always outlasts the bulk wait still shows its figures on the next list, and a running probe is joined, not restarted (wrong: "still measuring" forever)', async () => {
  const { bulkProbe, resetBulkUsage, USAGE_STILL_MEASURING } = await import('./usage.js');
  resetBulkUsage();
  const item = pluginProvider('slow-llm');
  let calls = 0;
  const remove = registerUsageCollector('acme-plugin', 'slow-llm', async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 250));
    return { windows: { week: { utilization: 37, resets_at: null } }, extra: null };
  });
  try {
    const first = await bulkProbe(item, undefined, new Set(), 60);
    assert.equal(first.reason, USAGE_STILL_MEASURING, 'the first list does not wait for it');
    const joined = await bulkProbe(item, undefined, new Set(), 60);
    assert.equal(calls, 1, 'the running probe is joined');
    assert.equal(joined.reason, USAGE_STILL_MEASURING);
    await new Promise((r) => setTimeout(r, 300)); // the probe answers after its list went out
    const next = await bulkProbe(item, undefined, new Set(), 60);
    assert.equal(next.available, true, 'the late answer stands in while the new probe runs');
    assert.equal(next.usage?.windows.week?.utilization, 37);
    assert.equal(typeof next.readAt, 'string', 'the stand-in says when it was read');
    assert.equal(calls, 2);
  } finally {
    remove();
    resetBulkUsage();
  }
});

test("a stand-in keeps the reading's own time, not when the late answer arrived (wrong: an old cached reading looks newer)", async () => {
  const { bulkProbe, resetBulkUsage } = await import('./usage.js');
  resetBulkUsage();
  const item = pluginProvider('cached-llm');
  const readAt = '2026-11-29T05:00:00.000Z';
  const remove = registerUsageCollector('acme-plugin', 'cached-llm', async () => {
    await new Promise((r) => setTimeout(r, 120));
    return { windows: { week: { utilization: 90, resets_at: null } }, extra: null, read_at: readAt };
  });
  try {
    await bulkProbe(item, undefined, new Set(), 30);
    await new Promise((r) => setTimeout(r, 200));
    const standIn = await bulkProbe(item, undefined, new Set(), 30);
    assert.equal(standIn.usage?.windows.week?.utilization, 90);
    assert.equal(standIn.readAt, readAt);
  } finally {
    remove();
    resetBulkUsage();
  }
});

test('a stand-in without a time of its own is dated when its probe started, not when it answered (wrong: an old sample overwrites a newer stored one)', async () => {
  const { bulkProbe, resetBulkUsage } = await import('./usage.js');
  resetBulkUsage();
  const item = pluginProvider('undated-llm');
  const remove = registerUsageCollector('acme-plugin', 'undated-llm', async () => {
    await new Promise((r) => setTimeout(r, 150));
    return { windows: { week: { utilization: 90, resets_at: null } }, extra: null };
  });
  try {
    const started = Date.now();
    await bulkProbe(item, undefined, new Set(), 30);
    await new Promise((r) => setTimeout(r, 250));
    const standIn = await bulkProbe(item, undefined, new Set(), 30);
    assert.equal(standIn.usage?.windows.week?.utilization, 90);
    assert.ok(Date.parse(standIn.readAt!) - started < 100, `dated at the start, got +${Date.parse(standIn.readAt!) - started} ms`);
  } finally {
    remove();
    resetBulkUsage();
  }
});

test("one user never joins another user's probe (wrong: a collector measuring with the asker's credentials hands Alice's quota to Bob)", async () => {
  const { bulkProbe, resetBulkUsage, USAGE_BULK_WAIT_MS } = await import('./usage.js');
  resetBulkUsage();
  const keepAlive = setInterval(() => undefined, 1_000);
  let calls = 0;
  const remove = registerUsageCollector('acme-plugin', 'per-user-llm', () => { calls += 1; return new Promise(() => undefined); });
  try {
    const item = pluginProvider('per-user-llm');
    await bulkProbe(item, undefined, new Set(), 30, 'alice');
    await bulkProbe(item, undefined, new Set(), 30, 'bob');
    assert.equal(calls, 2, "Bob's list runs a probe of its own");
    await bulkProbe(item, undefined, new Set(), 30, 'alice');
    assert.equal(calls, 2, 'the same user still joins');
    assert.equal(USAGE_BULK_WAIT_MS, 5_000);
  } finally {
    remove();
    resetBulkUsage();
    clearInterval(keepAlive);
  }
});

test('a collector slower than the join limit still shows its figures (wrong: each replaced probe drops its answer, "still measuring" for ever)', async (t) => {
  const { bulkProbe, resetBulkUsage } = await import('./usage.js');
  resetBulkUsage();
  const item = pluginProvider('very-slow-llm');
  const pending: Array<() => void> = [];
  const remove = registerUsageCollector('acme-plugin', 'very-slow-llm', () => new Promise((resolve) => {
    pending.push(() => resolve({ windows: { week: { utilization: 44, resets_at: null } }, extra: null }));
  }));
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
    const now = Date.now();
    await bulkProbe(item, undefined, new Set(), 20);
    t.mock.method(Date, 'now', () => now + 61_000);
    await bulkProbe(item, undefined, new Set(), 20); // past the join limit: a second probe
    assert.equal(pending.length, 2);
    pending[0]!(); // the first probe answers after it was replaced
    await new Promise((r) => setTimeout(r, 10));
    const next = await bulkProbe(item, undefined, new Set(), 20);
    assert.equal(next.usage?.windows.week?.utilization, 44, 'its answer stands in');
  } finally {
    t.mock.restoreAll();
    remove();
    resetBulkUsage();
    clearInterval(keepAlive);
  }
});

test('a collector rejecting with null or a string fails its own row only (wrong: a TypeError turns /all into a 503 for every gauge)', async () => {
  const removeNull = registerUsageCollector('acme-plugin', 'null-reject-llm', () => Promise.reject(null));
  const removeText = registerUsageCollector('acme-plugin', 'text-reject-llm', () => Promise.reject('busy'));
  try {
    const nullRow = await collectUsageFor(pluginProvider('null-reject-llm'));
    assert.equal(nullRow.available, false);
    assert.equal(typeof nullRow.error, 'string');
    const textRow = await collectUsageFor(pluginProvider('text-reject-llm'));
    assert.equal(textRow.error, 'busy');
    const removeOdd = registerUsageCollector('acme-plugin', 'odd-reject-llm', () => Promise.reject(Object.create(null)));
    try {
      const oddRow = await collectUsageFor(pluginProvider('odd-reject-llm'));
      assert.equal(oddRow.error, 'usage probe failed', 'an object without toString is still a row error');
      const weird = new Error('x');
      Object.defineProperty(weird, 'message', { value: 10n });
      const removeBig = registerUsageCollector('acme-plugin', 'big-reject-llm', () => Promise.reject(weird));
      try {
        assert.equal((await collectUsageFor(pluginProvider('big-reject-llm'))).error, 'usage probe failed', 'a non-text message stays a text error');
      } finally {
        removeBig();
      }
    } finally {
      removeOdd();
    }
  } finally {
    removeNull();
    removeText();
  }
});

test('an old "not signed in" never stands in for a running probe (wrong: after signing in the widget stops polling on the old answer)', async () => {
  const { bulkProbe, resetBulkUsage, USAGE_STILL_MEASURING } = await import('./usage.js');
  resetBulkUsage();
  const item = pluginProvider('signin-llm');
  let signedIn = false;
  const remove = registerUsageCollector('acme-plugin', 'signin-llm', async () => {
    if (!signedIn) throw new Error('signed out');
    await new Promise((r) => setTimeout(r, 200));
    return { windows: { week: { utilization: 5, resets_at: null } }, extra: null };
  });
  const keepAlive = setInterval(() => undefined, 1_000);
  try {
    assert.equal((await bulkProbe(item, undefined, new Set(), 50)).error, 'signed out');
    signedIn = true;
    const next = await bulkProbe(item, undefined, new Set(), 50);
    assert.equal(next.reason, USAGE_STILL_MEASURING, 'the old error does not stand in');
  } finally {
    remove();
    resetBulkUsage();
    clearInterval(keepAlive);
  }
});

test('a hung collector does not hold back its replacement after an unload, nor a list after a minute (wrong: "still measuring" until restart)', async (t) => {
  const { bulkProbe, resetBulkUsage, USAGE_STILL_MEASURING } = await import('./usage.js');
  resetBulkUsage();
  // The bulk wait's timer is unref'd: a referenced one keeps the event loop
  // alive while the hung probes are awaited.
  const keepAlive = setInterval(() => undefined, 1_000);
  const item = pluginProvider('hung-llm');
  const removeHung = registerUsageCollector('acme-plugin', 'hung-llm', () => new Promise(() => undefined));
  assert.equal((await bulkProbe(item, undefined, new Set(), 30)).reason, USAGE_STILL_MEASURING);
  removeHung();
  const removeNew = registerUsageCollector('acme-plugin', 'hung-llm', async () => ({ windows: { week: { utilization: 12, resets_at: null } }, extra: null }));
  try {
    const replaced = await bulkProbe(item, undefined, new Set(), 30);
    assert.equal(replaced.usage?.windows.week?.utilization, 12, 'the replacement runs, the hung probe is not joined');
  } finally {
    removeNew();
  }
  let calls = 0;
  const removeSlow = registerUsageCollector('acme-plugin', 'hung-llm', () => { calls += 1; return new Promise(() => undefined); });
  try {
    await bulkProbe(item, undefined, new Set(), 30);
    await bulkProbe(item, undefined, new Set(), 30);
    assert.equal(calls, 1, 'joined while young');
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 61_000);
    await bulkProbe(item, undefined, new Set(), 30);
    assert.equal(calls, 2, 'a probe older than a minute is not joined');
  } finally {
    t.mock.restoreAll();
    removeSlow();
    resetBulkUsage();
    clearInterval(keepAlive);
  }
});

test('a row re-registered under the same id for another account never joins the old probe (wrong: one viewer gets the figures of another account)', async () => {
  const { bulkProbe, resetBulkUsage } = await import('./usage.js');
  resetBulkUsage();
  const keepAlive = setInterval(() => undefined, 1_000);
  const base = pluginProvider('shared-llm');
  let calls = 0;
  const remove = registerUsageCollector('acme-plugin', 'shared-llm', () => { calls += 1; return new Promise(() => undefined); });
  try {
    await bulkProbe({ ...base, account: { id: 'acct-private' } } as never, undefined, new Set(['acct-private']), 30);
    await bulkProbe({ ...base, account: { id: 'acct-public' } } as never, undefined, new Set(['acct-public']), 30);
    assert.equal(calls, 2, 'a probe of another account is a probe of its own');
  } finally {
    remove();
    resetBulkUsage();
    clearInterval(keepAlive);
  }
});

test('unloading one collector leaves the probes of the other backends alone (wrong: a running probe is started again and its answer lost)', async () => {
  const { bulkProbe, resetBulkUsage } = await import('./usage.js');
  resetBulkUsage();
  const keepAlive = setInterval(() => undefined, 1_000);
  let calls = 0;
  const removeA = registerUsageCollector('acme-plugin', 'a-llm', async () => null);
  const removeB = registerUsageCollector('acme-plugin', 'b-llm', () => { calls += 1; return new Promise(() => undefined); });
  try {
    await bulkProbe(pluginProvider('b-llm'), undefined, new Set(), 30);
    removeA();
    await bulkProbe(pluginProvider('b-llm'), undefined, new Set(), 30);
    assert.equal(calls, 1, 'the running probe of b-llm is still joined');
  } finally {
    removeB();
    resetBulkUsage();
    clearInterval(keepAlive);
  }
});

test('a ↻ reaches the probe as `force`, at most once per floor, and only a literal true counts', async () => {
  resetForcedUsageProbes();
  const item = pluginProvider('refresh-llm');
  const calls: unknown[][] = [];
  const remove = registerUsageCollector('acme-plugin', 'refresh-llm', async (...args) => {
    calls.push(args);
    return { windows: {}, extra: null };
  });
  try {
    await collectUsageFor(item);
    await collectUsageFor(item, { force: 'yes' } as never);
    await collectUsageFor(item, null as never);
    await collectUsageFor(item, { force: true });
    await collectUsageFor(item, { force: true });
    assert.deepEqual(calls, [[], [], [], [{ force: true }], []],
      'polling sees the call it always saw; a second ↻ inside the floor serves the cache');
    resetForcedUsageProbes();
    await collectUsageFor(item, { force: true });
    assert.deepEqual(calls.at(-1), [{ force: true }], 'past the floor, a ↻ is honoured again');
  } finally {
    remove();
    resetForcedUsageProbes();
  }
});

test("a plugin probe does not replace the product's measure", async () => {
  // `claude` carries the native probe: a plugin cannot stand in for it.
  const native = await collectBackendUsage('claude');
  assert.ok(native, 'claude is an active backend');
  const remove = registerUsageCollector('acme-plugin', 'claude', async () => ({
    windows: { week: { utilization: 7, resets_at: null } },
    extra: null,
  }));
  const after = await collectBackendUsage('claude');
  assert.notEqual(after?.usage?.windows.week?.utilization, 7);
  remove();
});

test('a plugin probe that fails returns an error, not a figure', async () => {
  const item = pluginProvider('flaky-llm');
  const remove = registerUsageCollector('acme-plugin', 'flaky-llm', async () => {
    throw new Error('endpoint injoignable');
  });
  const entry = await collectUsageFor(item);
  assert.equal(entry.available, false);
  assert.equal(entry.usage, null);
  assert.match(entry.error ?? '', /injoignable/);
  remove();
});

test('a missing CLI session is not a probe error', { concurrency: false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-usage-collect-no-oauth-'));
  const previousDir = process.env.CLAUDE_CONFIG_DIR;
  const previousToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CONFIG_DIR = dir;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const { resetClaudeUsageCache } = await import('../tests/helpers/claude-provider.js');
  resetClaudeUsageCache();
  try {
    const entry = await collectBackendUsage('claude');
    assert.ok(entry);
    assert.equal(entry.available, false);
    assert.equal(entry.usage, null);
    assert.equal(entry.connected, false);
    assert.equal(entry.reason, 'not_signed_in');
    assert.equal(entry.error, undefined);
  } finally {
    if (previousDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousDir;
    if (previousToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previousToken;
  }
});

test('an unknown backend returns null, never a made-up entry', async () => {
  assert.equal(await collectBackendUsage('backend-qui-nexiste-pas'), null);
  const entries = await collectUsage();
  assert.ok(entries.length > 0, 'at least one active backend');
  for (const entry of entries) {
    assert.equal(typeof entry.backend, 'string');
    // Three states, never a stand-in zero.
    if (!entry.available) assert.equal(entry.usage, null);
  }
});
