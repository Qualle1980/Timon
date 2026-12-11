/**
 * What a mission launch needs inside its worker slot (P16d-9).
 *
 * A slot account reads its own slot folder, its own profile and the system
 * drive's shared places (`C:\Program Files`, `C:\Windows`). It reads neither
 * the Timon home, nor the operator's profile, nor any data drive. The daemon
 * still names such paths in a launch: the system prompt file, the MCP
 * configuration, Timon's own MCP scripts. This module is the one place that
 * settles them, for every backend:
 *
 *  - a file of the Timon home the CLI must read is copied to
 *    `<slot>\missions\<mission>\in\` and the argument is rewritten to the copy;
 *  - Timon's own MCP scripts (`bin\*.mjs`, self-contained: Node built-ins and
 *    each other) are named by their copy in the protected runtime folder of
 *    the worker drive, which the slot accounts read and cannot change
 *    (P16d-11, `windows-slot-runtime.ts`). They used to be copied into
 *    `in\bin\`, where the agent itself could rewrite the permission tool;
 *  - an MCP configuration (an argument or a copied file) loses `TIMON_HOME`
 *    and any token of its servers' variables; the servers get URL, mission and
 *    token from the child's environment;
 *  - the child's environment gets the mission's identity and token and the
 *    provider's own variables, never a path the slot cannot reach;
 *  - what cannot be settled refuses the launch with a sentence and a next
 *    step (`SlotLaunchRefusal`), before anything is started.
 *
 * `in\` is not read-only for the child: mode `job` of the wire contract
 * refuses a read-only root under a writable one (`ro_under_rw`), and the write
 * guard that would allow it needs the capability ACL an administrator applies.
 * Nothing is read back from `in\`: it is written again from the originals at
 * every launch and removed when the launch is over, so a child that edits its
 * copy changes nothing but its own turn.
 *
 * Pure but for the injected `SlotFs`: every path is a Windows path whatever
 * the machine the tests run on.
 */
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { win32 } from 'node:path';
import { normalizeWinPath, winfenceEnv, winfencePathProblem, winFold } from './windows-fence-contract.js';

/** A launch that cannot run in a worker slot: one sentence and the next step (F2). Never retried as is. */
export class SlotLaunchRefusal extends Error {
  readonly reason: string;
  readonly nextStep: string;
  /** The slot the launch must run in is taken for now (P16d-10): the same launch works once it is free. */
  readonly busy: boolean;
  constructor(reason: string, nextStep: string, busy = false) {
    super(`${reason}. Next step: ${nextStep}`);
    this.name = 'SlotLaunchRefusal';
    this.reason = reason;
    this.nextStep = nextStep;
    this.busy = busy;
  }
}

/** The file system as this module needs it; tests hand a made-up one keyed by Windows paths. */
export type SlotFs = {
  /** `link`: a symbolic link or a junction, never followed. `null`: nothing there. */
  kind(path: string): 'file' | 'dir' | 'link' | null;
  list(dir: string): string[];
  read(path: string): Buffer;
  write(path: string, data: Buffer | string): void;
  copy(from: string, to: string): void;
  mkdir(path: string): void;
  /** Recursive; a link is removed, not followed. */
  remove(path: string): void;
  /**
   * Makes `path` a symbolic link to the file `target` (P16d-10: the slot's own
   * sign-in in a mission's folder). Absent, or throwing where the account may
   * make no links: the caller copies the file instead.
   */
  link?(target: string, path: string): void;
  /** When a file was last written, in epoch ms; null when it cannot be told. */
  modified?(path: string): number | null;
};

export const nodeSlotFs: SlotFs = {
  kind(path) {
    try {
      const stat = lstatSync(path);
      return stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null;
    } catch {
      return null;
    }
  },
  list: (dir) => readdirSync(dir),
  read: (path) => readFileSync(path),
  write: (path, data) => writeFileSync(path, data),
  copy: (from, to) => copyFileSync(from, to),
  mkdir: (path) => { mkdirSync(path, { recursive: true }); },
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  link: (target, path) => symlinkSync(target, path, 'file'),
  modified(path) {
    try { return statSync(path).mtimeMs; } catch { return null; }
  },
};

