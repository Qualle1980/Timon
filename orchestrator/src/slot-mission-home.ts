/**
 * The daemon's side of a mission's own folder inside its Windows worker slot
 * (P16d-10; the slot's side: `host/windows-slot-home.ts`).
 *
 * A backend whose CLI keeps its sessions in a folder per mission (its
 * `sessionStore` is `per-mission`: the folder it hands the CLI as its home)
 * cannot have that folder under the Timon home when the mission runs as a
 * worker account. This module is the one place that says so, for every such
 * backend: it places the folder in the slot (`setMissionScratchPlacement`,
 * `backends/provider-scratch.ts`), so that
 *
 *  - the provider's plugin writes its configuration straight into the slot,
 *    and reads the rollout and the pictures of a turn where the CLI wrote
 *    them (`missionScratchPath` answers the same folder to every reader);
 *  - the MCP servers the daemon composes for the launch name what the slot
 *    can start (`slotMcpPlan`, asked by `ctx.provider.mcp`);
 *  - the sign-in the plugin asks to link is the slot account's own, settled
 *    when the launch takes its slot (`slotLaunchHome` → `HostFence.bind`).
 *
 * A backend that keeps no session there (claude: its sessions are in the slot
 * account's own profile) is untouched: the few files it names are copied into
 * `in\` at each launch (P16d-9). With `host.isolation.windows.claudeHome: 'mission'` a claude
 * mission gets a folder too, which becomes its account folder (`CLAUDE_CONFIG_DIR`).
 *
 * Decided before the provider builds its command, so before the launch has
 * its slot: the folder is made in the slot the launch is about to take, and
 * the mission runs there from then on. A launch that ends up outside that
 * slot is refused (`agent.ts`), never run on a folder it cannot use.
 */
import { lstatSync } from 'node:fs';
import { win32 } from 'node:path';
import { backendMetadata } from './backends/index.js';
import { baseBackendId, isAccountInstanceId } from './backends/instance-id.js';
import {
  setMissionScratchPlacement, type MissionScratchPlacement, type MissionScratchSite,
} from './backends/provider-scratch.js';
import { BUILTIN_DECLARATIONS } from './backends/builtin-declarations.js';
import { activeProfiles, backendRunsOnlyMissionMcp, installedProfiles } from './backends/registry.js';
import { config } from './config/load.js';
import { getHost } from './host/index.js';
import type { FenceLaunchHome } from './host/types.js';
import { normalizeWinPath } from './host/windows-fence-contract.js';
import { windowsClaudeHome, type WindowsAccountFence, type WinfenceMissionHome } from './host/windows-fence.js';
import { SlotLaunchRefusal } from './host/windows-slot-files.js';
import { slotMcpServers, slotProfileText } from './host/windows-slot-home.js';
import { hostFenceStatus } from './resources.js';

type SignIn = FenceLaunchHome['signIns'][number];

/**
 * Claude with `host.isolation.windows.claudeHome: 'mission'`. Its sessions are global to the
 * account folder (`sessionStore: 'global'`), so in a slot every claude mission shared the slot
 * profile's `projects\` and could read the others' transcripts. The mission's own folder becomes
 * that account folder instead (`CLAUDE_CONFIG_DIR`), with the slot's sign-in linked into it like
 * codex's `auth.json`, and a `settings.json` that keeps Claude from deleting the transcripts of a
 * mission Timon still keeps (its own cleanup defaults to 30 days; 0 is refused).
 */
const CLAUDE_BACKEND = 'claude';
const CLAUDE_CONFIG_ENV = 'CLAUDE_CONFIG_DIR';
const CLAUDE_SIGN_IN = { name: '.credentials.json', profilePath: win32.join('.claude', '.credentials.json') };
const CLAUDE_SEED = Object.freeze([{ name: 'settings.json', text: `${JSON.stringify({ cleanupPeriodDays: 3650 }, null, 2)}\n` }]);


