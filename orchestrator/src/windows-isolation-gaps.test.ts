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

test('P16 gap: Windows has no mission fence at all', onWindows, () => {
  // host/index.ts L33-41: win32 falls through to createGenericHost, no fence.
  assert.equal(hostFenceStatus(getHost().fence).state, 'unsupported');
  // Desired (P16): a 'windows-job' fence exists; it may still be unsupported
  // on a PC that was never provisioned, but the host must declare one.
  assert.ok(getHost().fence, 'the Windows host declares no fence');
});

test('P16 gap: with no fence, an unattended spawn is still admitted', onWindows, () => {
  // agent.ts canSpawnMission: global cap and load average only. The default
  // mode `auto` then launches the mission unfenced with a warning.
  const adm = canSpawnMission();
  assert.equal(adm.ok, false, 'an unattended mission starts unfenced on Windows');
  assert.match(adm.reason ?? '', /fence/i);
});
