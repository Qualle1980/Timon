/**
 * Removes finished missions' folders inside Windows worker slots
 * (`<slot>\missions\<missionId>\`: work, review, home, in).
 *
 * Today `disposeProviderScratch` / `tidyMissionHomes` only clear the provider
 * `home\<plugin>` tree; `work` and `review` (clones, result bundles) stayed and
 * filled the VHDX. This module deletes the whole mission folder of a mission
 * the DB records as finished for at least the given age (the caller passes the
 * provider-session retention: a finished mission stays resumable in its folder
 * until then). Only names that are mission ids the DB records as finished;
 * never a running mission; never anything outside a slot's `missions\` folder.
 */
import { lstatSync } from 'node:fs';
import { win32 } from 'node:path';
import { normalizeWinPath, winFold } from './host/windows-fence-contract.js';
import { nodeSlotFs, type SlotFs } from './host/windows-slot-files.js';

/** Folder name under `<slot>\missions\`: same shape as `windows-slot-home`. */
const MISSION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Periodic sweep: missions finished longer than this may go even if a landing still holds a result. */
export const SLOT_MISSION_SWEEP_AGE_MS = 2 * 24 * 60 * 60 * 1000;

export type SlotMissionLife = {
  /** Still needed (running, pinned, General): never remove. */
  readonly live: boolean;
  /** When the mission ended; null while running or unknown. */
  readonly endedAt: number | null;
};

export type SlotMissionCleanupTally = {
  readonly removed: number;
  readonly bytes: number;
  readonly missions: readonly string[];
};

export type SweepSlotMissionsInput = {
  /** Absolute slot roots from the fence manifest (`W:\w1`, …). */
  readonly slotRoots: readonly string[];
  /** Mission lifetime from the DB; null: unknown / no row → leave the folder. */
  readonly lifeOf: (missionId: string) => SlotMissionLife | null;
  /**
   * True while a landing still needs the folder (submitted / imported /
   * landing_failed with a result). Used only for the idle pass (`minAgeMs` 0).
   */
  readonly landingHolds?: (missionId: string) => boolean;
  /**
   * Idle pass (`0`): remove when finished and nothing holds the folder.
   * Aged pass (`SLOT_MISSION_SWEEP_AGE_MS`): remove when finished at least this long,
   * even if a landing still held the result.
   */
  readonly minAgeMs?: number;
  /** When set, only try these mission ids (after a land); else scan every slot. */
  readonly missionIds?: readonly string[];
  readonly now?: number;
  readonly fs?: SlotFs;
  readonly log?: (line: string) => void;
};

function missionsDir(slotRoot: string): string {
  return win32.join(normalizeWinPath(slotRoot), 'missions');
}

function missionFolder(slotRoot: string, missionId: string): string {
  return win32.join(missionsDir(slotRoot), missionId);
}

/**
 * Bytes under `path`, counting a link as the link entry only (never follows a
 * junction a slot account could plant toward the operator's tree).
 */
export function folderBytes(path: string, fs: SlotFs = nodeSlotFs): number {
  const kind = fs.kind(path);
  if (kind === null) return 0;
  if (kind === 'link' || kind === 'file') {
    try { return lstatSync(path).size; } catch { return 0; }
  }
  let total = 0;
  let names: string[];
  try { names = fs.list(path); } catch { return 0; }
  for (const name of names) total += folderBytes(win32.join(path, name), fs);
  return total;
}

/**
 * Removes `<slotRoot>\missions\<missionId>` when it is a plain folder named by
 * a safe mission id. Links at any step are removed as entries, never entered.
 * Returns bytes removed (0 when nothing was there).
 */
export function removeSlotMissionFolder(slotRoot: string, missionId: string, fs: SlotFs = nodeSlotFs): number {
  if (!MISSION_SEGMENT.test(missionId)) return 0;
  const root = normalizeWinPath(slotRoot);
  const missions = missionsDir(root);
  const dir = missionFolder(root, missionId);
  if (fs.kind(missions) !== 'dir') return 0;
  const kind = fs.kind(dir);
  if (kind === null) return 0;
  // Refuse a name that is not a plain folder or a link standing where the folder was.
  if (kind !== 'dir' && kind !== 'link') return 0;
  const bytes = folderBytes(dir, fs);
  try {
    fs.remove(dir);
  } catch {
    return 0;
  }
  return bytes;
}