/** What decides whether the slot account can read a path. */
export type SlotReach = {
  readonly slot: { readonly id: string; readonly account: string; readonly root: string; readonly profile: string };
  /** `C:`: the drive whose shared folders every account reads. Every other drive is closed to the slot. */
  readonly systemDrive: string;
  readonly timonHome: string;
  /** The running daemon's `bin` folder (Timon's MCP scripts). */
  readonly binDir: string;
  /**
   * The folder on the worker drive the slot accounts read and never write
   * (`manifest.runtime`); null on a fence provisioned before P16d-11.
   */
  readonly runtimeRoot: string | null;
  /**
   * Publishes Timon's MCP scripts under `runtimeRoot` and answers their folder
   * (`windows-slot-runtime.ts`). Throws `SlotLaunchRefusal` when there is no
   * such folder, or it is not safe to start a server from.
   */
  runtime(): string;
  /** Closed even on the system drive: the operator's profile, the protected paths, the other slots. */
  readonly closed: readonly string[];
};

/**
 * The mission's own variables a fenced child gets from its launch, by name:
 * who it is, where the daemon listens and its mission-scoped token (403 on
 * operator routes). No path and no credential of the operator.
 *
 * `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is the General's context limit (`general-context-window.ts`), a
 * number the daemon sets on the General's launch only: left out, the fenced General never compacted
 * at its limit and ran on to its whole model window (app test 8, 05/12/2026).
 * `BASH_MAX_OUTPUT_LENGTH` and `MAX_MCP_OUTPUT_TOKENS` are the General's output ceilings, set
 * the same way (LT8 L8-6).
 */
export const WINDOWS_ACCOUNT_MISSION_ENV: readonly string[] = Object.freeze([
  'TIMON_API_TOKEN', 'TIMON_MISSION_ID', 'TIMON_AGENT', 'TIMON_API', 'TIMON_ORCH_URL', 'TIMON_PROJECT',
  'TIMON_TRACE_ID', 'TIMON_WORKFLOW_RUN_ID', 'TIMON_WORKFLOW_NODE_ID', 'DISABLE_AUTOUPDATER',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'BASH_MAX_OUTPUT_LENGTH', 'MAX_MCP_OUTPUT_TOKENS',
]);

/**
 * The PowerShell process policy of a slot child. The worker's PowerShell cannot start the local `npm.ps1`
 * under the default policy; `PSExecutionPolicyPreference` is read as the process-scope policy and
 * `RemoteSigned` runs local scripts while still refusing unsigned downloaded ones. A value the operator chose
 * (the mission's or the daemon's own environment, any case) stays; a provider's never counts, and the default
 * is never Bypass or Unrestricted. The names are not on any allowlist, so this is the one way they cross.
 */
export function slotPowerShellPolicy(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const chosen = Object.entries(env).find(([name, value]) => name.toUpperCase() === 'PSEXECUTIONPOLICYPREFERENCE' && value !== undefined && value !== '');
  return { PSExecutionPolicyPreference: chosen?.[1] ?? 'RemoteSigned' };
}

/**
 * Provider variables the slot answers itself: it runs its own copy of the CLI
 * with its own sign-in in its own profile (`slotProgram`), so the operator's
 * sign-in folder and long-lived token stay with the operator.
 */
const SLOT_OWN_SIGN_IN: ReadonlySet<string> = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN']);

/**
 * The one name of `SLOT_OWN_SIGN_IN` the daemon itself may set: to the
 * mission's own folder in the slot (`host.isolation.windows.claudeHome:
 * 'mission'`), never to a value a provider or the operator handed it.
 */
const SLOT_CONFIG_DIR_ENV: ReadonlySet<string> = new Set(['CLAUDE_CONFIG_DIR']);

/**
 * The home a provider sets for its CLI (`HOME`, next to `USERPROFILE` and
 * `APPDATA`, which the wire contract never sends): a private one keeps the
 * operator's own `~\.claude` from a CLI that reads it uninvited. In a slot the
 * account's profile is that private home already, and a `HOME` that disagrees
 * with the profile the broker gives the child would only split its tools.
 */
const SLOT_OWN_HOME: ReadonlySet<string> = new Set(['HOME']);

/** Never written into an MCP configuration in the slot: the servers read URL, mission and token from their environment. */
const MCP_ENV_NEVER: ReadonlySet<string> = new Set(['TIMON_HOME', 'TIMON_API_TOKEN', 'TIMON_DAEMON_TOKEN']);

