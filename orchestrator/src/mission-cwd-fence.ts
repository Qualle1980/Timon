/**
 * Refuses, at spawn, a mission whose agent works in a folder the Windows
 * worker fence surely closes, and warns when it cannot be sure.
 *
 * WHY. A worker account cannot open the operator's data drives, so a plain
 * mission whose agent has its working directory there fails only when it first
 * touches a file (ticket 65: the General started a mission on an agent with a
 * `D:\wt\…` cwd). Only `code` and `merge` tasks are given a clone inside the
 * slot (`requiresClone`); a spawned mission is not moved.
 *
 * THE RULE is the one provisioning applies, through the logic the slot launch
 * already uses (`windows-slot-files.ts` `pathReachable`):
 * - `scripts/winfence/winfence-rights.ps1` `Get-FenceDenyDrives`: the group
 *   `timon-fence-deny` is denied on every FIXED drive except the system drive,
 *   a whole-drive worker root and an NTFS volume labelled `TimonWorkers`
 *   (`Get-FenceWorkerVolumes`). Removable and network drives are not denied.
 * - On the system drive the Timon home, the operator's profile and the
 *   manifest's `protectedPaths` stay closed (`reachOf` in `host/windows-fence.ts`).
 * - Slot folders (`manifest.slots[].root/profile`, `manifest.runtime`) are open.
 *
 * REFUSE ONLY WHEN SURE. Anything uncertain is a warning in the response, never
 * a 409: the manifest cannot be read, the drive's type or label is unknown, the
 * fence state is unclear, the path cannot be judged (a short name), or the cwd
 * lies under a folder an agent or project grant opens (a grant opens the CLI's
 * tools to a folder; whether the account's ACL lets the worker in is not
 * something the daemon knows).
 *
 * The fence counts as active as `fencedStartApplies` counts it:
 * `host.isolation.windows.enabled`, filesystem isolation not `off`, and the
 * host's fence is the `windows-account` one.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';
import { agentExtraDirs } from './agent-extra-dirs.js';
import { apiError, type ApiErrorBody } from './api-error.js';
import { config } from './config/load.js';
import { winfenceGitDir, windowsFenceOn } from './fenced-landing.js';
import { WORK_CHANNELS } from './general-permission-ceiling.js';
import { getHost } from './host/index.js';
import { WindowsFenceManifestSchema } from './host/windows-fence-manifest.js';
import { normalizeWinPath, winfencePathProblem, winFold } from './host/windows-fence-contract.js';
import { pathReachable } from './host/windows-slot-files.js';
import { readWindowsDrives, type WindowsDrive } from './host/windows-drives.js';
import { mainAgentName } from './main-agent.js';
import { TIMON_HOME } from './paths.js';
import { projectExtraDirs } from './project-extra-dirs.js';
import { projectFromCwd } from './task-project.js';

/** The facts of the manifest this rule reads. */
export type FenceFacts = {
  /** Slot roots and profiles, and the runtime folder: open to the workers. */
  readonly slotFolders: readonly string[];
  /** Slot roots that are a whole drive (a worker drive). */
  readonly slotRoots: readonly string[];
  readonly protectedPaths: readonly string[];
};

export type CwdFenceDeps = {
  platform?: NodeJS.Platform;
  /** `off`: no worker fence runs missions; `unclear`: its state cannot be read. */
  fence?: () => 'active' | 'off' | 'unclear';
  systemDrive?: string;
  timonHome?: string;
  userProfile?: string | undefined;
  /** The manifest's facts; null when it cannot be read. */
  manifest?: () => FenceFacts | null;
  /** The machine's logical disks; null when they cannot be read. */
  drives?: () => readonly WindowsDrive[] | null;
  /** Folders the agent (or its project) was granted. */
  grants?: (agent: string, cwd: string) => string[];
};

export type CwdFenceRefusal = { path: string; drive: string };
export type CwdFenceVerdict = { refusal: CwdFenceRefusal | null; warnings: string[] };

