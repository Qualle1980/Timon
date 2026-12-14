import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Capabilities, ModuleState } from '@/lib/capabilities';
import { grepaiApiAfter, grepaiOffInCapabilities, grepaiRowView } from './grepai-availability';
import type { Watcher } from './types';

const watcher: Watcher = {
  slug: 'acme', state: 'running', cwd: '/srv/acme', pid: 1, indexed_at: 0, index_age_ms: 0, index_bytes: 0,
  cwd_path: '/srv/acme', cwd_error: null, cwd_code: null,
};

function caps(modules: ModuleState[]): Capabilities {
  return {
    edition: 'test', profile: 'test', capabilities: [], modules, ui: { hidden: [], home: '/' },
    kernel: true, developer: { unsignedPlugins: false },
  };
}

test('a 404 means the grepai routes are not mounted; other failures keep what was known', () => {
  assert.equal(grepaiApiAfter(404, 'unknown'), 'unavailable');
  assert.equal(grepaiApiAfter(404, 'available'), 'unavailable');
  assert.equal(grepaiApiAfter(200, 'unknown'), 'available');
  assert.equal(grepaiApiAfter(500, 'available'), 'available');
  assert.equal(grepaiApiAfter(502, 'unknown'), 'unknown');
});

test('the module reported inactive (missing grepai or systemd) is unavailable without a request', () => {
  const missing: ModuleState = { id: '@timon/grepai', tier: 'dev', active: false, reason: 'requires', missing: ['grepai', 'systemd'] };
  assert.equal(grepaiOffInCapabilities(caps([missing])), true);
  assert.equal(grepaiOffInCapabilities(caps([{ ...missing, active: true, missing: [] }])), false);
  // Not loaded, or a daemon that does not list it: ask the route.
  assert.equal(grepaiOffInCapabilities(null), false);
  assert.equal(grepaiOffInCapabilities(caps([])), false);
});

test('the index row is drawn only when the routes answer, and never guesses a missing directory', () => {
  assert.equal(grepaiRowView('unavailable', null), 'hidden');
  assert.equal(grepaiRowView('unknown', null), 'hidden');
  assert.equal(grepaiRowView('available', null), 'pending');
  assert.equal(grepaiRowView('available', watcher), 'watcher');
});
