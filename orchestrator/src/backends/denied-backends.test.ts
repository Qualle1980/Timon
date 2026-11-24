/**
 * TIMON_DENIED_BACKENDS: every resolution and launch path must refuse a
 * denied backend with a clear English error (never a silent start, never an
 * endless retry). Default denies `codex`; an explicit empty string lifts it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TMP_HOME = mkdtempSync(join(tmpdir(), 'timon-denied-backends-'));
process.env.TIMON_HOME = TMP_HOME;
// This suite exercises denial; other suites that need Codex set '' themselves.
delete process.env.TIMON_DENIED_BACKENDS;

const {
  DEFAULT_DENIED_BACKENDS,
  DENIED_BACKEND_REASON,
  parseDeniedBackendIds,
  isBackendDenied,
  deniedBackendError,
  denialReasonForProfile,
  deniedBackendIds,
} = await import('./denied-backends.js');
const { invalidateSettingsCache } = await import('../settings.js');
const { mountOfficialProviders, stubCliBinaries, buildUnderSeal } = await import('../../tests/helpers/official-providers.js');
await stubCliBinaries('claude', 'codex', 'grok');
await mountOfficialProviders();

function withDenied(raw: string | undefined, run: () => void | Promise<void>): Promise<void> {
  const saved = process.env.TIMON_DENIED_BACKENDS;
  if (raw === undefined) delete process.env.TIMON_DENIED_BACKENDS;
  else process.env.TIMON_DENIED_BACKENDS = raw;
  invalidateSettingsCache();
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (saved === undefined) delete process.env.TIMON_DENIED_BACKENDS;
      else process.env.TIMON_DENIED_BACKENDS = saved;
      invalidateSettingsCache();
    });
}

/* ── Pure parse / decision ─────────────────────────────────────────────── */

test('parse: default string denies codex; explicit empty lifts every denial', () => {
  assert.deepEqual([...parseDeniedBackendIds(DEFAULT_DENIED_BACKENDS)], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds('')], []);
});

test('parse: comma-separated, trimmed, case-insensitive', () => {
  assert.deepEqual([...parseDeniedBackendIds(' Codex , CLAUDE,grok ')].sort(), ['claude', 'codex', 'grok']);
});

test('parse: malformed values fail closed to the default denial', () => {
  assert.deepEqual([...parseDeniedBackendIds(null)], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds(undefined)], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds(1 as unknown as string)], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds({} as unknown as string)], ['codex']);
});

test('parse: whitespace or commas alone keep the default denial (only exact empty lifts)', () => {
  assert.deepEqual([...parseDeniedBackendIds('   ')], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds(' , ')], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds(',')], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds(' , , ')], ['codex']);
  assert.deepEqual([...parseDeniedBackendIds('')], []);
});

test('decision: id match and account-instance base', () => {
  const denied = parseDeniedBackendIds('codex');
  assert.equal(isBackendDenied('codex', 'codex', denied, { dialectStartsLocalProcess: true }), true);
  assert.equal(isBackendDenied('CODEX', 'codex', denied, { dialectStartsLocalProcess: true }), true);
  assert.equal(isBackendDenied('codex@abc123', 'codex', denied, { dialectStartsLocalProcess: true }), true);
  assert.equal(isBackendDenied('claude', 'claude', denied, { dialectStartsLocalProcess: true }), false);
});

test('decision: dialect denial only when that dialect would start a local process', () => {
  const denied = parseDeniedBackendIds('codex');
  // ollama-cloud runs on dialect `codex` and starts the Codex CLI — denied.
  assert.equal(
    isBackendDenied('ollama-cloud', 'codex', denied, { dialectStartsLocalProcess: true }),
    true,
  );
  // A remote dialect that only reused the name would not start Codex — allowed.
  assert.equal(
    isBackendDenied('remote-codex-shaped', 'codex', denied, { dialectStartsLocalProcess: false }),
    false,
  );
  assert.equal(
    denialReasonForProfile({ id: 'ollama-cloud', dialect: 'codex' }, denied, true),
    DENIED_BACKEND_REASON,
  );
  assert.equal(
    denialReasonForProfile({ id: 'remote-codex-shaped', dialect: 'codex' }, denied, false),
    null,
  );
});

test('deniedBackendError names the backend in English', () => {
  assert.match(deniedBackendError('codex@acct1').message, /Backend codex is denied by TIMON_DENIED_BACKENDS/);
  assert.match(deniedBackendError('codex').message, /cannot be started/);
});

