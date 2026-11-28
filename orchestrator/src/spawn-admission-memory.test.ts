/**
 * P16a: Windows physical-memory admission in canSpawnMission.
 * freemem is injected; os globals are never monkeypatched.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canSpawnMission } from './agent.js';

test('win32: freemem below minFreeRamMb → low_memory', () => {
  // Catches: Windows still admitting when physical RAM is under the floor
  // (loadavg is always 0 there, so the CPU check never fires).
  const adm = canSpawnMission({
    platform: 'win32',
    loadavg: () => [0, 0, 0], // the real runner load must not decide
    minFreeRamMb: 4096,
    freemem: () => 512 * 1024 * 1024, // 512 MiB free
  });
  assert.equal(adm.ok, false);
  assert.equal(adm.code, 'low_memory');
  assert.match(adm.reason ?? '', /low memory/i);
});

test('win32: null minFreeRamMb → allowed (no RAM check)', () => {
  // Catches: treating null as 0 and refusing every Windows spawn.
  const adm = canSpawnMission({
    platform: 'win32',
    loadavg: () => [0, 0, 0], // the real runner load must not decide
    minFreeRamMb: null,
    freemem: () => 1, // tiny; must not matter
  });
  assert.equal(adm.ok, true);
});

test('win32: freemem above threshold → allowed', () => {
  // Catches: comparing bytes to MiB without converting (false low_memory).
  const adm = canSpawnMission({
    platform: 'win32',
    loadavg: () => [0, 0, 0], // the real runner load must not decide
    minFreeRamMb: 1024,
    freemem: () => 8 * 1024 * 1024 * 1024,
  });
  assert.equal(adm.ok, true);
});

test('linux: minFreeRamMb is ignored (loadavg path unchanged)', () => {
  // Catches: applying the Windows RAM floor on Linux/macOS.
  const adm = canSpawnMission({
    platform: 'linux',
    minFreeRamMb: 99_000,
    freemem: () => 1,
    loadavg: () => [0, 0, 0],
  });
  assert.equal(adm.ok, true);
});