/** Options that only open a folder to the CLI's tools; the folder is the next argument. */
const FOLDER_GRANT_FLAGS: ReadonlySet<string> = new Set(['--add-dir']);

/** A copied file larger than this is no prompt or configuration: refused rather than copied at every turn. */
const MAX_MIRRORED_BYTES = 8 * 1024 * 1024;

const MISSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PATH_LIKE = /^[A-Za-z]:[\\/]/;

const fold = (path: string): string => winFold(normalizeWinPath(path));

function under(child: string, parent: string): boolean {
  if (!PATH_LIKE.test(parent)) return false; // a home that is no Windows path (a test machine) holds nothing
  const c = fold(child);
  const p = fold(parent);
  return c === p || c.startsWith(p.endsWith(win32.sep) ? p : p + win32.sep);
}

/**
 * Whether the slot account can read `path`. Fails closed: a path the contract
 * cannot judge (a short name, `..`, a device) is treated as out of reach.
 */
export function slotCanRead(path: string, reach: SlotReach): boolean {
  return pathReachable(path, {
    open: [reach.slot.root, reach.slot.profile, ...(reach.runtimeRoot !== null ? [reach.runtimeRoot] : [])],
    systemDrive: reach.systemDrive,
    closed: [reach.timonHome, ...reach.closed],
  });
}

/** What the fence leaves open to a worker account: the folders of the rule, the system drive less `closed`, and `openDrives`. */
export type PathReachRule = {
  /** Folders the account owns or reads (its slot, profile, the runtime folder): reachable whatever the drive. */
  readonly open: readonly string[];
  readonly systemDrive: string;
  /** Closed even on the system drive (and on an open drive): the Timon home, the operator's profile, protected paths. */
  readonly closed: readonly string[];
  /** Drives the deny group is not set on (a worker drive, a volume labelled TimonWorkers); default none. */
  readonly openDrives?: readonly string[];
};

/**
 * The one reachability rule of the worker fence, shared by the slot launch
 * (`slotCanRead`) and the spawn guard (`mission-cwd-fence.ts`). Fails closed:
 * a path the contract cannot judge counts as out of reach.
 */
export function pathReachable(path: string, rule: PathReachRule): boolean {
  if (!PATH_LIKE.test(path) || winfencePathProblem(path) !== null) return false;
  if (rule.open.some((folder) => under(path, folder))) return true;
  const drive = fold(path).slice(0, 2);
  const spared = [rule.systemDrive, ...(rule.openDrives ?? [])].some((d) => fold(d).slice(0, 2) === drive);
  if (!spared) return false;
  return !rule.closed.some((closed) => under(path, closed));
}

/** `<slot>\missions\<mission>\in`. */
export function slotMissionInDir(root: string, missionId: string): string {
  return win32.join(normalizeWinPath(root), 'missions', missionId, 'in');
}

/**
 * Removes the `in\` copies of every mission in the slot, and a mission folder
 * left empty. A slot runs one launch at a time, so whatever is there when a
 * launch takes the slot is left over. Best effort: a file a draining process
 * still holds goes at the next launch.
 */
export function clearSlotMirrors(root: string, fs: SlotFs): void {
  const missions = win32.join(normalizeWinPath(root), 'missions');
  if (fs.kind(missions) !== 'dir') return;
  let names: string[];
  try { names = fs.list(missions); } catch { return; }
  for (const name of names) {
    const dir = win32.join(missions, name);
    if (fs.kind(dir) !== 'dir') continue;
    try {
      if (fs.kind(win32.join(dir, 'in')) !== null) fs.remove(win32.join(dir, 'in'));
      if (fs.list(dir).length === 0) fs.remove(dir);
    } catch { /* held by a process that still drains: the next launch sweeps it */ }
  }
}