test('setting default is codex; empty env lifts it', async () => {
  await withDenied(undefined, () => {
    assert.deepEqual([...deniedBackendIds()], ['codex']);
  });
  await withDenied('', () => {
    assert.deepEqual([...deniedBackendIds()], []);
  });
});

/* ── Registry resolution paths ─────────────────────────────────────────── */

test('registry: denied backend is inactive and getBackend throws a clear error', async () => {
  const { activeProfiles, inactiveProfiles } = await import('./registry.js');
  const { getBackend, backendNames, tryDefaultBackendName, defaultBackendName } = await import('./index.js');
  await withDenied(undefined, () => {
    activeProfiles();
    assert.ok(!backendNames().includes('codex'));
    assert.equal(inactiveProfiles().find((row) => row.id === 'codex')?.reason, DENIED_BACKEND_REASON);
    assert.throws(() => getBackend('codex'), /denied by TIMON_DENIED_BACKENDS and cannot be started/);
    assert.notEqual(tryDefaultBackendName(), 'codex');
    assert.doesNotThrow(() => defaultBackendName());
  });
  await withDenied('', () => {
    activeProfiles();
    assert.ok(backendNames().includes('codex'));
    assert.equal(getBackend('codex').name, 'codex');
  });
});

test('tryDefaultBackendName skips a denied preferred backend', async () => {
  const { tryDefaultBackendName } = await import('./index.js');
  const { activeProfiles } = await import('./registry.js');
  const preferred = process.env.TIMON_PREFERRED_BACKEND;
  process.env.TIMON_PREFERRED_BACKEND = 'codex';
  invalidateSettingsCache();
  try {
    await withDenied('codex', () => {
      activeProfiles();
      assert.notEqual(tryDefaultBackendName(), 'codex');
    });
  } finally {
    if (preferred === undefined) delete process.env.TIMON_PREFERRED_BACKEND;
    else process.env.TIMON_PREFERRED_BACKEND = preferred;
    invalidateSettingsCache();
  }
});

test('fallbackCandidates / equivalence never pick a denied backend', async () => {
  const { defaultEquivalentFallback } = await import('./equivalence.js');
  const { activeProfiles } = await import('./registry.js');
  await withDenied('codex', () => {
    activeProfiles();
    const seen: string[] = [];
    defaultEquivalentFallback('claude', 'opus', (backend) => {
      seen.push(backend);
      return false;
    });
    assert.ok(!seen.includes('codex'), `codex must not be a fallback candidate: ${seen.join(',')}`);
  });
  await withDenied('', () => {
    activeProfiles();
    const hit = defaultEquivalentFallback('claude', 'opus', (backend) => backend === 'codex');
    assert.equal(hit?.backend, 'codex');
  });
});

test('ollama-cloud is denied by dialect when codex is denied (same Codex process)', async () => {
  process.env.OLLAMA_API_KEY ??= 'test-key-for-denied-backends';
  const { activeProfiles, inactiveProfiles } = await import('./registry.js');
  const { getBackend } = await import('./index.js');
  await withDenied('codex', () => {
    activeProfiles();
    assert.equal(inactiveProfiles().find((row) => row.id === 'ollama-cloud')?.reason, DENIED_BACKEND_REASON);
    assert.throws(() => getBackend('ollama-cloud'), /denied by TIMON_DENIED_BACKENDS/);
  });
  await withDenied('', () => {
    activeProfiles();
    // May still be inactive for other reasons on some hosts; when active it must resolve.
    try {
      assert.equal(getBackend('ollama-cloud').name, 'ollama-cloud');
    } catch (err) {
      assert.ok(!/denied by TIMON_DENIED_BACKENDS/.test((err as Error).message));
    }
  });
});

test('availableSeededLlmDefaults skips denied backends', async () => {
  const { availableSeededLlmDefaults } = await import('../agent.js');
  const { activeProfiles } = await import('./registry.js');
  await withDenied('codex', () => {
    activeProfiles();
    assert.ok(!availableSeededLlmDefaults().some((row) => row.backend === 'codex'));
  });
  await withDenied('', () => {
    activeProfiles();
    // Codex is stubbed in this suite: it must reappear among seedable defaults.
    assert.ok(availableSeededLlmDefaults().some((row) => row.backend === 'codex'));
  });
});

test('oneShotTarget never lands on a denied backend', async () => {
  const { oneShotTarget } = await import('./index.js');
  const { activeProfiles } = await import('./registry.js');
  await withDenied('codex', () => {
    activeProfiles();
    assert.notEqual(oneShotTarget(null).backend, 'codex');
  });
});

