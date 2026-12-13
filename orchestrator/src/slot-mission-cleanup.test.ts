/**
 * Finished-mission cleanup inside Windows worker slots: only folders named by
 * a mission id the DB knows as finished, never a running one, never outside
 * the slot's missions\ tree.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWinPath, winFold } from './host/windows-fence-contract.js';
import type { SlotFs } from './host/windows-slot-files.js';
import {
  SLOT_MISSION_SWEEP_AGE_MS, listSlotMissionFolderIds, removeSlotMissionFolder,
  slotMissionRemovable, slotRootsFromManifestFile, sweepSlotMissionFolders,
} from './slot-mission-cleanup.js';

const W1 = 'W:\\w1';
const W2 = 'W:\\w2';
const DONE = 'aaaaaaaa-0000-4000-8000-00000000000a';
const LIVE = 'bbbbbbbb-0000-4000-8000-00000000000b';
const OLD = 'cccccccc-0000-4000-8000-00000000000c';
const DAY = 24 * 60 * 60 * 1000;

const key = (path: string): string => normalizeWinPath(path).toUpperCase();

/** In-memory Windows paths: dirs, files, and links (never followed on remove). */
function memFs(seed: Record<string, string | null> = {}): SlotFs & { paths(): string[] } {
  const dirs = new Map<string, string>();
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  const putDir = (path: string): void => {
    const n = normalizeWinPath(path);
    dirs.set(key(n), n);
    const parent = n.includes('\\') ? n.slice(0, n.lastIndexOf('\\')) : '';
    if (parent && parent.length >= 2 && !dirs.has(key(parent)) && !files.has(key(parent))) putDir(parent);
  };
  for (const [path, data] of Object.entries(seed)) {
    const n = normalizeWinPath(path);
    if (data === null) putDir(n);
    else {
      putDir(n.includes('\\') ? n.slice(0, n.lastIndexOf('\\')) : n);
      files.set(key(n), n);
    }
  }
  const fs: SlotFs & { paths(): string[] } = {
    kind(path) {
      const k = key(path);
      if (links.has(k)) return 'link';
      if (dirs.has(k)) return 'dir';
      if (files.has(k)) return 'file';
      return null;
    },
    list(dir) {
      const prefix = `${key(dir)}\\`;
      const names = new Set<string>();
      for (const path of [...dirs.values(), ...files.values(), ...links.values()]) {
        const k = key(path);
        if (!k.startsWith(prefix)) continue;
        const rest = path.slice(normalizeWinPath(dir).length + 1);
        const name = rest.split('\\')[0];
        if (name) names.add(name);
      }
      return [...names];
    },
    read: () => Buffer.alloc(0),
    write() { /* unused */ },
    copy() { /* unused */ },
    mkdir(path) { putDir(path); },
    remove(path) {
      const k = key(path);
      const prefix = `${k}\\`;
      for (const map of [dirs, files, links]) {
        for (const id of [...map.keys()]) {
          if (id === k || id.startsWith(prefix)) map.delete(id);
        }
      }
    },
    paths: () => [...new Set([...dirs.values(), ...files.values(), ...links.values()])],
  };
  return fs;
}

test('slotMissionRemovable: running or unknown missions stay; finished idle ones go', () => {
  const now = 1_000_000;
  const lifeOf = (id: string) => {
    if (id === LIVE) return { live: true, endedAt: null };
    if (id === DONE) return { live: false, endedAt: now - 60_000 };
    return null;
  };
  assert.equal(slotMissionRemovable(LIVE, { lifeOf, minAgeMs: 0, now }), false);
  assert.equal(slotMissionRemovable('no-such', { lifeOf, minAgeMs: 0, now }), false);
  assert.equal(slotMissionRemovable(DONE, { lifeOf, landingHolds: () => false, minAgeMs: 0, now }), true);
  assert.equal(slotMissionRemovable(DONE, { lifeOf, landingHolds: () => true, minAgeMs: 0, now }), false);
});