export type SlotLaunchInput = {
  readonly missionId: string;
  readonly args: readonly string[];
  /** The launch's whole environment: only `WINDOWS_ACCOUNT_MISSION_ENV` is read from it. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** What the backend itself set for its CLI (`SpawnResult.env`). */
  readonly providerEnv: Readonly<Record<string, string | undefined>>;
  /**
   * The mission keeps its own folder in this slot (`windows-slot-home.ts`),
   * whose configuration names Timon's MCP scripts in the runtime folder: they
   * are published even when no argument names one.
   */
  readonly scripts?: boolean;
  /** The CLI keeps its configuration in the mission's own folder: `env` names it `dir`. */
  readonly configDir?: { readonly env: string; readonly dir: string };
  /** The project repository's commit identity, over any repository's; absent: the fallback, else the slot's own name. */
  readonly gitIdentity?: { readonly name: string; readonly email: string };
  /** The daemon account's own identity, under a repository's own (`slotGitConfig`); absent: the slot's own name. */
  readonly fallbackGitIdentity?: { readonly name: string; readonly email: string };
};

/**
 * A global git configuration for a slot launch that names `who` and keeps the slot account's own
 * global files (included first, so `who` wins over them; the repository's own configuration wins
 * over both, being local). Null when a value cannot be written as one configuration line.
 */