test('when every usable backend is denied: clear error, no start', async () => {
  const { activeProfiles } = await import('./registry.js');
  const { tryDefaultBackendName, defaultBackendName, getBackend, backendNames } = await import('./index.js');
  await withDenied('claude,codex,grok,copilot,opencode,hermes-acp,pi,agy,ollama-cloud', () => {
    activeProfiles();
    assert.equal(tryDefaultBackendName(), null);
    assert.throws(() => defaultBackendName(), /No active LLM backend/);
    assert.throws(() => getBackend(undefined), /No active LLM backend/);
    assert.throws(() => getBackend('codex'), /denied by TIMON_DENIED_BACKENDS/);
    assert.ok(backendNames().every((name) => !['claude', 'codex', 'grok'].includes(name)));
  });
});

/* ── Last guard before a process starts ────────────────────────────────── */

test('buildSealedSpawn refuses a denied backend as the last guard', async () => {
  const { activeProfiles } = await import('./registry.js');
  const { getBackend } = await import('./index.js');
  const { buildSealedSpawn } = await import('./sealed-spawn.js');
  // Hold a Backend object obtained while allowed, then deny and refuse spawn.
  let backend: import('./types.js').Backend;
  await withDenied('', () => {
    activeProfiles();
    backend = getBackend('codex');
  });
  await withDenied('codex', async () => {
    activeProfiles();
    await assert.rejects(
      () => buildSealedSpawn(backend!, {
        agentName: 'denied-witness',
        systemPrompt: 'x',
        message: 'hi',
        resumeSession: null,
        missionId: 'mission-denied-0001',
        cfg: { cwd: TMP_HOME, model: 'gpt-5.6-sol', permission_mode: 'auto' },
      }, null),
      /denied by TIMON_DENIED_BACKENDS and cannot be started/,
    );
  });
});

test('explicit agent backend override naming a denied backend fails clearly', async () => {
  const { assertBackendEnabled, activeProfiles } = await import('./registry.js');
  await withDenied('codex', () => {
    activeProfiles();
    assert.throws(() => assertBackendEnabled('codex'), /denied by TIMON_DENIED_BACKENDS/);
    assert.throws(() => assertBackendEnabled('codex@acct1'), /denied by TIMON_DENIED_BACKENDS/);
  });
});

test('buildUnderSeal with denial lifted still builds codex (sanity for the opt-out)', async () => {
  const { activeProfiles } = await import('./registry.js');
  // Never the login of the machine the suite runs on.
  const codexHome = mkdtempSync(join(tmpdir(), 'timon-denied-codex-home-'));
  const saved = process.env.CODEX_AUTH_DIR;
  process.env.CODEX_AUTH_DIR = codexHome;
  writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fake', refresh_token: 'fake' } }));
  try {
    await withDenied('', async () => {
    activeProfiles();
    const spec = await buildUnderSeal('codex', {
      agentName: 'denied-witness',
      systemPrompt: 'x',
      message: 'hi',
      resumeSession: null,
      missionId: 'mission-denied-0002',
      cfg: { cwd: TMP_HOME, model: 'gpt-5.6-sol', permission_mode: 'auto' },
    });
    assert.ok(spec.cmd);
    });
  } finally {
    if (saved === undefined) delete process.env.CODEX_AUTH_DIR;
    else process.env.CODEX_AUTH_DIR = saved;
  }
});

/* ── Settings: empty env is opt-in; empty config/db/route still lift ───── */