export type SlotHomeDeps = {
  /** The worker fence of this host, or null when missions run as the operator. */
  fence(): Pick<WindowsAccountFence, 'missionHome' | 'missionHomes' | 'tidyMissionHomes'> | null;
  /** Whether the next launch will run as a worker account: the fence is on and ready. */
  fenced(): boolean;
  /** Whether the CLI of `backend` keeps its sessions in the mission's folder. */
  perMission(backend: string): boolean;
  /** The operator's profile, as the fence reads it. */
  operatorProfile(): string | undefined;
  /** The provider as a person knows it, and how its CLI is signed in. */
  describe(backend: string): { provider: string; signInCommand?: string };
  /**
   * Whether the CLI of `backend` fetches the MCP connectors of the account it is signed in to by itself
   * (claude: the claude.ai connectors), and can be launched with Timon's servers only.
   */
  fetchesAccountConnectors(backend: string): boolean;
  /** `host.isolation.windows.claudeHome`: whether a fenced claude mission gets an account folder of its own. */
  claudeHome(): 'profile' | 'mission';
  /** Whether `path` is a folder, as the daemon sees it. */
  isDir(path: string): boolean;
  warn(line: string): void;
};

function workerFence(): WindowsAccountFence | null {
  const fence = getHost().fence as Partial<WindowsAccountFence> | undefined;
  return fence?.mechanism === 'windows-account' && typeof fence.missionHome === 'function' ? fence as WindowsAccountFence : null;
}

const daemonDeps: SlotHomeDeps = {
  fence: workerFence,
  fenced: () => config().host.isolation.filesystem !== 'off' && workerFence() !== null && hostFenceStatus(workerFence()!).state === 'ready',
  perMission: (backend) => backendMetadata(backend).sessionStore === 'per-mission',
  operatorProfile: () => process.env['USERPROFILE'],
  describe(backend) {
    const id = baseBackendId(backend);
    const command = Object.hasOwn(BUILTIN_DECLARATIONS, id) ? BUILTIN_DECLARATIONS[id]?.signInCommand : undefined;
    return { provider: installedProfiles().find((profile) => profile.id === id)?.label ?? id, ...(command ? { signInCommand: command } : {}) };
  },
  fetchesAccountConnectors(backend) {
    // An account of the backend (`claude` signed in a second time) runs the same CLI.
    const ids = [backend, baseBackendId(backend)];
    const profile = activeProfiles().find((entry) => ids.includes(entry.profile.id))?.profile;
    // A worker slot is signed in to the operator's account: its CLI showed a remote desktop connector as connected,
    // a tool that drives the PC as the operator, past every ACL of the fence (a confused deputy).
    return profile !== undefined && Object.hasOwn(BUILTIN_DECLARATIONS, profile.dialect)
      && BUILTIN_DECLARATIONS[profile.dialect]?.accountConnectors === true && backendRunsOnlyMissionMcp(profile.id);
  },
  claudeHome: () => windowsClaudeHome(config().host.isolation.windows),
  isDir(path) {
    try { return lstatSync(path).isDirectory(); } catch { return false; }
  },
  warn: (line) => console.warn(line),
};

export type SlotHomes = {
  readonly placement: MissionScratchPlacement;
  /**
   * A launch of the mission begins: what an earlier launch opened no longer counts for this one.
   * `resumeSession`: the CLI session the launch resumes, if any.
   */
  begin(missionId: string, resumeSession?: string | null): void;
  /** The folder this launch opened in a slot and the sign-ins to settle there, for `HostFence.bind`; undefined: none. */
  launchHome(missionId: string): FenceLaunchHome | undefined;
  /** The MCP servers of the launch as its slot can start them; as they are when the mission keeps no folder in a slot. */
  mcpServers<T extends { readonly type: string; readonly name: string }>(
    launch: { pluginId: string; missionId: string; backend: string; credentialDirs: readonly string[] },
    servers: readonly T[],
  ): readonly T[];
  /** Timon's own script as the launch's slot names it; as it is when the mission keeps no folder in a slot. */
  script(missionId: string, path: string): string;
  /**
   * Whether a launch on `backend` must reach no MCP server but the ones Timon hands it (`BuildSpawnOpts.onlyMissionMcp`)
   * because it is about to run as a worker account. False outside the worker fence: the operator's own use is unchanged.
   */
  cutsAccountConnectors(backend: string): boolean;
};

