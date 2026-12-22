/**
 * Whether two folders lie on one physical disk: a second partition or a virtual disk whose file is
 * on the same disk is no second place. The disks are played by the test.
 *
 * `npm test -- src/host/same-disk.test.ts`
 */
import '../test-home.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { sameDiskProbe } = await import('./same-disk.js');
type SameDiskDeps = import('./same-disk.js').SameDiskDeps;

/** C: and D: two disks, E: a second partition of D:'s disk, W: a virtual disk in a file on D:. */
const DISKS = JSON.stringify({
  partitions: [{ letter: 'C', disk: 0 }, { letter: 'D', disk: 1 }, { letter: 'E', disk: 1 }, { letter: 'W', disk: 2 }, { letter: 'S', disk: 3 }, { letter: 'V', disk: 4 }],
  disks: [
    { number: 0, bus: 'NVMe', location: 'Integrated : Bus 3' }, { number: 1, bus: 'USB', location: 'Integrated : Bus 0' },
    { number: 2, bus: 'File Backed Virtual', location: 'D:\\Workers.vhdx' }, { number: 3, bus: 'Spaces', location: null },
    { number: 4, bus: 'File Backed Virtual', location: null },
  ],
});

function windows(over: Partial<SameDiskDeps> = {}) {
  let calls = 0;
  const probe = sameDiskProbe({
    platform: 'win32',
    query: async () => { calls += 1; return DISKS; },
    realpath: (path) => path,
    device: () => 1,
    ...over,
  });
  return { probe, calls: () => calls };
}

test('the physical disk decides, a virtual disk counts as the disk its file is on, one query per run', async () => {
  const { probe, calls } = windows();
  assert.equal(await probe('D:/projects/a', 'C:\\backup'), false);
  assert.equal(await probe('W:\\wg\\a', 'C:\\backup'), false);
  assert.equal(await probe('W:\\wg\\a', 'D:\\backup'), true, 'the file of W: lies on D:');
  assert.equal(await probe('E:\\a', 'D:\\backup'), true, 'two partitions of one disk');
  assert.equal(calls(), 1);
});

test('without a certain answer it is the same disk, never "secured" by mistake', async () => {
  const { probe } = windows();
  for (const path of ['X:\\a', '\\\\server\\share\\a', 'S:\\pool', 'V:\\a']) assert.equal(await probe(path, 'C:\\backup'), true, path);
  assert.equal(await windows({ query: async () => { throw new Error('timed out'); } }).probe('D:\\a', 'C:\\b'), true);
  assert.equal(await windows({ query: async () => 'not json' }).probe('D:\\a', 'C:\\b'), true);
  // A volume mounted into a folder is not the disk its path names.
  assert.equal(await windows({ device: (path) => (path === 'D:\\mounted' ? 7 : 1) }).probe('D:\\mounted', 'C:\\b'), true);
  assert.equal(await windows({ realpath: () => { throw new Error('gone'); } }).probe('D:\\a', 'C:\\b'), true);
});

test('other systems compare the device, and ask nothing', async () => {
  const { probe, calls } = windows({ platform: 'linux', device: (path) => (path === '/mnt/b' ? 2 : 1) });
  assert.equal(await probe('/home/a', '/mnt/b'), false);
  assert.equal(await probe('/home/a', '/home/b'), true);
  assert.equal(calls(), 0);
});
