/**
 * P11: the one way host tools run git.
 *
 * Mirrors the daemon's own git path (host/generic.ts): first the repository
 * configuration is scanned (`git config --list`, scoped, then plain), then
 * `neutralGitCall` gets those entries, so a command-running value a mission
 * planted in its own config (filter.<x>.clean, gpg.program, ...) is
 * overridden — the fixed `-c` pairs alone do not cover those. A scan that
 * fails stops the call. The mission root is the working directory; argv is
 * built by the tool from typed input, never taken from the agent.
 *
 * The root must be the top of its own checkout: git never searches above it
 * (GIT_CEILING_DIRECTORIES), and `rev-parse --show-toplevel` must name the
 * root itself. A root that is a subfolder of a larger checkout would
 * otherwise read the enclosing repository's history and changes.
 *
 * After the toplevel check, `--absolute-git-dir` and `--git-common-dir` are
 * probed too. Both must resolve inside the mission root, except for a Timon
 * task worktree (`taskWorktree`): then each may fall outside the root only when
 * it belongs to the task's source repository — `realpath(--git-common-dir)`
 * (and the absolute git dir) must equal or lie under
 * `realpath(<taskSourceRepo>/.git)` (case-insensitive on win32). An unknown
 * source repo, or a redirect at another checkout, is `git_dir_outside_root`.
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as nodePath from 'node:path';
import { promisify } from 'node:util';
import {
  gitScanArgs, gitToplevelArgs, neutralGitCall, neutralGitEnv, parseGitConfigList, type GitConfigEntry,
} from '../../host/git-neutral.js';

const execFileAsync = promisify(execFile);

export interface GitExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `git` with already-neutralized args/env. Injectable in tests. */
export type GitExec = (
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; maxBuffer?: number },
) => Promise<GitExecResult>;

export interface GitRunContext {
  readonly env?: NodeJS.ProcessEnv;
  readonly exec?: GitExec;
  /**
   * True when the mission root is a Timon task worktree (`tasks.worktree_path`).
   * Linked worktree metadata then lives in the source repository outside the root.
   */
  readonly taskWorktree?: boolean;
  /** Real TIMON_HOME; kept for callers; binding is via `taskSourceRepo`, not a home-outside check. */
  readonly timonHome?: string;
  /**
   * Absolute path of the task's source repository (agent `cfg.cwd` /
   * `createWorktree`'s `repoCwd`). Required with `taskWorktree`: git metadata
   * must belong to this repo's `.git`.
   */
  readonly taskSourceRepo?: string;
  /**
   * The fence the mission's current process runs in (`missionFenceMechanism`).
   * `windows-account`: the clone belongs to a Windows worker account, and git
   * run as the maintainer would read that account's configuration and hooks there; every
   * git tool is refused (P16d-7).
   */
  readonly fenceMechanism?: 'windows-account' | null;
}

/** Why a git tool refuses a mission fenced in a Windows worker account. */
export const GIT_REFUSED_WORKER_ACCOUNT = 'git refused: this mission runs in a Windows worker account; use git inside the worker clone';

export const defaultGitExec: GitExec = async (args, opts) => {
  try {
    const r = await execFileAsync('git', [...args], {
      cwd: opts.cwd,
      env: opts.env,
      encoding: 'utf8',
      maxBuffer: opts.maxBuffer ?? 2 * 1024 * 1024,
      windowsHide: true,
    });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? (err.message ?? String(e)),
    };
  }
};

export interface RunGitOptions {
  readonly maxBuffer?: number;
  /** git diff exits 1 when the worktree differs. */
  readonly allowExitOne?: boolean;
  /** Extra variables set after neutralization (e.g. GIT_LITERAL_PATHSPECS). */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

type GitOutcome = { ok: true; stdout: string } | { ok: false; error: string };

/** Variables that would point git at another repository than the root's, or move the search ceiling. */
const DISCOVERY_VARIABLES: readonly string[] = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
];

function realOrNull(path: string): string | null {
  try { return realpathSync.native(path); } catch { return null; }
}

