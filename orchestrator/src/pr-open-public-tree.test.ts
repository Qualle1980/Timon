/**
 * P16d-7: the repository's own check script (`runPublicTree`, a `repo-script`
 * launch) gives back the worker slot its fence took exactly once, also when the
 * run throws; a fence that is not ready still holds the check back as before.
 * The fence is a made-up Windows worker fence on the daemon's host, so these
 * run the same on Linux CI.
 *
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getHost } from './host/index.js';
import type { HostFence } from './host/types.js';
import { runPublicTree } from './pr-open.js';
import { invalidateSettingsCache, setSetting } from './settings.js';

const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence-client.exe';
const REPO = realpathSync.native(mkdtempSync(join(tmpdir(), 'p16d7-repo-')));
mkdirSync(join(REPO, 'docs', 'oss'), { recursive: true });
writeFileSync(join(REPO, 'docs', 'oss', 'check-public-tree.mjs'), 'console.log("Blockers: 0")\n');

/** Runs `fn` with a Windows worker fence on the host (`ready` or not) that counts what it gives back. */
async function withFence(ready: boolean, fn: (released: string[]) => Promise<void>): Promise<void> {
  const host = getHost();
  const saved = host.fence;
  const released: string[] = [];
  const fence: HostFence = {
    mechanism: 'windows-account',
    probe: () => (ready ? { available: true, abi: 0 } : { available: false, reason: 'no worker slot provisioned (test)', abi: 0 }),
    wrap: (_policy, cmd, args, policyFile) => ({ cmd: HULL, args: ['run', '--request', policyFile, '--', cmd, ...args] }),
    witness: async () => ({ ran: true, status: 0, stderr: '' }),
    release: (policyFile) => { released.push(policyFile); },
  };
  host.fence = fence;
  try {
    await fn(released);
  } finally {
    host.fence = saved;
  }
}

afterEach(() => {
  setSetting('TIMON_WINDOWS_UNATTENDED', null);
  invalidateSettingsCache();
});

test('the repository script gives its slot back once when it is over', async () => {
  // Wrong: today's state, a slot leak at every PR check.
  await withFence(true, async (released) => {
    const ran: string[] = [];
    const out = await runPublicTree(REPO, 'feature', async (cmd) => {
      ran.push(cmd);
      return { code: 0, stdout: 'Blockers: 0\n', stderr: '', timedOut: false };
    });
    assert.deepEqual(out, { ran: true, ok: true, summary: 'Blockers: 0' });
    assert.deepEqual(ran, [HULL], 'started as the hull, no job around it');
    assert.equal(released.length, 1);
  });
});

test('the repository script gives its slot back once when its run throws', async () => {
  // Wrong: an exec error skips the release, the slot stays taken.
  await withFence(true, async (released) => {
    const out = await runPublicTree(REPO, 'feature', async () => { throw new Error('spawn EPERM (test)'); });
    assert.equal(out.ran, true);
    assert.match(out.ran ? out.summary : '', /^the check could not start: spawn EPERM/);
    assert.equal(released.length, 1);
  });
});

test('a fence that is not ready still holds the check back with the reason', async () => {
  // Wrong: the existing refusal changes, or the script runs unfenced.
  assert.deepEqual(setSetting('TIMON_WINDOWS_UNATTENDED', 'block'), { ok: true });
  invalidateSettingsCache();
  await withFence(false, async (released) => {
    let ran = 0;
    const out = await runPublicTree(REPO, 'feature', async () => { ran += 1; throw new Error('must not run'); });
    assert.equal(out.ran, true);
    assert.equal(out.ran && out.ok, false);
    assert.match(out.ran ? out.summary : '', /^the check is held back: /);
    assert.equal(ran, 0);
    assert.deepEqual(released, []);
  });
});