const WORKER_VOLUME_LABEL = 'timonworkers';

function defaultFence(): 'active' | 'off' | 'unclear' {
  if (!windowsFenceOn() || config().host.isolation.filesystem === 'off') return 'off';
  try {
    return getHost().fence?.mechanism === 'windows-account' ? 'active' : 'off';
  } catch {
    return 'unclear';
  }
}

function defaultManifest(): FenceFacts | null {
  try {
    const m = WindowsFenceManifestSchema.parse(JSON.parse(readFileSync(join(winfenceGitDir(), 'manifest.json'), 'utf8')));
    return {
      slotFolders: [...m.slots.flatMap((slot) => [slot.root, slot.profile]), ...(m.runtime ? [m.runtime] : [])],
      slotRoots: m.slots.map((slot) => slot.root),
      protectedPaths: m.protectedPaths,
    };
  } catch {
    return null;
  }
}

function defaultGrants(agent: string, cwd: string): string[] {
  const iso = config().host.isolation;
  const slug = projectFromCwd(cwd);
  const configured = [
    ...iso.writable,
    ...(iso.exceptions.agents[agent]?.writable ?? []),
    ...(slug ? iso.exceptions.projects[slug]?.writable ?? [] : []),
  ];
  return [
    ...agentExtraDirs(agent).map((d) => d.path),
    ...projectExtraDirs(slug).map((d) => d.path),
    ...configured.map((p) => (p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)),
  ];
}

const fold = (path: string): string => winFold(normalizeWinPath(path));
const underFolder = (child: string, parent: string): boolean => {
  const c = fold(child);
  const p = fold(parent);
  return c === p || c.startsWith(p.endsWith(win32.sep) ? p : p + win32.sep);
};
const DRIVE = /^[A-Za-z]:[\\/]/;
const WHOLE_DRIVE = /^[A-Za-z]:[\\/]*$/;

let injected: CwdFenceDeps | null = null;
/** Tests only: the routes read the machine, a suite pins what the fence looks like. */
export function setCwdFenceDepsForTest(deps: CwdFenceDeps | null): void {
  injected = deps;
}

/** What the fence does to `cwd` of `agent`: a refusal when it is sure, else warnings for what is not. */
export function judgeAgentCwd(agent: string, cwd: string | null | undefined, deps: CwdFenceDeps = injected ?? {}): CwdFenceVerdict {
  const none: CwdFenceVerdict = { refusal: null, warnings: [] };
  if ((deps.platform ?? process.platform) !== 'win32' || !cwd || !DRIVE.test(cwd)) return none;
  const state = (deps.fence ?? defaultFence)();
  if (state === 'off') return none;
  const doubt = (why: string): CwdFenceVerdict => ({
    refusal: null,
    warnings: [`the working directory ${cwd} may be closed to the Windows worker fence: ${why}; the mission is started anyway`],
  });
  if (state === 'unclear') return doubt('the state of the fence cannot be read');
  const problem = winfencePathProblem(cwd);
  if (problem !== null) return doubt(`the path cannot be judged (${problem})`);

  const system = (deps.systemDrive ?? process.env['SystemDrive'] ?? 'C:').slice(0, 2).toUpperCase();
  const drive = `${cwd[0]!.toUpperCase()}:`;
  const facts = (deps.manifest ?? defaultManifest)();
  // Without the manifest the protected paths and the worker drives are unknown, on every drive: never a verdict.
  if (!facts) return doubt('the fence manifest cannot be read, so the protected paths and the worker drive are not known');
  const closed = [deps.timonHome ?? TIMON_HOME, ...(deps.userProfile !== undefined ? [deps.userProfile] : process.env['USERPROFILE'] ? [process.env['USERPROFILE']] : []), ...(facts?.protectedPaths ?? [])];
  const rule = { open: facts?.slotFolders ?? [], systemDrive: system, closed };

  let openDrives: string[] = [];
  if (drive !== system) {
    const list = (deps.drives ?? readWindowsDrives)();
    if (!list) return doubt('the volumes of this machine cannot be read, so the type and label of the drive are not known');
    const info = list.find((d) => d.id.toUpperCase() === drive);
    if (!info) return doubt(`the drive ${drive} is not among the volumes this machine reports`);
    // Get-FenceDenyDrives: only fixed disks are denied; the worker drive and the TimonWorkers NTFS volume are spared.
    const workerRoot = facts.slotRoots.some((root) => WHOLE_DRIVE.test(root) && root.slice(0, 2).toUpperCase() === drive);
    // An unknown label (the query did not tell) is not an empty one: it could be TimonWorkers.
    if (info.type === 3 && !workerRoot && info.label === undefined) return doubt(`the volume label of drive ${drive} is not known, so it cannot be told whether it is the TimonWorkers volume`);
    const spared = info.type !== 3
      || ((info.label ?? '').toLowerCase() === WORKER_VOLUME_LABEL && info.fs.toUpperCase() === 'NTFS')
      || workerRoot;
    if (spared) openDrives = [drive];
  }
  if (pathReachable(cwd, { ...rule, openDrives })) return none;

  const grant = (deps.grants ?? defaultGrants)(agent, cwd).find((g) => DRIVE.test(g) && underFolder(cwd, g));
  if (grant) return doubt(`it lies under the folder ${grant}, which this agent or its project was granted, and the daemon cannot tell whether the worker account can enter it`);
  return { refusal: { path: cwd, drive }, warnings: [] };
}