export function createSlotHomes(deps: SlotHomeDeps): SlotHomes {
  /**
   * The missions whose launch goes through the mission launch path (`agent.ts`), which hands the
   * fence what the launch opened. Any other launch that builds a provider's command (a one-shot
   * summary, doctor's coverage check) keeps its folder under the Timon home: nothing would settle
   * a folder in a slot for it.
   */
  const armed = new Set<string>();
  /** What each mission's launch in progress opened: at most one folder, its plugin's. */
  const launches = new Map<string, WinfenceMissionHome & { pluginId: string; configDir: boolean }>();
  /** The sign-ins asked for in a folder, by folder: kept across launches, a provider asks once per folder. */
  const signIns = new Map<string, SignIn[]>();
  /** Whether each armed launch resumes a CLI session. */
  const resuming = new Map<string, boolean>();
  /** The claude missions already said to keep the slot profile: said once each. */
  const keptProfile = new Set<string>();

  /** A claude launch that gets an account folder of its own; never an account instance, whose sign-in is in the Timon home. */
  const ownsConfigDir = (backend: string): boolean =>
    deps.claudeHome() === 'mission' && !isAccountInstanceId(backend) && baseBackendId(backend) === CLAUDE_BACKEND;

  /**
   * A claude mission that resumes a session but has no `projects\` in its own folder began on the
   * slot profile (before the switch): its transcript is there, so it stays there. Not migrated.
   */
  const keepsSlotProfile = (fence: NonNullable<ReturnType<SlotHomeDeps['fence']>>, pluginId: string, missionId: string): boolean => {
    if (!resuming.get(missionId)) return false;
    const found = fence.missionHome(missionId, pluginId, 'find');
    if (found && deps.isDir(win32.join(found.dir, 'projects'))) return false;
    if (!keptProfile.has(missionId)) {
      keptProfile.add(missionId);
      deps.warn(`[fence] claude mission ${missionId.slice(0, 8)} keeps the slot profile (started before claudeHome=mission)`);
    }
    return true;
  };

  /** Where a sign-in file the provider named lies in a profile: as in the operator's, else in the provider's declared folder. */
  const profilePathOf = (source: string, credentialDirs: readonly string[]): string | null => {
    const own = deps.operatorProfile();
    const path = normalizeWinPath(source);
    if (own) {
      const profile = normalizeWinPath(own);
      if (path.toLowerCase().startsWith(`${profile.toLowerCase()}${win32.sep}`)) return path.slice(profile.length + 1);
    }
    // A sign-in Timon keeps for the host, or one an operator variable moved: the slot's own is in the provider's folder.
    const dir = credentialDirs[0];
    return dir ? win32.join(...dir.split('/'), win32.basename(path)) : null;
  };

  const open = (input: { pluginId: string; missionId: string; backend: string; credentialDirs: readonly string[] }): (WinfenceMissionHome & { pluginId: string }) | null => {
    const known = launches.get(input.missionId);
    if (known && known.pluginId === input.pluginId) return known;
    const fence = deps.fence();
    if (!armed.has(input.missionId) || !fence || !deps.fenced()) return null;
    const configDir = !deps.perMission(input.backend) && ownsConfigDir(input.backend);
    if (!deps.perMission(input.backend) && !configDir) return null;
    if (configDir && keepsSlotProfile(fence, input.pluginId, input.missionId)) return null;
    if (isAccountInstanceId(input.backend)) {
      throw new SlotLaunchRefusal(
        `the subscription account of ${input.backend} keeps its sign-in in the Timon home, which a worker slot cannot read`,
        'run this agent on the provider\'s own sign-in (the backend without an account); each worker slot is signed in to that one',
      );
    }
    const home = fence.missionHome(input.missionId, input.pluginId, 'open');
    if (!home) return null;
    const launch = { ...home, pluginId: input.pluginId, configDir };
    launches.set(input.missionId, launch);
    if (configDir) {
      // The daemon asks for the slot's own sign-in itself: the provider writes no account folder of its own here.
      const { provider, signInCommand } = deps.describe(input.backend);
      const wanted = (signIns.get(home.dir) ?? []).filter((entry) => entry.name !== CLAUDE_SIGN_IN.name);
      signIns.set(home.dir, [...wanted, { ...CLAUDE_SIGN_IN, provider, ...(signInCommand ? { signInCommand } : {}) }]);
    }
    return launch;
  };

  const placement: MissionScratchPlacement = {
    existing(pluginId, missionId) {
      return deps.fence()?.missionHome(missionId, pluginId, 'find')?.dir ?? null;
    },
    open(input): MissionScratchSite | null {
      const home = open(input);
      if (!home) return null;
      const { provider, signInCommand } = deps.describe(input.backend);
      return {
        path: home.dir,
        cacheDir: home.cacheDir,
        rewrite: (text) => slotProfileText(text, deps.operatorProfile(), home.slot),
        // Recorded, not done: the slot account's own file is put there when the launch takes its slot.
        link(source, name) {
          const profilePath = profilePathOf(source, input.credentialDirs);
          if (!profilePath) {
            throw new SlotLaunchRefusal(
              `${provider} declares no sign-in folder, so its sign-in cannot follow the mission into the worker slot ${home.slot.id}`,
              'run this agent on a backend that works in a worker slot, or outside the worker fence',
            );
          }
          const wanted = signIns.get(home.dir) ?? [];
          signIns.set(home.dir, [...wanted.filter((entry) => entry.name !== name), { name, profilePath, provider, ...(signInCommand ? { signInCommand } : {}) }]);
          return 'symlink';
        },
      };
    },
    foldersOf(missionId) {
      return (deps.fence()?.missionHomes(missionId) ?? []).map(({ dir, pluginId }) => ({ dir, pluginId }));
    },
    all() {
      return (deps.fence()?.missionHomes() ?? []).map(({ dir, pluginId, missionId }) => ({ dir, pluginId, missionId }));
    },
    tidy(missionId) {
      const gone = launches.get(missionId);
      if (gone) signIns.delete(gone.dir);
      launches.delete(missionId);
      armed.delete(missionId);
      resuming.delete(missionId);
      keptProfile.delete(missionId);
      deps.fence()?.tidyMissionHomes(missionId);
    },
  };

  return {
    placement,
    begin(missionId, resumeSession) {
      launches.delete(missionId);
      armed.add(missionId);
      resuming.set(missionId, typeof resumeSession === 'string' && resumeSession !== '');
    },
    launchHome(missionId) {
      const home = launches.get(missionId);
      if (!home) return undefined;
      const out = { dir: home.dir, signIns: signIns.get(home.dir) ?? [] };
      return home.configDir ? { ...out, configDir: { env: CLAUDE_CONFIG_ENV, seed: CLAUDE_SEED } } : out;
    },
    mcpServers(launch, servers) {
      const home = open(launch);
      if (!home) return servers;
      return slotMcpServers(servers, { missionId: launch.missionId, reach: home.reach, operatorProfile: deps.operatorProfile() }, deps.warn);
    },
    script(missionId, path) {
      const home = launches.get(missionId);
      return home ? win32.join(home.reach.runtime(), win32.basename(normalizeWinPath(path))) : path;
    },
    cutsAccountConnectors(backend) {
      return deps.fence() !== null && deps.fenced() && deps.fetchesAccountConnectors(backend);
    },
  };
}

