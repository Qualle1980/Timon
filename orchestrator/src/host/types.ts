import type {
  ChildProcess,
  SpawnOptions,
  SpawnSyncOptionsWithStringEncoding,
} from 'node:child_process';
import type { DetachedResult, DetachedSpec } from './detached.js';
import type { FencePolicy, IsolationTarget, LauncherKind } from './isolation.js';
import type { ListenPortState } from './listen-port.js';
import type { DesktopSession } from './desktop-session.js';

/** `job-object`: mission CLIs run in a Windows job (`host/windows-job.ts`); a resource guard, not a fence. */
export type Capability = 'systemd' | 'containers' | 'traefik' | 'gui' | 'git' | 'grepai' | 'uvx' | 'keyring' | 'job-object';

/** The lane a reveal actually took — what the UI can tell a user when nothing opened. */
export type RevealVia = 'filemanager1' | 'xdg-open' | 'explorer' | 'finder';

export type ExecOpts = Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'>;
export type ExecResult = {
  code: number;
  stdout: string;
  stderr: string;
  /** `execAsync` only: the `timeout` stopped the command, so `code` is not its
   *  answer. A caller that reads a failure as a fact needs the difference. */
  timedOut?: boolean;
  /** `execAsync` only: the output overran `maxBuffer` and the command was stopped, so `code`
   *  is not its answer and `stdout` is cut. */
  outputCapped?: boolean;
  /** git only: the host's configuration guard refused the call (or its scan failed), so the
   *  command did not run and `code` is no answer of git's. */
  refused?: boolean;
  /** The command was stopped by a signal (`execAsync`: whoever sent it, Node's timeout or the OS),
   *  so `code` is not its answer: a signalled `git grep` with no output is no "no match". */
  signalled?: boolean;
};
export type SpawnOpts = SpawnOptions & {
  /**
   * Linux with a user systemd manager: the name of a transient scope
   * (`systemd-run --user --scope`) to start the command in. Everything it
   * starts stays in that cgroup, `setsid` included, so the caller can end it
   * all at once (`kill-tree.ts`). Only for a caller that checked the manager
   * accepts scopes: elsewhere it is ignored.
   */
  scope?: string;
};

/**
 * OS keyring, under a single service name (`timon`). Optional on purpose: the
 * Secret Service is locked as long as no graphical session is unlocked and does
 * not exist at all on a VPS, so a headless daemon must work without it
 * (`docs/SECRETS-VAULT.md` §4.3). It shelters the master key, never the secrets.
 */
export interface Keyring {
  /** The stored value, or `undefined` when the account holds nothing. Throws
   *  when the keyring answers an actual error — an unreadable keyring must not
   *  look like an empty one. */
  get(account: string): string | undefined;
  set(account: string, value: string): void;
  del(account: string): void;
}

/** `windows-account`: the mission runs as a worker account through its broker (`host/windows-fence.ts`). */
export type FenceMechanism = 'seatbelt' | 'landlock' | 'windows-account';

export type HostFenceProbe = {
  available: boolean;
  /** Why missions cannot be fenced here, in English, for doctor and the logs. */
  reason?: string;
  /** The kernel interface version, where the mechanism has one (Landlock ABI). */
  abi?: number;
  /**
   * The release ships a fence that is no longer usable (launcher missing,
   * replaced, not executable): a sign the package was altered, worded apart
   * from a machine that lacks the mechanism (`host/fence.ts`).
   */
  tampered?: boolean;
};

/**
 * Applies a fence policy to one mission launch. The wrapper it returns is the
 * INNERMOST layer of the launch chain and exec()s the command, so the pid the
 * daemon spawns stays the backend CLI's; resource wrappers go around it.
 */
export interface HostFence {
  readonly mechanism: FenceMechanism;
  /**
   * Asked before every fenced launch. An adapter whose answer cannot change
   * while the daemon runs caches it (Seatbelt); one whose launcher ships with
   * the package asks again, so an alteration shows at the next launch (Landlock).
   */
  probe(): HostFenceProbe;
  /**
   * Writes what the launcher reads to `policyFile` — a path no mission can
   * write — and returns the wrapped command. Throws when the policy cannot be
   * rendered faithfully; the caller then decides between `auto` and `enforce`.
   */
  wrap(policy: FencePolicy, cmd: string, args: readonly string[], policyFile: string): {
    cmd: string;
    args: string[];
    /** The Windows slot this launch bound (`w1`..`w3`, or the General's `wg`); only the windows-account fence sets it. */
    slot?: string;
  };
  /**
   * Runs the launcher once more on `policyFile`, with a system command that
   * prints nothing and exits 0 in place of the CLI. What it reports is the
   * launcher's own doing: a mission's CLI can print the launcher's words and
   * exit with its codes, so a launch that looks like a launcher failure is
   * only believed once this witness fails the same way.
   */
  witness(policyFile: string): Promise<HostFenceWitness>;
  /**
   * The launch of `policyFile` is over (its process closed, or it was refused
   * before it started). Only a fence that holds something per launch has it:
   * the Windows worker fence gives the launch's slot back (`host/windows-slots.ts`).
   */
  release?(policyFile: string): void;
  /**
   * The launch `wrap()` prepared now has its environment (built after the
   * wrap, from what the fence decided). Only a fence that builds the child's
   * environment itself has it: the Windows worker fence hands the mission its
   * identity and token and copies the files it names into its slot
   * (`host/windows-slot-files.ts`). Throws when the launch cannot run there;
   * the launch is then over and nothing was started.
   */
  bind?(policyFile: string, launch: FenceLaunchBinding): void;
}

