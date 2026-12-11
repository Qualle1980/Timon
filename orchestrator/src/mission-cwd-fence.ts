/**
 * Refuses, at spawn, a mission whose agent works in a folder the Windows
 * worker fence closes.
 *
 * WHY. A worker account cannot open the operator's data drives, so a plain
 * mission whose agent has its working directory there fails only when it first
 * touches a file (ticket 65: the General started a mission on an agent with a
 * `D:\wt\…` cwd). Only `code` and `merge` tasks are given a clone inside the
 * slot (`requiresClone`); a spawned mission is not moved, its cwd stays as the
 * agent has it.
 *
 * THE RULE is the one provisioning applies, not a guess:
 * `scripts/winfence/winfence-rights.ps1` `Get-FenceDenyDrives` denies the group
 * `timon-fence-deny` (every worker account) on the root of every fixed drive
 * except the system drive (`$env:SystemDrive`) and a worker drive (a slot root
 * that is a whole drive, such as `W:\`). A folder under a slot root keeps its
 * own protected DACL, so it stays reachable (`windows-slot-files.ts`
 * `slotCanRead`: "every other drive is closed to the slot"). The slot roots come
 * from `TIMON_HOME\winfence\manifest.json`; when it cannot be read the worker
 * drive is unknown and nothing is refused.
 *
 * The fence counts as active as `fencedStartApplies` counts it:
 * `host.isolation.windows.enabled`, filesystem isolation not `off`, and the
 * host's fence is the `windows-account` one.
 */
import { readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { apiError, type ApiErrorBody } from './api-error.js';
import { config } from './config/load.js';
import { winfenceGitDir, windowsFenceOn } from './fenced-landing.js';
import { getHost } from './host/index.js';
import { WindowsFenceManifestSchema } from './host/windows-fence-manifest.js';

export type CwdFenceDeps = {
  platform?: NodeJS.Platform;
  /** Whether missions run as worker accounts right now. */
  fenceActive?: () => boolean;
  /** `C:`: the drive the fence leaves open. */
  systemDrive?: string;
  /** Slot roots and the runtime folder of the manifest; null when it cannot be read. */
  workerRoots?: () => string[] | null;
};

export type CwdFenceRefusal = { path: string; drive: string };

function defaultFenceActive(): boolean {
  if (!windowsFenceOn()) return false;
  if (config().host.isolation.filesystem === 'off') return false;
  return getHost().fence?.mechanism === 'windows-account';
}

function manifestRoots(): string[] | null {
  try {
    const manifest = WindowsFenceManifestSchema.parse(JSON.parse(readFileSync(join(winfenceGitDir(), 'manifest.json'), 'utf8')));
    return [...manifest.slots.map((slot) => slot.root), ...(manifest.runtime ? [manifest.runtime] : [])];
  } catch {
    return null;
  }
}

const fold = (path: string): string => win32.normalize(path).replace(/[\\/]+$/, '').toLowerCase();
const DRIVE = /^([A-Za-z]):[\\/]/;
const WHOLE_DRIVE = /^[A-Za-z]:[\\/]*$/;

let injected: CwdFenceDeps | null = null;
/** Tests only: the routes read the machine, a suite pins what the fence looks like. */
export function setCwdFenceDepsForTest(deps: CwdFenceDeps | null): void {
  injected = deps;
}

/** The refusal when `cwd` lies where the worker fence denies the workers, else null. */
export function fencedCwdRefusal(cwd: string | null | undefined, deps: CwdFenceDeps = injected ?? {}): CwdFenceRefusal | null {
  if ((deps.platform ?? process.platform) !== 'win32' || !cwd) return null;
  const match = DRIVE.exec(cwd);
  if (!match) return null;
  if (!(deps.fenceActive ?? defaultFenceActive)()) return null;
  const roots = (deps.workerRoots ?? manifestRoots)();
  if (roots === null) return null;
  const drive = `${match[1]!.toUpperCase()}:`;
  const system = (deps.systemDrive ?? process.env['SystemDrive'] ?? 'C:').slice(0, 2).toUpperCase();
  if (drive === system) return null;
  if (roots.some((root) => WHOLE_DRIVE.test(root) && root.slice(0, 2).toUpperCase() === drive)) return null;
  const here = fold(cwd);
  if (roots.some((root) => { const r = fold(root); return here === r || here.startsWith(`${r}\\`); })) return null;
  return { path: cwd, drive };
}

/** The 409 body both spawn routes answer (`POST /api/missions`, `/api/missions/delegate`), or null to go on. */
export function cwdFenceBody(cwd: string | null | undefined): ApiErrorBody | null {
  const refusal = fencedCwdRefusal(cwd);
  return refusal ? apiError('mission_cwd_fenced', fencedCwdMessage(refusal), { path: refusal.path, drive: refusal.drive }) : null;
}

/** What a person or an orchestrating agent reads: the path, why, and the way out. */
export function fencedCwdMessage(refusal: CwdFenceRefusal): string {
  return `the working directory ${refusal.path} lies on drive ${refusal.drive}, which the Windows worker fence denies to missions: `
    + 'the worker would only fail at its first file access. Building goes through plan packages in the project itself '
    + '(code tasks get a clone in their worker slot); spawn this agent only if its working directory is on the system or the worker drive.';
}