function listMissionIds(slotRoot: string, fs: SlotFs): string[] {
  const dir = missionsDir(slotRoot);
  if (fs.kind(dir) !== 'dir') return [];
  let names: string[];
  try { names = fs.list(dir); } catch { return []; }
  return names.filter((name) => MISSION_SEGMENT.test(name) && (fs.kind(win32.join(dir, name)) === 'dir' || fs.kind(win32.join(dir, name)) === 'link'));
}

/**
 * Whether a finished mission's slot folder may be removed now.
 * - live / unknown / no endedAt → no
 * - idle (`minAgeMs` 0): finished and the landing does not hold the folder
 * - aged (`minAgeMs` > 0): finished at least that long
 */
export function slotMissionRemovable(
  missionId: string,
  opts: {
    lifeOf: (id: string) => SlotMissionLife | null;
    landingHolds?: (id: string) => boolean;
    minAgeMs: number;
    now: number;
  },
): boolean {
  if (!MISSION_SEGMENT.test(missionId)) return false;
  const life = opts.lifeOf(missionId);
  // Only ids the DB knows as finished: no row, or still live, stays.
  if (!life || life.live || life.endedAt == null) return false;
  const age = opts.now - life.endedAt;
  if (age < 0) return false;
  if (opts.minAgeMs > 0) return age >= opts.minAgeMs;
  return opts.landingHolds?.(missionId) !== true;
}

/**
 * Deletes finished missions' folders inside the given slot roots. Logs count
 * and approximate size on the daemon log when anything goes.
 */
export function sweepSlotMissionFolders(input: SweepSlotMissionsInput): SlotMissionCleanupTally {
  const fs = input.fs ?? nodeSlotFs;
  const now = input.now ?? Date.now();
  const minAgeMs = input.minAgeMs ?? SLOT_MISSION_SWEEP_AGE_MS;
  const log = input.log ?? ((line: string) => console.log(line));
  const removed: string[] = [];
  let bytes = 0;

  const targets = new Map<string, string>(); // folded mission id → spelling
  if (input.missionIds) {
    for (const id of input.missionIds) {
      if (MISSION_SEGMENT.test(id)) targets.set(winFold(id), id);
    }
  } else {
    for (const root of input.slotRoots) {
      for (const id of listMissionIds(root, fs)) targets.set(winFold(id), id);
    }
  }

  for (const missionId of targets.values()) {
    if (!slotMissionRemovable(missionId, {
      lifeOf: input.lifeOf,
      landingHolds: input.landingHolds,
      minAgeMs,
      now,
    })) continue;
    for (const root of input.slotRoots) {
      const dir = missionFolder(root, missionId);
      if (fs.kind(dir) === null) continue;
      const n = removeSlotMissionFolder(root, missionId, fs);
      if (n > 0 || fs.kind(dir) === null) {
        bytes += n;
        if (!removed.includes(missionId)) removed.push(missionId);
      }
    }
  }

  if (removed.length > 0) {
    const mb = (bytes / 1_048_576).toFixed(1);
    log(`[winfence] removed ${removed.length} finished mission folder(s) from worker slots (${mb} MB)`);
  }
  return { removed: removed.length, bytes, missions: removed };
}

/** Slot roots named in the fence manifest file; empty when absent or invalid. */
export function slotRootsFromManifestFile(read: () => unknown): string[] {
  try {
    const raw = read();
    if (!raw || typeof raw !== 'object') return [];
    const slots = (raw as { slots?: unknown }).slots;
    if (!Array.isArray(slots)) return [];
    const roots: string[] = [];
    for (const slot of slots) {
      if (!slot || typeof slot !== 'object') continue;
      const root = (slot as { root?: unknown }).root;
      if (typeof root === 'string' && root !== '') roots.push(root);
    }
    return roots;
  } catch {
    return [];
  }
}

/** Lists mission folder names under a slot's `missions\` (tests / callers). */
export function listSlotMissionFolderIds(slotRoot: string, fs: SlotFs = nodeSlotFs): string[] {
  return listMissionIds(slotRoot, fs);
}
