/**
 * P16d-1 — pure list for `missionRouteRefused` (operator-only blocklist).
 * Each test names the wrong variant it catches.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-scope-routes-'));
await import('../tests/helpers/paid-license.js');

const { missionRouteRefused, normalizeMissionScopePath } = await import('./mission-scope.js');

/** One real route per operator category (method + path). */
const CATEGORY_SAMPLES: readonly { category: string; method: string; path: string }[] = [
  { category: 'terminal', method: 'POST', path: '/api/terminal/open' },
  { category: 'account-sign-in', method: 'POST', path: '/api/auth/login' },
  { category: 'plugin-installer', method: 'POST', path: '/api/plugins/-/install/confirm' },
  { category: 'deploy-hooks', method: 'POST', path: '/api/orchestrator/self/rebuild' },
  { category: 'config-settings', method: 'PUT', path: '/api/settings/host.tools' },
  { category: 'users-invitations', method: 'GET', path: '/api/invitations' },
  { category: 'setup-onboarding', method: 'POST', path: '/api/setup' },
  { category: 'vault-secrets-admin', method: 'POST', path: '/api/vault/proposals/p1/approve' },
  { category: 'operator-approvals', method: 'POST', path: '/api/triggers/t1/approve-script' },
  { category: 'host-tools-write', method: 'PUT', path: '/api/host/binaries/claude' },
];

test('missionRouteRefused: each operator category sample is refused by that category name', () => {
  for (const sample of CATEGORY_SAMPLES) {
    assert.equal(
      missionRouteRefused(sample.method, sample.path),
      sample.category,
      `catches wrong open ${sample.method} ${sample.path}`,
    );
  }
});

test('missionRouteRefused: routes missions need stay allowed (null)', () => {
  for (const [method, path] of [
    ['GET', '/api/tasks'],
    ['GET', '/api/tasks/t1'],
    ['POST', '/api/missions/m1/messages'],
    ['GET', '/api/memory/search'],
    ['GET', '/api/vault/search'],
    ['POST', '/api/vault/proposals'],
    ['POST', '/api/permissions/request'],
    // Wrong: a mission can no longer withdraw its own card, or use a credential it was granted.
    ['POST', '/api/permissions/card1/resolve'],
    ['POST', '/api/secrets/broker/http'],
    ['POST', '/api/secrets/broker/git'],
    ['GET', '/api/health'],
    ['POST', '/api/secrets/provision'],
    ['GET', '/api/mcp'],
  ] as const) {
    assert.equal(
      missionRouteRefused(method, path),
      null,
      `catches wrong refuse of mission work ${method} ${path}`,
    );
  }
});

test('missionRouteRefused: path tricks do not bypass the blocklist', () => {
  const base = '/api/terminal/open';
  for (const tricky of [
    `${base}/`,
    '/API/TERMINAL/OPEN',
    '/api//terminal//open',
    '/api/terminal%2Fopen',
    '/api/terminal/open/',
  ]) {
    assert.equal(
      missionRouteRefused('POST', tricky),
      'terminal',
      `catches bypass via ${tricky}`,
    );
  }
  assert.equal(missionRouteRefused('post', base), 'terminal', 'catches lowercase method bypass');
});

test('normalizeMissionScopePath: collapses slash tricks', () => {
  assert.equal(normalizeMissionScopePath('/api//terminal//open/'), '/api/terminal/open');
  assert.equal(normalizeMissionScopePath('/API/Terminal/Open'), '/api/terminal/open');
  assert.equal(normalizeMissionScopePath('/api/terminal%2Fopen'), '/api/terminal/open');
});