test('slotMissionRemovable: aged sweep clears a held folder after two days', () => {
  const now = 10 * DAY;
  const lifeOf = () => ({ live: false, endedAt: now - SLOT_MISSION_SWEEP_AGE_MS - 1 });
  assert.equal(slotMissionRemovable(OLD, { lifeOf, landingHolds: () => true, minAgeMs: SLOT_MISSION_SWEEP_AGE_MS, now }), true);
  assert.equal(slotMissionRemovable(OLD, {
    lifeOf: () => ({ live: false, endedAt: now - DAY }),
    landingHolds: () => true,
    minAgeMs: SLOT_MISSION_SWEEP_AGE_MS,
    now,
  }), false);
});

test('sweep removes only finished mission folders inside the slot root (wrong: running kept, foreign paths untouched)', () => {
  const fs = memFs({
    [`${W1}\\missions\\${DONE}\\work\\repo\\file.txt`]: 'clone',
    [`${W1}\\missions\\${DONE}\\review\\base.bundle`]: 'b',
    [`${W1}\\missions\\${LIVE}\\work\\repo\\x`]: 'live',
    [`${W1}\\cache\\npm\\index`]: 'keep',
    [`${W2}\\missions\\${OLD}\\home\\provider-codex\\rollout`]: 'old',
  });
  const now = Date.now();
  const logs: string[] = [];
  const tally = sweepSlotMissionFolders({
    slotRoots: [W1, W2],
    fs,
    now,
    minAgeMs: 0,
    landingHolds: () => false,
    lifeOf: (id) => {
      if (id === LIVE) return { live: true, endedAt: null };
      if (id === DONE) return { live: false, endedAt: now - 1_000 };
      if (id === OLD) return { live: false, endedAt: now - 1_000 };
      return null;
    },
    log: (line) => logs.push(line),
  });
  assert.equal(tally.removed, 2);
  assert.ok(tally.missions.includes(DONE));
  assert.ok(tally.missions.includes(OLD));
  assert.equal(fs.kind(`${W1}\\missions\\${DONE}`), null);
  assert.equal(fs.kind(`${W1}\\missions\\${LIVE}\\work\\repo\\x`), 'file');
  assert.equal(fs.kind(`${W1}\\cache\\npm\\index`), 'file');
  assert.equal(fs.kind(`${W2}\\missions\\${OLD}`), null);
  assert.match(logs[0] ?? '', /removed 2 finished mission folder/);
});

test('sweep leaves a finished mission whose landing still holds the result', () => {
  const fs = memFs({ [`${W1}\\missions\\${DONE}\\work\\out\\result.bundle`]: 'r' });
  const now = Date.now();
  const tally = sweepSlotMissionFolders({
    slotRoots: [W1],
    fs,
    now,
    minAgeMs: 0,
    landingHolds: (id) => id === DONE,
    lifeOf: () => ({ live: false, endedAt: now - 1_000 }),
    log: () => {},
  });
  assert.equal(tally.removed, 0);
  assert.equal(fs.kind(`${W1}\\missions\\${DONE}\\work\\out\\result.bundle`), 'file');
});

test('removeSlotMissionFolder refuses an unsafe id and never touches siblings', () => {
  const fs = memFs({
    [`${W1}\\missions\\${DONE}\\work\\x`]: 'a',
    [`${W1}\\missions\\..\\cache\\evil`]: 'no',
  });
  assert.equal(removeSlotMissionFolder(W1, '..', fs), 0);
  assert.equal(removeSlotMissionFolder(W1, 'x/y', fs), 0);
  assert.ok(removeSlotMissionFolder(W1, DONE, fs) >= 0);
  assert.equal(fs.kind(`${W1}\\missions\\${DONE}`), null);
});

test('listSlotMissionFolderIds and slotRootsFromManifestFile', () => {
  const fs = memFs({
    [`${W1}\\missions\\${DONE}`]: null,
    [`${W1}\\missions\\not a mission`]: null,
  });
  assert.deepEqual(listSlotMissionFolderIds(W1, fs), [DONE]);
  assert.deepEqual(
    slotRootsFromManifestFile(() => ({ slots: [{ root: W1 }, { root: W2 }, { root: '' }, {}] })),
    [W1, W2],
  );
  assert.deepEqual(slotRootsFromManifestFile(() => { throw new Error('gone'); }), []);
});

test('winFold keeps mission id matching case-insensitive on Windows names', () => {
  assert.equal(winFold(DONE), winFold(DONE.toUpperCase()));
});
