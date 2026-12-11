/**
 * The logical disks of a Windows machine (drive letter, type, label, file
 * system), the facts `scripts/winfence/winfence-rights.ps1` `Get-FenceDenyDrives`
 * decides the worker deny on: only fixed disks (`DriveType` 3) are denied, and
 * an NTFS volume labelled `TimonWorkers` is spared.
 */
import { execFileSync } from 'node:child_process';

export type WindowsDrive = {
  /** `D:` */
  readonly id: string;
  /** Win32_LogicalDisk DriveType: 3 is a fixed disk. */
  readonly type: number;
  /** The volume label; '' for a ready volume that has none, undefined when the query did not tell. */
  readonly label: string | undefined;
  readonly fs: string;
};

const TTL_MS = 60_000;
let cached: { at: number; drives: WindowsDrive[] } | null = null;

/** The disks, or null when they cannot be read (not Windows, no PowerShell, a timeout). Cached for a minute. */
export function readWindowsDrives(now: number = Date.now()): WindowsDrive[] | null {
  if (process.platform !== 'win32') return null;
  if (cached && now - cached.at < TTL_MS) return cached.drives;
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,VolumeName,FileSystem | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const raw: unknown = JSON.parse(out);
    const list = Array.isArray(raw) ? raw : [raw];
    const drives = list.flatMap((entry): WindowsDrive[] => {
      const e = entry as Record<string, unknown> | null;
      if (!e || typeof e['DeviceID'] !== 'string' || typeof e['DriveType'] !== 'number') return [];
      return [{
        id: e['DeviceID'].toUpperCase(), type: e['DriveType'],
        // A ready volume without a label reports a null VolumeName but has a FileSystem; neither means the query failed.
        label: typeof e['VolumeName'] === 'string' ? e['VolumeName'] : typeof e['FileSystem'] === 'string' ? '' : undefined,
        fs: typeof e['FileSystem'] === 'string' ? e['FileSystem'] : '',
      }];
    });
    if (drives.length === 0) return null;
    cached = { at: now, drives };
    return drives;
  } catch {
    return null;
  }
}
