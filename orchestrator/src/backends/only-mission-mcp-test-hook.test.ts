/**
 * Codex p13s4codex3 Nr. 2 — `allowOnlyMissionMcpDialectForTest` is a TEST path: once the daemon's
 * plugin loader exists (or the boot announced it), a call to it — a plugin's `apply`, a plugin's
 * request handler — changes nothing, so a plugin can never enable a General mission on its own
 * dialect. The seal is set before any plugin module is imported and never lifts.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';

const registry = await import('./registry.js');
const { PluginLoader } = await import('../plugins/loader.js');
const { daemonHost } = await import('../plugins/context.js');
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

test('before any plugin loader, a test may let its own fake dialect run a General mission', () => {
  register('hook-before');
  assert.equal(registry.backendRunsOnlyMissionMcp('hook-before'), false);
  registry.allowOnlyMissionMcpDialectForTest('hook-before');
  assert.equal(registry.backendRunsOnlyMissionMcp('hook-before'), true);
});

test('once the plugin loader exists, a plugin-like call to the hook is refused and enables nothing', () => {
  const ctx = new Context();
  // What the daemon's boot constructs before it imports a single plugin module.
  new PluginLoader(ctx, { dir: 'unused', host: daemonHost(ctx), allowUnsigned: () => false });
  // A plugin's apply: it registers its dialect, then reaches for the hook.
  register('hook-plugin');
  assert.throws(() => registry.allowOnlyMissionMcpDialectForTest('hook-plugin'), /sealed/);
  assert.equal(registry.backendRunsOnlyMissionMcp('hook-plugin'), false);
  // What a test allowed before the seal no longer counts either: a plugin cannot ride on it.
  assert.equal(registry.backendRunsOnlyMissionMcp('hook-before'), false);
});