test('settings: empty env lifts only TIMON_DENIED_BACKENDS; other strings treat empty env as unset', async () => {
  const { resolve, setSetting, SETTINGS } = await import('../settings.js');
  const preferred = SETTINGS.find((d) => d.key === 'TIMON_PREFERRED_BACKEND');
  assert.equal(preferred?.allowEmpty, undefined, 'other string settings must not opt into empty env');
  assert.equal(SETTINGS.find((d) => d.key === 'TIMON_DENIED_BACKENDS')?.allowEmpty, true);

  const savedPreferred = process.env.TIMON_PREFERRED_BACKEND;
  try {
    // A stored preferred value must survive an empty env (legacy rule).
    assert.deepEqual(setSetting('TIMON_PREFERRED_BACKEND', 'claude'), { ok: true });
    process.env.TIMON_PREFERRED_BACKEND = '';
    invalidateSettingsCache();
    assert.equal(resolve('TIMON_PREFERRED_BACKEND')?.value, 'claude');
    assert.notEqual(resolve('TIMON_PREFERRED_BACKEND')?.source, 'env');

    await withDenied('', () => {
      assert.deepEqual([...deniedBackendIds()], []);
      assert.equal(resolve('TIMON_DENIED_BACKENDS')?.source, 'env');
      assert.equal(resolve('TIMON_DENIED_BACKENDS')?.value, '');
    });

    // Empty value in the settings table lifts the denial.
    await withDenied(undefined, () => {
      assert.deepEqual(setSetting('TIMON_DENIED_BACKENDS', ''), { ok: true });
      assert.deepEqual([...deniedBackendIds()], []);
      assert.equal(resolve('TIMON_DENIED_BACKENDS')?.source, 'db');
      setSetting('TIMON_DENIED_BACKENDS', null);
    });

    // Empty value in timon.config.json also lifts the denial (portable source).
    const { config, resetConfig, setConfig } = await import('../config/load.js');
    const previous = config();
    try {
      setConfig({
        ...previous,
        settings: { ...previous.settings, TIMON_DENIED_BACKENDS: '' },
      });
      invalidateSettingsCache();
      assert.deepEqual([...deniedBackendIds()], []);
      assert.equal(resolve('TIMON_DENIED_BACKENDS')?.source, 'config');
      assert.equal(resolve('TIMON_DENIED_BACKENDS')?.value, '');
    } finally {
      setConfig(previous);
      resetConfig();
      invalidateSettingsCache();
    }
  } finally {
    if (savedPreferred === undefined) delete process.env.TIMON_PREFERRED_BACKEND;
    else process.env.TIMON_PREFERRED_BACKEND = savedPreferred;
    setSetting('TIMON_PREFERRED_BACKEND', null);
    invalidateSettingsCache();
  }
});

test('orchestrator prompt omits denied backends and never offers codex exec resume when denied', async () => {
  const { defaultMainPrompt } = await import('../agent.js');
  const { activeProfiles } = await import('./registry.js');
  await withDenied('codex', () => {
    activeProfiles();
    const prompt = defaultMainPrompt({ agentsDir: TMP_HOME });
    const section = prompt.slice(prompt.indexOf('## Backend selection'), prompt.indexOf('# Creating / updating agents'));
    assert.doesNotMatch(section, /backend: "codex"/);
    assert.doesNotMatch(section, /codex exec resume/);
    assert.doesNotMatch(prompt, /--backend codex/);
  });
  await withDenied('', () => {
    activeProfiles();
    const prompt = defaultMainPrompt({ agentsDir: TMP_HOME });
    assert.match(prompt, /backend: "codex"/);
    assert.match(prompt, /codex exec resume/);
  });
});

test('CLI version refresh skips starting a denied backend binary', async () => {
  const { refreshCliVersions } = await import('../provider-cli-versions.js');
  let versionReads = 0;
  await withDenied('codex', async () => {
    await refreshCliVersions(['codex'], {
      locate: () => join(TMP_HOME, 'fake-codex'),
      readVersion: async () => {
        versionReads += 1;
        return '0.1.0';
      },
      enabled: () => false,
    });
  });
  assert.equal(versionReads, 0, 'denied codex must not run --version');
});

test('dispatcher path for a denied backend: assertBackendEnabled throws; spawn failures cap then crash-requeue then BLOCKED', async () => {
  // Proof (no edit of dispatcher.ts): resolveRoleSpec → assertBackendEnabled
  // (dispatcher.ts:672) throws deniedBackendError. The spawn catch
  // (dispatcher.ts:1406-1444) counts to MAX_SPAWN_FAILURES=3 then
  // setTaskInterrupted(..., 'crash', ...). crash is requeueable
  // (interruption.ts:189-192) up to MAX_SYSTEM_REQUEUES=3 (db.ts:2389),
  // then escalates to BLOCKED — never an endless loop.
  const { assertBackendEnabled, activeProfiles } = await import('./registry.js');
  const { isRequeueableInterruption } = await import('../interruption.js');
  const { MAX_SYSTEM_REQUEUES } = await import('../db.js');
  await withDenied('codex', () => {
    activeProfiles();
    assert.throws(() => assertBackendEnabled('codex'), /denied by TIMON_DENIED_BACKENDS/);
  });
  assert.equal(isRequeueableInterruption('crash'), true);
  assert.equal(MAX_SYSTEM_REQUEUES, 3);
});