/**
 * A spawn that becomes the General's own conversation: with `host.isolation.windows.generalSlot`
 * the main agent's conversation (no parent, task or routine, not a work channel) runs in the
 * General's slot (`mainAgentConversation` in `fenced-landing.ts`), whose folder is open to its
 * account. The agent's configured cwd is not where it works, so it is not judged (live test 12:
 * the General was refused at start because the main agent's cwd lay on D:).
 */
export function spawnsGeneralSlotConversation(
  agent: string,
  input: { sourceChannel?: string | null; carriesLineage: boolean },
  deps: { generalSlot?: string | null; mainAgent?: string | null; fenceOn?: boolean } = {},
): boolean {
  if (input.carriesLineage) return false;
  if (input.sourceChannel && (WORK_CHANNELS as readonly string[]).includes(input.sourceChannel)) return false;
  const fenceOn = deps.fenceOn ?? windowsFenceOn();
  if (!fenceOn) return false;
  const slot = deps.generalSlot !== undefined ? deps.generalSlot : (config().host.isolation.windows.generalSlot ?? null);
  if (!slot) return false;
  const main = deps.mainAgent !== undefined ? deps.mainAgent : mainAgentName();
  return !!main && main.toLowerCase() === agent.toLowerCase();
}

/** The 409 body the spawn routes answer, or null to go on, with the warnings the 201 carries. */
export function cwdFenceCheck(agent: string, cwd: string | null | undefined): { body: ApiErrorBody | null; warnings: string[] } {
  const verdict = judgeAgentCwd(agent, cwd);
  const body = verdict.refusal
    ? apiError('mission_cwd_fenced', fencedCwdMessage(verdict.refusal), { path: verdict.refusal.path, drive: verdict.refusal.drive })
    : null;
  return { body, warnings: verdict.warnings };
}

/** `{ warnings }` for a response body, or nothing. */
export function cwdWarningsField(warnings: readonly string[]): { warnings?: string[] } {
  return warnings.length > 0 ? { warnings: [...warnings] } : {};
}

/** What a person or an orchestrating agent reads: the path, why, and the way out. */
export function fencedCwdMessage(refusal: CwdFenceRefusal): string {
  return `the working directory ${refusal.path} lies where the Windows worker fence closes the folder to missions (drive ${refusal.drive}): `
    + 'the worker would only fail at its first file access. Building goes through plan packages in the project itself '
    + '(code tasks get a clone in their worker slot); spawn this agent only if its working directory is on the system drive, a worker drive or a slot folder.';
}