function samePath(a: string, b: string): boolean {
  const na = nodePath.resolve(a);
  const nb = nodePath.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function foldPath(path: string): string {
  const p = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isInside(child: string, parent: string): boolean {
  const c = foldPath(child);
  const p = foldPath(parent);
  return c === p || c.startsWith(`${p}/`); // portability: both sides folded to "/" by foldPath, compared not opened
}

/**
 * Resolve a path git printed (absolute or relative to the mission root) to a
 * real path, or null when it does not exist.
 */
function resolveReported(raw: string, realRoot: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const abs = nodePath.isAbsolute(trimmed) ? trimmed : nodePath.resolve(realRoot, trimmed);
  return realOrNull(abs);
}

/**
 * Whether a git metadata path is allowed for this mission.
 * Chat / ordinary root: must lie inside the mission root.
 * Task worktree: inside the root, or equal to / under
 * `realpath(<taskSourceRepo>/.git)` (common-dir equals that path; absolute-git-dir
 * for a linked worktree lives under `.git/worktrees/<name>`). Unknown source → refuse.
 */
function gitMetaAllowed(
  meta: string,
  realRoot: string,
  ctx: { taskWorktree?: boolean },
  sourceGit: string | null,
): boolean {
  if (isInside(meta, realRoot)) return true;
  if (!ctx.taskWorktree || sourceGit === null) return false;
  return samePath(meta, sourceGit) || isInside(meta, sourceGit);
}

/**
 * The common git dir of the task's source checkout, asked from git itself: the
 * configured cwd may be a linked checkout (`.git` is a file) or a subdirectory of
 * the project, so `<cwd>/.git` is not reliable. Null when unknown.
 */
async function sourceCommonDir(
  ctx: { taskWorktree?: boolean; taskSourceRepo?: string; env?: NodeJS.ProcessEnv },
  exec: GitExec,
): Promise<string | null> {
  if (!ctx.taskWorktree || !ctx.taskSourceRepo) return null;
  const source = realOrNull(ctx.taskSourceRepo);
  if (source === null) return null;
  const env: NodeJS.ProcessEnv = { ...(ctx.env ?? process.env) };
  for (const key of Object.keys(env)) {
    const k = process.platform === 'win32' ? key.toUpperCase() : key;
    if (DISCOVERY_VARIABLES.includes(k)) delete env[key];
  }
  const r = await runOnce(['rev-parse', '--git-common-dir'], source, env, exec, {});
  if (!r.ok) return null;
  return resolveReported(r.stdout, source);
}

/** The base environment with repository discovery pinned to `root`. */
function discoveryEnv(base: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) {
    const k = process.platform === 'win32' ? key.toUpperCase() : key;
    if (DISCOVERY_VARIABLES.includes(k)) delete env[key];
  }
  const parent = nodePath.dirname(root);
  // git stops before it enters the parent: a `.git` above the root is never found.
  if (parent !== root) env.GIT_CEILING_DIRECTORIES = parent;
  return env;
}

async function runOnce(
  argv: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
  exec: GitExec,
  options: RunGitOptions,
): Promise<GitOutcome> {
  // Submodule naming (merge, rebase, ...) is not needed by any host tool: refuse rather than half-neutralize.
  if (gitToplevelArgs(argv) !== null) return { ok: false, error: 'git refused: command not supported by host tools' };
  let entries: GitConfigEntry[] | null = null;
  const scan = gitScanArgs(argv);
  if (scan) {
    const scanEnv = neutralGitEnv(env);
    let scoped = true;
    let r = await exec(scan.scoped, { cwd: root, env: scanEnv, maxBuffer: 8 * 1024 * 1024 });
    if (r.code !== 0) {
      scoped = false;
      r = await exec(scan.plain, { cwd: root, env: scanEnv, maxBuffer: 8 * 1024 * 1024 });
    }
    if (r.code !== 0) return { ok: false, error: `git configuration scan failed: ${r.stderr.trim() || `exit ${r.code}`}` };
    entries = parseGitConfigList(r.stdout, scoped);
  }
  const call = neutralGitCall(argv, entries, env, { cwd: root });
  if ('refused' in call) return { ok: false, error: call.refused };
  const callEnv = options.extraEnv ? { ...call.env, ...options.extraEnv } : call.env;
  const r = await exec(call.args, { cwd: root, env: callEnv, ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}) });
  if (r.code !== 0 && !(options.allowExitOne && r.code === 1)) {
    return { ok: false, error: r.stderr.trim() || `git exited ${r.code}` };
  }
  return { ok: true, stdout: r.stdout };
}

export async function runNeutralGit(
  argv: readonly string[],
  root: string,
  ctx: GitRunContext,
  options: RunGitOptions = {},
): Promise<GitOutcome> {
  // Before anything runs: the worker clone is the slot account's, never the maintainer's git.
  if (ctx.fenceMechanism === 'windows-account') return { ok: false, error: GIT_REFUSED_WORKER_ACCOUNT };
  const exec = ctx.exec ?? defaultGitExec;
  const realRoot = realOrNull(root);
  if (realRoot === null) return { ok: false, error: 'git refused: the mission root does not exist' };
  const env = discoveryEnv(ctx.env ?? process.env, realRoot);
  // The checkout git finds must be the root itself, not one that encloses it.
  const top = await runOnce(['rev-parse', '--show-toplevel'], realRoot, env, exec, {});
  if (!top.ok) return { ok: false, error: `git refused: the mission root is not the top of a git checkout (${top.error})` };
  const reported = realOrNull(top.stdout.trim());
  if (reported === null || !samePath(reported, realRoot)) {
    return { ok: false, error: 'git refused: the mission root is not the top of its git checkout' };
  }
  // Bind repository metadata: a `.git` file can name another checkout's gitdir
  // while still reporting this directory as the toplevel.
  const absGit = await runOnce(['rev-parse', '--absolute-git-dir'], realRoot, env, exec, {});
  if (!absGit.ok) {
    return { ok: false, error: `git refused: git_dir_outside_root (absolute-git-dir unreadable: ${absGit.error})` };
  }
  const sourceGit = await sourceCommonDir(ctx, exec);
  const gitDir = resolveReported(absGit.stdout, realRoot);
  if (gitDir === null || !gitMetaAllowed(gitDir, realRoot, ctx, sourceGit)) {
    return { ok: false, error: 'git refused: git_dir_outside_root (absolute-git-dir resolves outside the mission root)' };
  }
  const common = await runOnce(['rev-parse', '--git-common-dir'], realRoot, env, exec, {});
  if (!common.ok) {
    return { ok: false, error: `git refused: git_dir_outside_root (git-common-dir unreadable: ${common.error})` };
  }
  const commonDir = resolveReported(common.stdout, realRoot);
  if (commonDir === null || !gitMetaAllowed(commonDir, realRoot, ctx, sourceGit)) {
    return { ok: false, error: 'git refused: git_dir_outside_root (git-common-dir resolves outside the mission root)' };
  }
  return runOnce(argv, realRoot, env, exec, options);
}