const slotHomes = createSlotHomes(daemonDeps);
// Set once, at import: `agent.ts` imports this module, so every daemon that launches a mission has it.
setMissionScratchPlacement(slotHomes.placement);

/**
 * Whether the next mission launch is about to run as a Windows worker account: the worker
 * fence is on and ready. Asked before the provider builds its command; a launch that then
 * ends up outside a slot is refused by the caller, never run on what this answer allowed.
 */
export function slotLaunchRunsAsWorker(): boolean {
  return daemonDeps.fence() !== null && daemonDeps.fenced();
}

/** A launch of the mission begins (`agent.ts`, before the provider builds its command). */
export function beginSlotLaunch(missionId: string, resumeSession?: string | null): void {
  slotHomes.begin(missionId, resumeSession);
}

/** What the mission's launch in progress opened inside its worker slot, for the fence's `bind`. */
export function slotLaunchHome(missionId: string): FenceLaunchHome | undefined {
  return slotHomes.launchHome(missionId);
}

/** `ctx.provider.mcp`: the servers of the launch as its worker slot can start them. */
export function slotMcpPlanServers<T extends { readonly type: string; readonly name: string }>(
  launch: { pluginId: string; missionId: string; backend: string; credentialDirs: readonly string[] },
  servers: readonly T[],
): readonly T[] {
  return slotHomes.mcpServers(launch, servers);
}

/** `ctx.provider.mcp`: one of Timon's own scripts as the launch's worker slot names it. */
export function slotMcpScript(missionId: string, path: string): string {
  return slotHomes.script(missionId, path);
}

/**
 * P16d-11: a launch that is about to run as a worker account on a CLI that fetches its account's connectors itself
 * gets Timon's servers only (claude: `--strict-mcp-config`; the fence adds `ENABLE_CLAUDEAI_MCP_SERVERS=false`).
 */
export function slotLaunchCutsAccountConnectors(backend: string): boolean {
  return slotHomes.cutsAccountConnectors(backend);
}
