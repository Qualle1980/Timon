/**
 * Codex p13s4codex3 Nr. 2, the boot's half (a process of its own: the seal never lifts) — `allowOnlyMissionMcpDialectForTest` is a TEST path: once the daemon's
 * plugin loader exists (or the boot announced it), a call to it — a plugin's `apply`, a plugin's
 * request handler — changes nothing, so a plugin can never enable a General mission on its own
 * dialect. The seal is set before any plugin module is imported and never lifts.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const registry = await import('./registry.js');
type Dialect = import('./types.js').Dialect;

function fakeDialect(): Dialect {
  return {
    defaultCmd: 'nothing', persistentProcess: false, finishMissionOnExit: false,
    sessionResumable: false, sessionStore: 'global', permissionModel: 'none', rateLimitReporting: 'none', hostedConnectors: false,
    async buildSpawn(opts) { return { cmd: 'nothing', args: [], cwd: opts.cfg.cwd, initialStdin: null }; },
    writeUserInput() {},
    parseLine() { return []; },
    extractSessionId() { return null; },
    isSessionNotFoundError() { return false; },
  };
}

function register(id: string): void {
  registry.registerDialect(`${id}-owner`, id, fakeDialect());
  registry.registerProfile(`${id}-owner`, {
    id, dialect: id, label: id, vendor: 'Test', custom: true, defaultModel: 'm', models: [{ slug: 'm', label: 'm' }],
  });
}

test('the daemon boot seals the hook as soon as it announces the loader', () => {
  // `expectProviders()` is the boot's first word about plugins (kernel-boot), before the loader.
  registry.expectProviders();
  registry.providersLoaded();
  register('hook-boot');
  assert.throws(() => registry.allowOnlyMissionMcpDialectForTest('hook-boot'), /sealed/);
  assert.equal(registry.backendRunsOnlyMissionMcp('hook-boot'), false);
});
