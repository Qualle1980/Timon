/**
 * Whether two folders lie on the same physical disk, so that a copy next to the original is not
 * called safe. On Windows a drive letter or a device number says nothing about that: a second
 * partition shares its disk, and a virtual disk (a `.vhdx`) lives in a file on another one. The
 * disks are asked once per probe. Without a certain answer the two count as the same disk. Other
 * systems compare the device of the two folders.
 */
import { realpathSync, statSync } from 'node:fs';
import { win32 } from 'node:path';
import { execFileHost } from './index.js';

const QUERY_TIMEOUT_MS = 20_000;
/** A virtual disk on a virtual disk; anything deeper is not followed. */
const DEPTH_MAX = 3;
/** Buses behind which one number does not name one piece of hardware that could be compared. */
const UNKNOWN_BUS = /^(spaces|virtual|iscsi|unknown)?$/i;

const DISK_QUERY = "$ErrorActionPreference='Stop'; @{"
  + "partitions=@(Get-Partition | Where-Object DriveLetter | Select-Object @{n='letter';e={[string]$_.DriveLetter}},@{n='disk';e={$_.DiskNumber}});"
  + "disks=@(Get-Disk | Select-Object @{n='number';e={$_.Number}},@{n='bus';e={[string]$_.BusType}},@{n='location';e={$_.Location}})"
  + '} | ConvertTo-Json -Compress -Depth 3';

export type SameDiskDeps = {
  platform: NodeJS.Platform;
  /** The disks and partitions of a Windows machine, as the JSON of `DISK_QUERY`. */
  query: () => Promise<string>;
  realpath: (path: string) => string;
  device: (path: string) => number;
};

export type SameDiskProbe = (a: string, b: string) => Promise<boolean>;

type Disks = { partitions: Map<string, number>; disks: Map<number, { bus: string; location: string | null }> };

const systemDeps: SameDiskDeps = {
  platform: process.platform,
  query: async () => (await execFileHost('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DISK_QUERY],
    { timeout: QUERY_TIMEOUT_MS, windowsHide: true })).stdout,
  realpath: (path) => realpathSync.native(path),
  device: (path) => statSync(path).dev,
};

function parseDisks(json: string): Disks {
  const raw = JSON.parse(json) as {
    partitions?: { letter?: unknown; disk?: unknown }[];
    disks?: { number?: unknown; bus?: unknown; location?: unknown }[];
  };
  const out: Disks = { partitions: new Map(), disks: new Map() };
  for (const p of raw.partitions ?? []) {
    if (typeof p.letter === 'string' && typeof p.disk === 'number') out.partitions.set(p.letter.toUpperCase(), p.disk);
  }
  for (const d of raw.disks ?? []) {
    if (typeof d.number !== 'number') continue;
    out.disks.set(d.number, { bus: typeof d.bus === 'string' ? d.bus : '', location: typeof d.location === 'string' ? d.location : null });
  }
  return out;
}

/** The number of the physical disk `path` is stored on; null when that is not certain. */
function physicalDisk(path: string, disks: Disks, deps: SameDiskDeps, depth = 0): number | null {
  const real = deps.realpath(path);
  const root = win32.parse(real).root;
  const letter = /^([a-z]):[\\/]?$/i.exec(root)?.[1]?.toUpperCase();
  // A volume mounted into a folder is not the drive its path names.
  if (!letter || deps.device(real) !== deps.device(root)) return null;
  const number = disks.partitions.get(letter);
  const disk = number === undefined ? undefined : disks.disks.get(number);
  if (number === undefined || !disk) return null;
  if (/^file backed virtual$/i.test(disk.bus)) {
    // The file itself is held open by the system: its folder says where it lies.
    return disk.location && depth < DEPTH_MAX ? physicalDisk(win32.dirname(disk.location), disks, deps, depth + 1) : null;
  }
  return UNKNOWN_BUS.test(disk.bus) ? null : number;
}

/** A probe for one run: the disks are read at its first question and kept for the others. */
export function sameDiskProbe(deps: SameDiskDeps = systemDeps): SameDiskProbe {
  let read: Promise<Disks | null> | null = null;
  return async (a, b) => {
    try {
      if (deps.platform !== 'win32') return deps.device(a) === deps.device(b);
      read ??= deps.query().then(parseDisks).catch((err: unknown) => {
        console.warn(`[same-disk] the disks could not be read (${(err as Error).message.split('\n')[0]})`);
        return null;
      });
      const disks = await read;
      if (!disks) return true;
      const first = physicalDisk(a, disks, deps);
      const second = physicalDisk(b, disks, deps);
      return first === null || second === null || first === second;
    } catch {
      return true;
    }
  };
}