export function slotGitConfig(who: { readonly name: string; readonly email: string }): string | null {
  const quote = (value: string): string | null =>
    value === '' || /[\r\n\0]/.test(value) ? null : `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const name = quote(who.name);
  const email = quote(who.email);
  if (name === null || email === null) return null;
  return [
    '[include]',
    '\tpath = ~/.gitconfig',
    '\tpath = ~/.config/git/config',
    '[user]',
    `\tname = ${name}`,
    `\temail = ${email}`,
    '',
  ].join('\n');
}

export type SlotLaunchPlan = {
  readonly args: string[];
  /** To lay over the request's system variables. */
  readonly env: Record<string, string>;
  readonly inDir: string;
};

/**
 * Settles one launch for its slot: copies, rewritten arguments and the
 * mission's variables. Throws `SlotLaunchRefusal`; nothing was started then,
 * and `in\` is swept by the next launch.
 */
export function prepareSlotLaunch(
  input: SlotLaunchInput,
  reach: SlotReach,
  fs: SlotFs = nodeSlotFs,
  warn: (line: string) => void = (line) => console.warn(line),
): SlotLaunchPlan {
  const { slot } = reach;
  if (!MISSION_ID.test(input.missionId)) {
    throw new SlotLaunchRefusal(`the mission id cannot name a folder in the worker slot ${slot.id}`, 'report this launch; it is a bug of the daemon');
  }
  const root = normalizeWinPath(slot.root);
  const inDir = slotMissionInDir(root, input.missionId);

  // The folders are made lazily, at the first copy: a launch that names nothing leaves no trace.
  let opened = false;
  const open = (): void => {
    if (opened) return;
    clearSlotMirrors(root, fs);
    // The slot account writes its own folder: a link planted there must never steer the daemon's writes elsewhere.
    for (const dir of [win32.join(root, 'missions'), win32.dirname(inDir), inDir]) {
      const kind = fs.kind(dir);
      if (kind !== null && kind !== 'dir') {
        throw new SlotLaunchRefusal(
          `${dir} in the worker slot ${slot.id} is not a plain folder, so the mission's files are not copied there`,
          `remove it (as ${slot.account} or as administrator), then start the mission again`,
        );
      }
    }
    fs.mkdir(inDir);
    opened = true;
  };

  const copies = new Map<string, string>(); // folded source -> copy
  const taken = new Set<string>();
  const copyName = (source: string): string => {
    const base = win32.basename(source);
    let name = base;
    for (let n = 2; taken.has(winFold(name)); n += 1) name = `${n}-${base}`;
    taken.add(winFold(name));
    return win32.join(inDir, name);
  };

  let runtimeDir: string | null = null;
  /**
   * Timon's own MCP scripts, all of them (they import each other by relative
   * path), where the slot only reads them. Never a copy inside the slot: the
   * account that runs the agent writes there.
   */
  const mirrorScripts = (): string => (runtimeDir ??= reach.runtime());
  const mirrorBin = (script: string): string => win32.join(mirrorScripts(), win32.basename(script));
  const ownScript = (path: string): boolean =>
    PATH_LIKE.test(path) && under(path, reach.binDir) && fold(win32.dirname(path)) === fold(reach.binDir) && fs.kind(normalizeWinPath(path)) === 'file';

  /**
   * An MCP configuration for the slot, or null when `text` is none. A server
   * of Timon's that cannot start refuses the launch (the CLI would lose its
   * permission tool); another one is left out and named in the log.
   */
  const mcpForSlot = (text: string): string | null => {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return null; }
    const servers = (parsed as { mcpServers?: unknown } | null)?.mcpServers;
    if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) return null;
    const out: Record<string, unknown> = {};
    for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
      const server = raw as { command?: unknown; args?: unknown; env?: unknown };
      if (typeof server !== 'object' || server === null || typeof server.command !== 'string') {
        out[name] = raw; // an HTTP server (the daemon's relay on loopback) is reached as it is
        continue;
      }
      const args = Array.isArray(server.args) ? server.args.filter((a): a is string => typeof a === 'string') : [];
      const own = args.some(ownScript);
      const closed = [server.command, ...args].filter((a) => PATH_LIKE.test(a) && !slotCanRead(a, reach) && !ownScript(a));
      if (closed.length > 0) {
        if (own) {
          throw new SlotLaunchRefusal(
            `Timon's MCP server "${name}" cannot start in the worker slot ${slot.id}: ${closed[0]} is outside what ${slot.account} can read`,
            'install Node.js machine-wide (C:\\Program Files\\nodejs), then start the mission again',
          );
        }
        warn(`[winfence] MCP server "${name}" is left out of this launch: it names ${closed[0]}, which the worker slot ${slot.id} cannot read`);
        continue;
      }
      const env = typeof server.env === 'object' && server.env !== null
        ? Object.fromEntries(Object.entries(server.env as Record<string, unknown>).filter(([key]) => !MCP_ENV_NEVER.has(key.toUpperCase())))
        : undefined;
      out[name] = {
        ...server,
        args: args.map((a) => (ownScript(a) && !slotCanRead(a, reach) ? mirrorBin(a) : a)),
        ...(env ? { env } : {}),
      };
    }
    return JSON.stringify({ ...(parsed as object), mcpServers: out });
  };

  /** A file of the Timon home, copied (an MCP configuration rewritten on its way). */
  const mirrorFile = (path: string): string => {
    const source = normalizeWinPath(path);
    const known = copies.get(fold(source));
    if (known) return known;
    const data = fs.read(source);
    if (data.length > MAX_MIRRORED_BYTES) {
      throw new SlotLaunchRefusal(
        `${source} is too large to copy into the worker slot ${slot.id} at every launch (${data.length} bytes)`,
        'pass this content another way, or run this agent outside the worker fence',
      );
    }
    open();
    const target = copyName(source);
    const mcp = source.toLowerCase().endsWith('.json') ? mcpForSlot(data.toString('utf8')) : null;
    fs.write(target, mcp ?? data);
    copies.set(fold(source), target);
    return target;
  };

  const refuseClosed = (path: string): never => {
    throw new SlotLaunchRefusal(
      `this launch names ${path}, which the worker slot ${slot.id} (${slot.account}) cannot read and Timon cannot copy into it`,
      'move it into the Timon home or onto the system drive outside your profile, or run this agent on a backend that works in a worker slot',
    );
  };

  /** One path of the command line, as the slot reads it; null: the argument is dropped. */
  const settle = (path: string, grant: boolean): string | null => {
    if (slotCanRead(path, reach)) return path;
    const kind = winfencePathProblem(path) === null ? fs.kind(normalizeWinPath(path)) : null;
    if (kind === 'file' && ownScript(path)) return mirrorBin(path);
    if (kind === 'file' && under(path, reach.timonHome)) return mirrorFile(path);
    if (grant) {
      // Opening a folder the account cannot enter gives the CLI nothing: the mission runs without it.
      warn(`[winfence] the folder ${path} is not opened to this launch: the worker slot ${slot.id} cannot read it`);
      return null;
    }
    return refuseClosed(path);
  };

  const args: string[] = [];
  for (let i = 0; i < input.args.length; i += 1) {
    const arg = input.args[i]!;
    const next = input.args[i + 1];
    if (FOLDER_GRANT_FLAGS.has(arg) && next !== undefined && PATH_LIKE.test(next)) {
      const settled = settle(next, true);
      if (settled !== null) args.push(arg, settled);
      i += 1;
      continue;
    }
    if (PATH_LIKE.test(arg)) {
      args.push(settle(arg, false)!);
      continue;
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    if (eq > 0 && PATH_LIKE.test(arg.slice(eq + 1))) {
      args.push(`${arg.slice(0, eq + 1)}${settle(arg.slice(eq + 1), false)!}`);
      continue;
    }
    args.push(arg.trimStart().startsWith('{') ? mcpForSlot(arg) ?? arg : arg);
  }

  // A mission that keeps its folder in the slot wrote its configuration there already, with the published scripts named.
  if (input.scripts) mirrorScripts();

  // The provider's own variables: a folder of the operator's it points at cannot follow the CLI into the slot.
  // A backend that keeps its sessions per mission has that folder inside the slot (`windows-slot-home.ts`), and
  // its variables pass as they are; what is still refused is a folder that stayed under the Timon home.
  const provider: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.providerEnv)) {
    if (value === undefined || SLOT_OWN_SIGN_IN.has(name.toUpperCase()) || SLOT_OWN_HOME.has(name.toUpperCase())) continue;
    if (PATH_LIKE.test(value) && !slotCanRead(value, reach)) {
      throw new SlotLaunchRefusal(
        `this backend keeps its mission files in ${value} (${name}), which the worker slot ${slot.id} (${slot.account}) cannot read`,
        'start the mission again so that its folder is made inside the slot; if it is refused again, run this agent on a backend that works in a worker slot '
        + '(claude, or one that keeps its sessions in a folder per mission)',
      );
    }
    provider[name] = value;
  }
  // Set after the provider's own names are dropped: only the folder the daemon made for the mission gets through.
  if (input.configDir) {
    const { env: name, dir } = input.configDir;
    const own = win32.join(root, 'missions', input.missionId, 'home');
    if (!SLOT_CONFIG_DIR_ENV.has(name.toUpperCase()) || !under(dir, own) || fold(dir) === fold(own) || !slotCanRead(dir, reach)) {
      throw new SlotLaunchRefusal(`the configuration folder of this launch cannot be named ${name}=${dir} in the worker slot ${slot.id}`, 'report this launch; it is a bug of the daemon');
    }
    provider[name] = normalizeWinPath(dir);
  }
  const mission = Object.fromEntries(WINDOWS_ACCOUNT_MISSION_ENV.flatMap((name) => {
    const value = input.env[name];
    return value === undefined || value === '' ? [] : [[name, value] as const];
  }));
  // A commit identity for the slot (B6, app test 05/12/2026): without one every worker commit
  // failed with "Author identity unknown". The project repository's own identity when the daemon
  // names one: the outbox lets only commits authored and committed as that identity reach GitHub
  // (`checkIdentity`, plan test run 07/12/2026: a worker commit as `timon-w3` held the PR for good).
  // Otherwise the slot's own name. Provider or mission names of the same name win.
  // The daemon account's identity for a launch the project names none for (the General's,
  // PR #277 on 07/12/2026 committed as `timon-wg`): as the global configuration of the launch,
  // never as GIT_AUTHOR_*/GIT_COMMITTER_*, which git puts over every configuration. A repository
  // with an identity of its own thus keeps it, as the outbox compares (`checkIdentity`).
  const fallbackConfig = !input.gitIdentity && input.fallbackGitIdentity ? slotGitConfig(input.fallbackGitIdentity) : null;
  let gitIdentity: Record<string, string>;
  if (fallbackConfig !== null) {
    open();
    const file = copyName('timon.gitconfig');
    fs.write(file, fallbackConfig);
    gitIdentity = { GIT_CONFIG_GLOBAL: file };
  } else {
    const slotGit = `timon-${slot.id}`;
    const who = input.gitIdentity ?? { name: slotGit, email: `${slotGit}@timon.local` };
    gitIdentity = {
      GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email,
    };
  }
  // The contract's NEVER names (a private HOME's USERPROFILE, APPDATA) are dropped here, never sent.
  for (const name of Object.keys(provider)) if (name.toUpperCase() === 'PSEXECUTIONPOLICYPREFERENCE') delete provider[name];
  const merged = { ...gitIdentity, ...provider, ...mission, ...slotPowerShellPolicy(input.env) };
  const { env } = winfenceEnv(merged, { names: Object.keys(merged), prefixes: [] }, {});
  return { args, env, inDir };
}
