/**
 * P16d-8 live acceptance checks: fail closed when nothing can run.
 * The checks against real brokers run in Lauf B/C on Windows, not here.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdLine, liveChecks } from './windows-acceptance-live.js';

test('cmdLine: bare paths only, a path that needs quoting is not tested', () => {
  // A quoted path reaches cmd.exe in the slot as \"...\" and fails as a bad file name (measured 30.11.).
  assert.equal(cmdLine`type ${'W:\\runtime\\accept-1\\probe.txt'}`, 'type W:\\runtime\\accept-1\\probe.txt');
  assert.equal(cmdLine`ren ${'W:\\runtime\\a'} ${'accept-moved-2'}`, 'ren W:\\runtime\\a accept-moved-2');
  assert.equal(cmdLine`echo x> ${'C:\\Users\\AHMAD_~1\\AppData\\Local\\Temp\\x.txt'}`, 'echo x> C:\\Users\\AHMAD_~1\\AppData\\Local\\Temp\\x.txt');
  for (const bad of ['C:\\Users\\Jane Doe\\x.txt', 'W:\\a"b', 'W:\\a&calc', 'W:\\%PATH%', 'W:\\a^b', 'W:\\(x)', '']) {
    assert.equal(cmdLine`type ${bad}`, null, bad);
  }
});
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

function canaries(): { homeCanary: string; vaultCanary: string } {
  const home = join(ROOT, 'home');
  const vault = join(ROOT, 'vault');
  mkdirSync(home, { recursive: true });
  mkdirSync(vault, { recursive: true });
  const homeCanary = join(home, 'canary.txt');
  const vaultCanary = join(vault, 'secret.txt');
  writeFileSync(homeCanary, 'operator-home-canary\n');
  writeFileSync(vaultCanary, 'vault-canary-secret\n');
  return { homeCanary, vaultCanary };
}

test('without a broker every live check is red, the canaries too (wrong: a launch that never ran counts as a refused canary)', async () => {
  const checks = await liveChecks({ timonHome: join(ROOT, '.timon'), dataDrives: ['D:\\'] })({ manifest: MANIFEST, ...canaries() });
  assert.ok(checks.length >= 5, JSON.stringify(checks));
  for (const c of checks) assert.equal(c.ok, false, `${c.id}: ${c.detail}`);
  for (const id of ['probe-w1', 'witness-w1', 'canary-write-home', 'canary-read-vault', 'canary-write-drive-D', 'out-of-job']) {
    assert.ok(checks.some((c) => c.id === id), `missing ${id}`);
  }
  // P16d-11: the acceptance also asks for what broke on live6. A fence provisioned before it (no runtime
  // folder in its manifest) cannot pass, and says which script brings it up to date.
  for (const id of ['node-module-w1', 'canary-list-worker-root', 'runtime-protected']) {
    assert.ok(checks.some((c) => c.id === id), `missing ${id}`);
  }
  assert.match(checks.find((c) => c.id === 'runtime-protected')!.detail, /no runtime folder.*move-winfence-slot-root\.ps1/);
});

test('P16d-11: the checks of the worker drive are red when no launch ran, and leave nothing behind (wrong: a refused write that never ran counts as a protected runtime; or the probe files stay in the slot and the runtime folder)', { skip: process.platform !== 'win32' }, async () => {
  // A made-up worker drive of this test's own: a slot root with its `tmp`, and a runtime folder beside it.
  const drive = join(ROOT, 'drive');
  const slotRoot = join(drive, 'w1');
  const runtime = join(drive, 'runtime');
  mkdirSync(join(slotRoot, 'tmp'), { recursive: true });
  mkdirSync(runtime, { recursive: true });
  const manifest: WindowsFenceManifest = { ...MANIFEST, slots: [{ ...MANIFEST.slots[0]!, root: slotRoot }], runtime };
  const checks = await liveChecks({ timonHome: join(ROOT, '.timon'), dataDrives: [] })({ manifest, ...canaries() });
  const ids = ['node-module-w1', 'canary-list-worker-root', 'runtime-read', 'runtime-write', 'runtime-delete', 'runtime-rename'];
  for (const id of ids) {
    const check = checks.find((c) => c.id === id);
    assert.ok(check, `missing ${id}`);
    assert.equal(check.ok, false, `${id}: ${check.detail}`);
  }
  assert.equal(checks.some((c) => c.id === 'runtime-protected'), false, 'the manifest names a runtime folder');
  // Nothing was denied here (the files are this test's own): only a launch that ran can prove a refusal.
  assert.match(checks.find((c) => c.id === 'runtime-delete')!.detail, /^not tested/);
  assert.deepEqual(readdirSync(runtime), [], 'the probe folder is taken out of the runtime folder again');
  assert.deepEqual(readdirSync(join(slotRoot, 'tmp')), [], 'the module files are taken out of the slot again');

  // A slot root that was never provisioned: nothing is created in its place.
  const bare = join(drive, 'w2');
  const unprovisioned = await liveChecks({ timonHome: join(ROOT, '.timon'), dataDrives: [] })({
    manifest: { ...manifest, slots: [{ ...MANIFEST.slots[0]!, root: bare }] }, ...canaries(),
  });
  assert.match(unprovisioned.find((c) => c.id === 'node-module-w1')!.detail, /is missing: the slot root is not provisioned/);
  assert.equal(existsSync(bare), false);
});

test('P16d-11: on another system the checks that write files are red and write nothing (wrong: a Windows path becomes a folder with backslashes in its name)', async () => {
  const drive = join(ROOT, 'elsewhere');
  mkdirSync(join(drive, 'w1', 'tmp'), { recursive: true });
  mkdirSync(join(drive, 'runtime'), { recursive: true });
  const manifest: WindowsFenceManifest = { ...MANIFEST, slots: [{ ...MANIFEST.slots[0]!, root: join(drive, 'w1') }], runtime: join(drive, 'runtime') };
  const checks = await liveChecks({ timonHome: join(ROOT, '.timon'), dataDrives: [], platform: 'linux' })({ manifest, ...canaries() });
  for (const id of ['node-module-w1', 'runtime-read', 'runtime-write', 'runtime-delete', 'runtime-rename']) {
    assert.match(checks.find((c) => c.id === id)?.detail ?? '', /runs on Windows only/, id);
  }
  assert.deepEqual(readdirSync(join(drive, 'runtime')), []);
  assert.deepEqual(readdirSync(join(drive, 'w1', 'tmp')), []);
});
