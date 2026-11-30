/**
 * P16d-8 live acceptance checks: fail closed when nothing can run.
 * The checks against real brokers run in Lauf B/C on Windows, not here.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveChecks } from './windows-acceptance-live.js';
import type { WindowsFenceManifest } from './windows-fence-manifest.js';

const ROOT = mkdtempSync(join(tmpdir(), 'winfence-live-'));
const MANIFEST: WindowsFenceManifest = {
  version: 1,
  windowsBuild: '26100',
  group: { name: 'timon-test-workers', sid: 'S-1-5-21-1-2-3-2000' },
  slots: [{
    id: 'w1', account: 'timon-test-w1', sid: 'S-1-5-21-1-2-3-1001', root: 'C:\\TimonFenceThrowaway\\w1',
    profile: 'C:\\Users\\timon-test-w1', task: { name: 'TimonWinfence-w1', guid: 'g' }, capabilitySid: 'S-1-5-21-1-2-3-1001',
  }],
  // A launcher that does not exist: no launch can run.
  launcher: { path: join(ROOT, 'missing', 'timon-winfence.exe'), sha256: 'a'.repeat(64) },
  policy: { path: join(ROOT, 'policy'), sha256: 'b'.repeat(64) },
  protectedPaths: [],
  acls: [],
  createdAt: '2026-11-30T00:00:00.000Z',
};

test('without a broker every live check is red, the canaries too (wrong: a launch that never ran counts as a refused canary)', async () => {
  const home = join(ROOT, 'home');
  const vault = join(ROOT, 'vault');
  mkdirSync(home, { recursive: true });
  mkdirSync(vault, { recursive: true });
  const homeCanary = join(home, 'canary.txt');
  const vaultCanary = join(vault, 'secret.txt');
  writeFileSync(homeCanary, 'operator-home-canary\n');
  writeFileSync(vaultCanary, 'vault-canary-secret\n');
  const checks = await liveChecks({ timonHome: join(ROOT, '.timon'), dataDrives: ['D:\\'] })({ manifest: MANIFEST, homeCanary, vaultCanary });
  assert.ok(checks.length >= 5, JSON.stringify(checks));
  for (const c of checks) assert.equal(c.ok, false, `${c.id}: ${c.detail}`);
  for (const id of ['probe-w1', 'witness-w1', 'canary-write-home', 'canary-read-vault', 'canary-write-drive-D', 'out-of-job']) {
    assert.ok(checks.some((c) => c.id === id), `missing ${id}`);
  }
});
