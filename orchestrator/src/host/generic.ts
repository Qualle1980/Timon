import {
  execFile,
  spawn as nodeSpawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import type { TimonConfig } from '../config/schema.js';
import { TIMON_HOME } from '../paths.js';
import type { Capability, ExecOpts, ExecResult, Host, SpawnOpts } from './types.js';
import { findExecutableBinary, resolvePinnedBinary, withNpmNativeEnv, type BinarySearchOptions } from './binary-path.js';
import { containersSuppression } from './containers-policy.js';
import { spawnDetachedGeneric } from './detached.js';
import { inspectListenPort } from './listen-port.js';
import { detectDesktopSession, type DesktopSession } from './desktop-session.js';
import { opensAsFolder, revealInFileManager } from './reveal.js';
import { windowsDirectLaunch, windowsShimLaunch } from './windows-shell.js';
import { chooseLaunchNode } from './launch-path.js';
import { winfenceStatus } from './windows-fence-binary.js';
import { confineInWindowsJob, type WindowsJobDeps } from './windows-job.js';
import {
  fixedGitConfig, gitmodulesScanArgs, gitScanArgs, gitToplevelArgs, neutralGitCall, neutralGitEnv, parseGitConfigList,
  parseSubmoduleNames, type GitConfigEntry,
} from './git-neutral.js';

/** Where the adapter reads `host.binaries` at each resolution. */
export type BinaryPins = () => Record<string, string | null>;

function resolveBin(pins: BinaryPins, name: string, options: BinarySearchOptions): string {
  const configured = pins()[name];
  if (configured) {
    const pinned = resolvePinnedBinary(name, configured, options);
    if (pinned) return pinned;
    throw new Error(`binary "${name}" not found or not executable: ${configured}`);
  }
  const resolved = findExecutableBinary(name, options);
  if (resolved) return resolved;
  throw new Error(`binary "${name}" not found in PATH`);
}

/**
 * What `spawn` starts for a binary that does not resolve: an absolute path
 * that cannot exist, so node still reports ENOENT through the `error` event.
 * The bare name would be looked up by the OS: on Windows in the child's cwd
 * BEFORE the PATH, and a daemon spawn whose cwd is a mission's worktree would
 * start the `<name>.exe` planted there; on every system through a relative
 * PATH entry. Windows: under the daemon's runtime, a regular file nothing can
 * be created under (libuv answers ENOENT for any path it does not find).
 * Elsewhere: under the root, which only root writes (a path under a file
 * would answer ENOTDIR, which callers read as "unknown" instead of "missing").
 */
export function unresolvedBinaryPath(name: string, platform: NodeJS.Platform, runtime = process.execPath): string {
  // An absolute name is looked up nowhere: node reports what is wrong with it
  // (missing, not executable) as before.
  if (platform === 'win32' ? win32.isAbsolute(name) : posix.isAbsolute(name)) return name;
  const file = platform === 'win32' ? win32.basename(name) : posix.basename(name);
  return platform === 'win32'
    ? win32.join(runtime, 'unresolved-binary', file)
    : posix.join('/', '.timon-unresolved-binary', file);
}

/**
 * Every launch of the host hides its console unless its caller asks for one.
 * On Windows a console program started without it gets a `conhost.exe` of its
 * own: each git the daemon runs cost one, hundreds a minute under a busy board,
 * each one inspected by the antivirus (upstream ai-timon/timon e586e54dd, #343).
 * With inherited stdio node keeps the console anyway, so a command meant for
 * the user's terminal still reaches it.
 */
export function hiddenWindow<O extends { windowsHide?: boolean | undefined }>(opts: O): O {
  return { ...opts, windowsHide: opts.windowsHide ?? true };
}

function resultOf(r: ReturnType<typeof spawnSync>): ExecResult {
  return {
    code: r.status ?? 1,
    stdout: typeof r.stdout === 'string' ? r.stdout : r.stdout?.toString() ?? '',
    stderr: r.stderr?.toString() || r.error?.message || (r.signal ? `process killed by ${r.signal}` : ''),
  };
}

/** What `systemd-run --user` needs to find the user manager, which a narrowed environment may lack. */
const USER_BUS_KEYS = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;
/** What systemd sets for the command it runs in a unit. */
const UNIT_SET_KEYS = ['INVOCATION_ID', 'SYSTEMD_EXEC_PID'] as const;

/**
 * Linux: starts the command inside the transient scope `unit` (`SpawnOpts.scope`). A scope runs the command
 * in place, so the pid, the pipes and the exit code stay the command's. `env` stands between the two so
 * that the command gets the environment its caller chose and nothing else: the bus variables lent to
 * `systemd-run` from the daemon's own environment are taken back, and what systemd sets for a unit is taken
 * off, or given back its caller's value. Only names and those values go on the command line, never a secret.
 */
export function scopedSpawn(unit: string, bin: (name: string) => string): (file: string, args: readonly string[], opts: SpawnOptions) => ChildProcess {
  // Never a throw here (see `spawn`): a name that does not resolve reaches the `error` event as ENOENT.
  const find = (name: string): string => { try { return bin(name); } catch { return name; } };
  return (file, args, opts) => {
    const chosen: NodeJS.ProcessEnv = opts.env ?? process.env;
    const env: NodeJS.ProcessEnv = { ...chosen };
    const lent = USER_BUS_KEYS.filter((key) => chosen[key] === undefined && process.env[key] !== undefined);
    for (const key of lent) env[key] = process.env[key];
    // `env [-u NAME]... -- [NAME=VALUE]... COMMAND`: the assignments come after `--`.
    const unset = [...lent, ...UNIT_SET_KEYS.filter((key) => chosen[key] === undefined)].flatMap((key) => ['-u', key]);
    const given = UNIT_SET_KEYS.filter((key) => chosen[key] !== undefined).map((key) => `${key}=${chosen[key]}`);
    return nodeSpawn(find('systemd-run'), [
      '--user', '--scope', '--quiet', '--collect', `--unit=${unit}`, '--', find('env'), ...unset, '--', ...given, file, ...args,
    ], { ...opts, env });
  };
}

/**
 * What `execFile` handed back, as an `ExecResult`. A signal ends the command without an answer
 * whoever sent it: Node's timeout sets `killed`, the OS (an OOM kill, a stop from outside) does not,
 * and both leave `code` null, read as 1 — the exit code of "no match" for `git grep`. So every
 * signalled stop is flagged (Codex p13s4codex2 Nr. 2), not only the one Node sent.
 */
export function execFileOutcome(
  error: (Error & { code?: string | number | null; killed?: boolean; signal?: NodeJS.Signals | string | null }) | null,
  stdout: string | Buffer | undefined,
  stderr: string | Buffer | undefined,
): ExecResult {
  return {
    code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
    stdout: stdout?.toString() ?? '',
    stderr: stderr?.toString() ?? error?.message ?? '',
    // `killed` is also set when the output overran `maxBuffer`: the command
    // did answer then, too much.
    ...(error?.killed && error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { timedOut: true } : {}),
    ...(error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? { outputCapped: true } : {}),
    ...(error?.signal ? { signalled: true } : {}),
  };
}

/**
 * `binaryOptions` stands in for the real platform and environment in tests.
 * `pins` defaults to the config the adapter was built with; the daemon passes
 * the LIVE config instead, so a path pinned from Settings reaches the next
 * spawn without a restart (TODO #413).
 */
export function createGenericHost(
  config: TimonConfig,
  binaryOptions: BinarySearchOptions = {},
  pins: BinaryPins = () => config.host.binaries,
  /** Windows only: the mission job (`host/windows-job.ts`); `settings` defaults to `config`, tests replace the rest. */
  windowsJob: Partial<WindowsJobDeps> = {},
): Host {
  const bin = (name: string) => resolveBin(pins, name, binaryOptions);
  // A test simulating another machine (`env`, `platform`) never gets this host's runtime.
  const ownRuntime = binaryOptions.env === undefined && (binaryOptions.platform ?? process.platform) === process.platform;
  const findRuntime = (name: 'node' | 'bun') => {
    // An npm `.cmd` shim runs on the machine's `node`, else the daemon's own once checked,
    // however the search reached it (#1102).
    if (name === 'node' && ownRuntime) {
      return chooseLaunchNode({ platform: process.platform, findNode: () => bin(name), selfExecutable: process.versions.electron ? process.execPath : undefined });
    }
    try { return bin(name); } catch { return null; }
  };
  // An npm shim (`.cmd`) cannot be spawned directly on Windows: EINVAL before
  // any process exists (TIM-0009). What it runs is started in its place, so the
  // CLI dies with the daemon (TODO #603); a shim we cannot read that way goes
  // through `cmd.exe`. Real binaries are passed through untouched.
  const launch = (file: string, args: string[]) => {
    const direct = windowsDirectLaunch(file, args, { findRuntime, platform: binaryOptions.platform });
    if (direct) return { file: direct.file, args: direct.args, extra: {} };
    const shim = windowsShimLaunch(file, args);
    return shim
      ? { file: shim.file, args: shim.args, extra: { windowsVerbatimArguments: true as const } }
      : { file, args, extra: {} };
  };
  const execFileResult = (file: string, args: string[], opts: ExecOpts) => new Promise<ExecResult>((resolve) => {
    execFile(file, args, opts, (error, stdout, stderr) => resolve(execFileOutcome(error, stdout, stderr)));
  });

  // Every git the daemon runs goes through `git-neutral.ts`: a mission writes
  // the repositories it runs in, and git executes what their configuration
  // names (GHSA-f58g). The configuration scan fails closed: a call whose
  // scan did not answer does not run.
  type GitCall = { args: string[]; opts: ExecOpts } | { failed: ExecResult };
  const scanOptions = (opts: ExecOpts): ExecOpts => ({
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.timeout ? { timeout: opts.timeout } : {}),
    env: neutralGitEnv(opts.env ?? process.env),
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  const finishGitCall = (args: string[], opts: ExecOpts, entries: GitConfigEntry[] | null, submodules: string[] = []): GitCall => {
    const call = neutralGitCall(args, entries, opts.env ?? process.env, { submodules, ...(typeof opts.cwd === 'string' ? { cwd: opts.cwd } : {}) });
    if ('refused' in call) return { failed: { code: 1, stdout: '', stderr: call.refused, refused: true } };
    return { args: call.args, opts: { ...opts, env: call.env } };
  };
  const gitCallSync = (file: string, args: string[], opts: ExecOpts): GitCall => {
    const scan = gitScanArgs(args);
    if (!scan) return finishGitCall(args, opts, null);
    const run = (scanArgs: string[]): ExecResult => {
      const l = launch(file, scanArgs);
      const r = spawnSync(l.file, l.args, { ...scanOptions(opts), ...l.extra, encoding: 'utf8' });
      return { ...resultOf(r), ...((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ? { timedOut: true } : {}) };
    };
    let scoped = true;
    let r = run(scan.scoped);
    if (r.code !== 0 && !r.timedOut) { scoped = false; r = run(scan.plain); }
    if (r.code !== 0) return { failed: r };
    const toplevel = gitToplevelArgs(args);
    if (!toplevel) return finishGitCall(args, opts, parseGitConfigList(r.stdout, scoped));
    const top = run(toplevel);
    if (top.code !== 0) return { failed: top };
    const names = parseSubmoduleNames(gitmodulesScanArgs(args, top.stdout.trim()).map((a) => run(a).stdout));
    return finishGitCall(args, opts, parseGitConfigList(r.stdout, scoped), names);
  };
  const gitCallAsync = async (file: string, args: string[], opts: ExecOpts): Promise<GitCall> => {
    const scan = gitScanArgs(args);
    if (!scan) return finishGitCall(args, opts, null);
    let scoped = true;
    const run = (scanArgs: string[]) => {
      const l = launch(file, scanArgs);
      return execFileResult(l.file, l.args, { ...scanOptions(opts), ...l.extra });
    };
    let r = await run(scan.scoped);
    if (r.code !== 0 && !r.timedOut) { scoped = false; r = await run(scan.plain); }
    if (r.code !== 0) return { failed: { ...r, refused: true } };
    const toplevel = gitToplevelArgs(args);
    if (!toplevel) return finishGitCall(args, opts, parseGitConfigList(r.stdout, scoped));
    const top = await run(toplevel);
    if (top.code !== 0) return { failed: { ...top, refused: true } };
    const outputs = await Promise.all(gitmodulesScanArgs(args, top.stdout.trim()).map(async (a) => (await run(a)).stdout));
    return finishGitCall(args, opts, parseGitConfigList(r.stdout, scoped), parseSubmoduleNames(outputs));
  };

  // The native build behind an npm launcher (C1 `npmNative`) gets what the launcher would have given it.
  const nativeOpts = <O extends { env?: NodeJS.ProcessEnv | undefined }>(file: string, opts: O): O => {
    const env = withNpmNativeEnv(opts.env, file, binaryOptions);
    return env === opts.env ? opts : { ...opts, env };
  };
  const exec = (name: string, args: string[], opts: ExecOpts = {}) => {
    const file = bin(name);
    const call = name === 'git' ? gitCallSync(file, args, opts) : { args, opts: nativeOpts(file, opts) };
    if ('failed' in call) return call.failed;
    const l = launch(file, call.args);
    return resultOf(spawnSync(l.file, l.args, { ...hiddenWindow(call.opts), ...l.extra, encoding: 'utf8' }));
  };
  const execAsync = async (name: string, args: string[], opts: ExecOpts = {}): Promise<ExecResult> => {
    const file = bin(name);
    const call = name === 'git' ? await gitCallAsync(file, args, opts) : { args, opts: nativeOpts(file, opts) };
    if ('failed' in call) return call.failed;
    const l = launch(file, call.args);
    return execFileResult(l.file, l.args, { ...hiddenWindow(call.opts), ...l.extra });
  };
  // A spawn must NEVER fail with a synchronous exception: the callers
  // (agent.ts first of all) rely on the child's `error` event to
  // finalise cleanly. Unresolved binary → a path that cannot exist is passed
  // and node reports the ENOENT through that channel.
  const spawn = (name: string, args: string[], spawnOpts: SpawnOpts = {}): ChildProcess => {
    const { scope, ...rest } = spawnOpts;
    const opts = hiddenWindow(rest);
    const start = scope && process.platform === 'linux' ? scopedSpawn(scope, bin) : nodeSpawn;
    let resolved: string | null = null;
    try { resolved = bin(name); } catch { /* ENOENT through the `error` event */ }
    if (resolved === null) {
      return nodeSpawn(unresolvedBinaryPath(name, binaryOptions.platform ?? process.platform), args, opts.env ? { ...opts, env: opts.env } : opts);
    }
    // `opts.env` set = COMPLETE environment, passed verbatim. Merging it
    // with `process.env` would void the allowlist of `missionEnv`
    // (SECRETS-VAULT.md §6.1): the daemon's secrets would come back this way,
    // and the absence tests would pass for the wrong reasons. Without
    // `opts.env`, inheritance stays node's default.
    if (name === 'git') {
      const { stdio: _stdio, detached: _detached, ...scanOpts } = opts;
      const call = gitCallSync(resolved, args, scanOpts as ExecOpts);
      if ('failed' in call) {
        // Still a process, never a throw: one that fails without running
        // anything configurable, its reason in the daemon's log.
        console.error(`[git] refused: ${call.failed.stderr.trim()}`);
        const refusal = ['--no-pager', ...fixedGitConfig().flatMap((pair) => ['-c', pair]), 'rev-parse', '--verify', 'refs/timon/git-refused'];
        const l = launch(resolved, refusal);
        return start(l.file, l.args, { ...opts, env: neutralGitEnv(opts.env ?? process.env), ...l.extra });
      }
      const l = launch(resolved, call.args);
      return start(l.file, l.args, { ...opts, env: call.opts.env, ...l.extra });
    }
    const l = launch(resolved, args);
    const native = nativeOpts(resolved, opts);
    return start(l.file, l.args, { ...(native.env ? { ...native, env: native.env } : native), ...l.extra });
  };

  const unitsDir = join(TIMON_HOME, 'tmp', 'units');
  const pidFile = (unit: string) => join(unitsDir, `${unit}.pid`);
  const readPid = (unit: string): number | null => {
    try {
      const pid = Number(readFileSync(pidFile(unit), 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch { return null; }
  };
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };

  const docker = (() => {
    if (config.host.docker === 'disabled') return undefined;
    // Before any probe: a witness daemon does not even ask Docker (#1169).
    // Silent: the CLI builds this host too, and its stdout may be JSON.
    if (containersSuppression({ env: process.env, home: TIMON_HOME })) return undefined;
    try {
      bin('docker');
      if (exec('docker', ['info'], { timeout: 5_000 }).code !== 0) return undefined;
      return { cli: (args: string[], timeoutMs = 120_000) => exec('docker', args, { timeout: timeoutMs }) };
    } catch { return undefined; }
  })();

  // `gui` is always carried on Windows and macOS (unless `host.gui: 'disabled'`):
  // the file-manager route must stay mounted. Whether this daemon can actually
  // put a window on a desktop is a separate, per-request answer — the service
  // runs in session 0 (S4U) or the `system` launchd domain, where nothing it
  // launches is visible. Only the file manager is wired — no `openTerminal`.
  const nativePlatform = binaryOptions.platform ?? process.platform;
  const nativeGui = (nativePlatform === 'win32' || nativePlatform === 'darwin')
    && config.host.gui !== 'disabled';
  let session: Promise<DesktopSession> | undefined;
  const gui: Host['gui'] = nativeGui ? {
    reveal: (path) => revealInFileManager(
      nativePlatform as 'win32' | 'darwin',
      path,
      opensAsFolder(nativePlatform as 'win32' | 'darwin', path),
    ),
    // A process never changes session: one probe per daemon lifetime.
    desktopSession: () => (session ??= detectDesktopSession(nativePlatform)),
  } : undefined;

  // Windows: every mission CLI runs in a job object through timon-winfence. A
  // resource guard, not a fence: the mission stays UNFENCED (`host/windows-job.ts`).
  const windows = nativePlatform === 'win32';
  const jobDeps: WindowsJobDeps = {
    settings: () => config.host.isolation.windows,
    status: () => winfenceStatus(),
    timonHome: () => TIMON_HOME,
    // What `spawn` would start: an npm shim becomes its runtime and script; one only
    // `cmd.exe` can run (verbatim arguments) is not handed to the launcher.
    resolve: (cmd, args) => {
      let file: string;
      try { file = bin(cmd); } catch { return null; }
      const l = launch(file, args);
      return 'windowsVerbatimArguments' in l.extra ? null : { file: l.file, args: l.args };
    },
    ...windowsJob,
  };

  const capabilities = (): Capability[] => {
    const out: Capability[] = [];
    if (windows && jobDeps.settings().job && jobDeps.status().state === 'ready') out.push('job-object');
    if (docker) out.push('containers');
    // Traefik is reached as a container: without Docker the flag claims nothing.
    if (docker && config.host.traefik) out.push('traefik');
    if (gui) out.push('gui');
    for (const capability of ['git', 'grepai', 'uvx'] as const) {
      try { bin(capability); out.push(capability); } catch { /* capability missing */ }
    }
    return out;
  };

  return {
    platform: process.platform as Host['platform'],
    inspectPort: (address, port) => inspectListenPort({ platform: process.platform as Host['platform'], execAsync }, address, port),
    capabilities,
    bin,
    exec,
    execAsync,
    spawn,
    confine: (cmd, args, unit, target) => (windows ? confineInWindowsJob(cmd, args, unit, target, jobDeps) : { cmd, args }),
    services: {
      start(unit, cmd, args, cwd) {
        // Refused before any process: a missing binary is a plain answer
        // to the caller, which logs it and counts the attempt (#230).
        // `spawn` itself never throws; this call is the caller's request.
        bin(cmd);
        mkdirSync(unitsDir, { recursive: true });
        // windowsHide is already applied by `spawn` through `hiddenWindow`.
        const child = spawn(cmd, args, { cwd, detached: true, stdio: 'ignore' });
        // Without a listener, a spawn failure (ENOENT, EACCES) node reports
        // through `error` is an uncaught exception that ends the daemon. The
        // caller already hears of it through the throw below.
        child.on('error', (err) => console.warn(`[services] unit "${unit}" failed to start: ${err.message}`));
        if (!child.pid) throw new Error(`cannot start unit "${unit}"`);
        writeFileSync(pidFile(unit), String(child.pid));
        child.unref();
      },
      stop(unit) {
        const pid = readPid(unit);
        if (pid !== null && alive(pid)) process.kill(pid, 'SIGTERM');
        rmSync(pidFile(unit), { force: true });
      },
      status(unit) {
        const pid = readPid(unit);
        return pid !== null && alive(pid) ? 'running' : 'stopped';
      },
      pid(unit) {
        const pid = readPid(unit);
        return pid !== null && alive(pid) ? pid : null;
      },
      self: () => ({ status: 'running' }),
      selfRestart: () => {},
    },
    containers: docker,
    gui,
    spawnDetached: (spec) => spawnDetachedGeneric(spec),
  };
}
