/**
 * P16 red tests: what Windows lacks today (design: Timon-Build/briefs/p16-entwurf.md).
 *
 * They fail on purpose until P16 lands. Windows only: on Linux and macOS a
 * fence exists and the admission reads a real load average.
 *
 * `node ../scripts/run-tests.mjs src/windows-isolation-gaps.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const onWindows = { skip: process.platform !== 'win32' ? 'Windows only' : false };

const { canSpawnMission } = await import('./agent.js');
const { getHost } = await import('./host/index.js');
const { hostFenceStatus } = await import('./resources.js');

// Expected red until the worker fence is on (`host.isolation.windows.enabled`, off by default since
// P16d-2), provisioned and accepted on this machine: the default host declares no fence.
test('P16 gap: Windows has no windows-account mission fence', { ...onWindows, todo: process.platform === 'win32' ? 'P16d: windows-account fence' : false }, () => {
  // host/index.ts: win32 falls through to createGenericHost, no fence.
  assert.equal(getHost().fence?.mechanism, 'windows-account', 'the Windows host declares no windows-account fence');
  assert.notEqual(hostFenceStatus(getHost().fence).state, 'unsupported');
});

test('P16 gap closed: with no fence, an unattended spawn is labelled UNFENCED under warn and refused under block', onWindows, () => {
  // P16a transition (TIMON_WINDOWS_UNATTENDED): never a silent unfenced start.
  const warn = canSpawnMission({ windowsUnattended: 'warn', minFreeRamMb: null });
  assert.equal(warn.ok, true);
  assert.equal(warn.label, 'UNFENCED', 'an unattended Windows spawn under warn carries the label');
  const block = canSpawnMission({ windowsUnattended: 'block', minFreeRamMb: null });
  assert.equal(block.ok, false, 'an unattended mission starts unfenced on Windows under block');
  assert.match(block.reason ?? '', /fence/i);
});
