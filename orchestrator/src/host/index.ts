import type { TimonConfig } from '../config/schema.js';
import { config } from '../config/load.js';
import { createDarwinHost } from './darwin.js';
import { createGenericHost } from './generic.js';
import { createLandlockFence } from './landlock.js';
import { createLinuxHost } from './linux.js';
import { registerAdmissionSource } from '../admission.js';
import { createWindowsAccountFence, type WindowsAccountFence } from './windows-fence.js';
import { createWindowsSlots, windowsSlotsSource } from './windows-slots.js';
import { hasSystemd } from './systemd.js';
import { fenceWritableRoots, setFencedSystemFoldersSource, setMissionWritableRootsSource } from './mission-writable.js';
import { systemWritableFolders } from './isolation.js';
import type { ExecOpts, Host } from './types.js';

export type {
  Capability, ExecOpts, ExecResult, FenceMechanism, Host, HostFence, HostFenceProbe, RevealVia, SpawnOpts,
} from './types.js';
export { chooseRevealLane, type RevealLane } from './reveal.js';
export type { DesktopSession } from './desktop-session.js';
export { isDirectoryLink, linkDirectory, removeDirectoryLink } from './directory-link.js';
export { createDarwinHost } from './darwin.js';
export { createGenericHost } from './generic.js';
export { createLinuxHost } from './linux.js';
export { hasSystemd, systemctlCallCount } from './systemd.js';

let current: Host | undefined;

/**
 * The worker-account fence, with its two slots and their admission source
 * (P16d-3), only when enabled at start. Off (the default), the host is the one
 * before P16d and no source is registered: today's admission is unchanged.
 */
export function attachWindowsFence(cfg: TimonConfig, host: Host): Host {
  if (cfg.host.isolation.windows.enabled !== true) return host;
  const settings = () => config().host.isolation.windows;
  let fence: WindowsAccountFence | null = null;
  const slots = createWindowsSlots({
    settings,
    jobState: (slot, id) => fence?.jobState(slot, id) ?? 'unreachable',
    // A slot its broker locked is no free place to the admission either (C5).
    locked: (slot) => fence?.lockedReason(slot) ?? null,
  });
  fence = createWindowsAccountFence({ settings, slots });
  registerAdmissionSource('windows-slots', windowsSlotsSource(slots, { active: () => settings().enabled === true }));
  return { ...host, fence };
}

export function createHost(cfg: TimonConfig): Host {
  // Pins are read from the live config, not from `cfg`: the adapter lives as
  // long as the daemon, and `host.binaries` can change under it (TODO #413).
  const pins = () => config().host.binaries;
  // A folder the fence lets missions write never yields a binary the daemon runs.
  setMissionWritableRootsSource(() => fenceWritableRoots(config()));
  // Nor a local git remote the daemon pushes to: its hooks would run unfenced.
  setFencedSystemFoldersSource(() => (config().host.isolation.filesystem === 'off' ? [] : systemWritableFolders(process.platform)));
  const host = process.platform === 'linux' && hasSystemd()
    ? createLinuxHost(cfg, pins)
    : process.platform === 'darwin'
      ? createDarwinHost(cfg, pins)
      // Linux without systemd (a container, WSL without it, a minimal server)
      // has no resource scope, and the fence does not need one.
      : process.platform === 'linux'
        ? { ...createGenericHost(cfg, {}, pins), fence: createLandlockFence() }
        // Windows: `host.isolation.windows` read live, so `job: false` reaches the next launch. The
        // worker-account fence only when enabled at start: off, the host is exactly the one before P16d.
        : attachWindowsFence(cfg, createGenericHost(cfg, {}, pins, { settings: () => config().host.isolation.windows }));
  current = host;
  // On stderr, not stdout: `getHost()` is lazy, so this line also comes out
  // from the CLI (`timon doctor --json`, `timon module list --json`) where it would
  // mix into the JSON and make it unparsable. The systemd journal
  // captures both streams, the daemon loses nothing.
  console.error(`[host] profile=${cfg.profile} capabilities=[${host.capabilities().join(', ')}]`);
  return host;
}

/** The platform of the host adapter, without creating one (`process.platform` until one exists). */
export function hostPlatform(): Host['platform'] {
  return current?.platform ?? (process.platform as Host['platform']);
}

/** The host adapter if one was created; never creates one. */
export function currentHost(): Host | undefined {
  return current;
}

/** Puts a made-up host in place of the singleton; null forgets it (the next `getHost()` creates the real one). */
export function setHostForTest(host: Host | null): void {
  current = host ?? undefined;
}

/** Singleton set by `createHost`. Lazy-init via `config()` so that the
 *  original wrappers (`wrapMissionLaunch`, etc.) work before 2.3
 *  (`boot.ts` provide). */
export function getHost(): Host {
  if (!current) createHost(config());
  return current!;
}

/**
 * Contract of `promisify(execFile)` carried by the adapter: resolves
 * `{ stdout, stderr }`, rejects if the exit code is not 0.
 *
 * Exists to switch the ~20 `git` callers (git.ts, worktree*.ts,
 * verification-loop.ts, merge-integrity.ts) without rewriting their error
 * handling: they read `err.stderr` or `err.message`, both provided here.
 */
export async function execFileHost(
  name: string,
  args: string[],
  opts: ExecOpts = {},
): Promise<{ stdout: string; stderr: string }> {
  const r = await getHost().execAsync(name, args, opts);
  if (r.code !== 0) {
    const err = new Error(
      `${name} failed (code ${r.code})${r.stderr.trim() ? ` : ${r.stderr.trim()}` : ''}`,
    ) as Error & { code: number; stdout: string; stderr: string; timedOut?: boolean };
    err.code = r.code;
    err.stdout = r.stdout;
    err.stderr = r.stderr;
    if (r.timedOut) err.timedOut = true;
    throw err;
  }
  return { stdout: r.stdout, stderr: r.stderr };
}