export type FenceLaunchBinding = {
  readonly missionId: string;
  /** The environment the daemon spawns the launch with. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** What the backend itself set for its CLI (`SpawnResult.env`). */
  readonly providerEnv: Readonly<Record<string, string | undefined>>;
  /**
   * The folder the mission's provider keeps for it inside its worker slot
   * (P16d-10, `host/windows-slot-home.ts`), as its plugin was handed it at this
   * launch. Absent: the launch opened no such folder.
   */
  readonly home?: FenceLaunchHome;
};

export type FenceLaunchHome = {
  /** `<slot>\missions\<mission>\home\<plugin>`. */
  readonly dir: string;
  /**
   * The sign-in files the provider asked to expose in the folder at this
   * launch. Each is the slot account's own file, never the operator's.
   */
  readonly signIns: ReadonlyArray<{
    /** Where the CLI looks for the file, relative to `dir` (`auth.json`). */
    readonly name: string;
    /** The file relative to a profile (`.codex\auth.json`). */
    readonly profilePath: string;
    /** The provider as a person knows it. */
    readonly provider: string;
    /** How a person signs its CLI in, when the provider declared it. */
    readonly signInCommand?: string;
  }>;
  /**
   * The CLI keeps its whole configuration in the folder (claude with
   * `host.isolation.windows.claudeHome: 'mission'`): `env` is the variable the
   * fence sets to `dir`, `seed` the files written there when the folder has none.
   */
  readonly configDir?: {
    readonly env: string;
    readonly seed: ReadonlyArray<{ readonly name: string; readonly text: string }>;
  };
};

/** One witness run of the fence launcher (`HostFence.witness`). */
export type HostFenceWitness =
  /** `signal` names the signal that ended the launcher when `status` is null. */
  | { readonly ran: true; readonly status: number | null; readonly stderr: string; readonly signal?: string }
  /**
   * The launcher could not be started, or gave no answer in time. `code` is
   * the spawn error's errno code (`ENOENT`, `EAGAIN`…) when there was one: it
   * tells a launcher that is not there from a machine short of resources.
   */
  | { readonly ran: false; readonly reason: string; readonly timedOut: boolean; readonly code?: string };

export interface Host {
  inspectPort?: (address: string, port: number) => ListenPortState | Promise<ListenPortState>;
  platform: 'linux' | 'darwin' | 'win32';
  capabilities(): Capability[];
  bin(name: string): string;
  exec(name: string, args: string[], opts?: ExecOpts): ExecResult;
  execAsync(name: string, args: string[], opts?: ExecOpts): Promise<ExecResult>;
  spawn(name: string, args: string[], opts?: SpawnOpts): ChildProcess;
  /** Wraps a mission command in a resource-capped, optionally filesystem-masked
   *  launcher: a systemd scope on Linux, a job object on Windows. `target` says
   *  which paths must stay reachable (mission `cwd`, backend credentials);
   *  omitting it only costs masking, never correctness. `release`, when
   *  present, is called once the launched process is over. */
  confine(
    cmd: string,
    args: string[],
    unit: string,
    target?: IsolationTarget,
  ): { cmd: string; args: string[]; release?: () => void };
  services: {
    start(unit: string, cmd: string, args: string[], cwd: string): void;
    stop(unit: string): void;
    status(unit: string): 'running' | 'stopped';
    /** The live pid of a unit this host started, null when none. Only the
     *  hosts that track their units through a pid file have it: on the
     *  others the OS answers for its own units. */
    pid?(unit: string): number | null;
    self(): { status: string; since?: number };
    selfRestart(): void;
  };
  containers?: { cli(args: string[], timeoutMs?: number): ExecResult };
  /**
   * How far this host can confine a mission's filesystem, and the hook for the
   * boundary that would actually hold (audit finding #4, `docs/SECURITY.md`
   * §9.1).
   *
   * `launcher` is the unit kind missions are wrapped in: only a kind systemd
   * itself executes carries the `Exec*` masking directives, and a `scope` does
   * not. `runAs` is declared and NOT implemented — running a mission under a
   * dedicated OS account or in a namespace needs a privileged helper Timon does
   * not ship; the field exists so the extension point has one name across
   * platforms rather than being invented three times.
   */
  isolation?: {
    launcher: LauncherKind;
    /** Paths this host will mask for such a launch; empty when it masks none. */
    masked(target?: IsolationTarget): readonly string[];
    runAs?: (user: string) => never;
  };
  /** `openTerminal` is absent where the OS can show a file manager but this
   *  adapter cannot open a terminal (Windows, macOS): `terminalStatus()` then
   *  answers `no_gui` instead of offering an action that can only fail. */
  gui?: {
    openTerminal?(cwd: string): void;
    reveal(path: string): Promise<RevealVia>;
    /** Absent where `gui` exists only because a display was probed (Linux): the
     *  session is then known to be graphical. Windows and macOS always carry
     *  `gui` — the daemon may run in a service session with no desktop — and
     *  answer here. */
    desktopSession?(): Promise<DesktopSession>;
  };
  keyring?: Keyring;
  /**
   * The mission fence this OS can apply (`host/isolation.ts`, `resolveFence`):
   * Seatbelt on macOS (`host/darwin.ts`), Landlock on Linux, the worker
   * account on Windows (`host/windows-fence.ts`, only when
   * `host.isolation.windows.enabled` was on at start). Absent where the adapter
   * has no mechanism; present but not `available` when it cannot fence now.
   */
  fence?: HostFence;
  /**
   * Starts a process that outlives the daemon AND the service manager
   * stopping it — the terminal host keeps the web shells across a restart.
   * How each OS escapes its supervisor: `host/detached.ts`.
   */
  spawnDetached?(spec: DetachedSpec): Promise<DetachedResult>;
}
