/**
 * P11 S6: git write tools — git_add, git_commit.
 *
 * Correction 9 of the plan: every git call goes through `runNeutralGit`
 * (git-run.ts: config scan, then `neutralGitCall`), so hooks, fsmonitor,
 * filters and signing programs a mission planted in its repository never run
 * as Timon. argv is fixed; the agent supplies only file names (git_add) and a
 * message (git_commit), never options.
 *
 * git_add stages explicitly named files only: the schema refuses options,
 * `.`/`..`, wildcards, `:(magic)` and directory spellings, classify blocks
 * the same forms through `pathspecs`, and the effect refuses a directory and
 * runs with GIT_LITERAL_PATHSPECS so no name is read as a pattern.
 *
 * git_commit has no ref in its input, so classify never sees the branch it
 * writes: the effect reads HEAD itself and refuses main/master, the mission's
 * protected branches and a detached HEAD. No push and no amend exist here.
 */
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { z } from 'zod';
import { isProtectedBranch } from '../classify.js';
import type { EffectContext, ToolEffectFn } from '../executor.js';
import { ToolEffectError, type ToolDefinition } from '../types.js';
import { runNeutralGit, type GitRunContext } from './git-run.js';

const MAX_FILES = 200;
const MAX_MESSAGE_CHARS = 5000;

/**
 * One named file, relative to the mission root: no leading `-` (option) or
 * `:` (magic), no wildcard or bracket, no `.`/`..` segment, no trailing
 * separator, no control character.
 */
const NAMED_FILE = /^(?![-:])(?!(?:.*[\\/])?\.{1,2}(?:[\\/]|$))[^*?[\]\u0000-\u001f]*[^*?[\]\u0000-\u001f\\/]$/;

// ---------------------------------------------------------------------------
// git_add

const gitAddInput = z.strictObject({
  files: z.array(z.string().min(1).max(1024).regex(NAMED_FILE)).min(1).max(MAX_FILES),
});
export type GitAddInput = z.output<typeof gitAddInput>;

export const gitAddTool: ToolDefinition<typeof gitAddInput> = {
  name: 'git_add',
  version: 1,
  description: 'Stage the named files (no directories, patterns or options) in the mission worktree.',
  input: gitAddInput,
  effect: 'git_write',
  class: 'ASK',
  // Paths for the path guard, pathspecs for the add-all BLOCK rule: both see every name.
  target: (input) => ({ paths: input.files, pathspecs: input.files }),
};

// ---------------------------------------------------------------------------
// git_commit

const gitCommitInput = z.strictObject({
  message: z.string().min(1).max(MAX_MESSAGE_CHARS).regex(/^[^\u0000]*$/),
});
export type GitCommitInput = z.output<typeof gitCommitInput>;

export const gitCommitTool: ToolDefinition<typeof gitCommitInput> = {
  name: 'git_commit',
  version: 1,
  description: 'Commit the staged changes on the current branch with this message. Refused on main, master, a protected branch or a detached HEAD.',
  input: gitCommitInput,
  effect: 'git_write',
  class: 'ASK',
  target: () => ({}),
};

// ---------------------------------------------------------------------------
// Effects

export interface GitWriteOptions extends GitRunContext {
  /** The mission's protected branches on top of main/master (the classify context's list). */
  readonly protectedBranches?: (missionId: string) => readonly string[];
  /** Per-mission git discovery flags (task worktree / source repo / TIMON_HOME). */
  readonly forMission?: (missionId: string) => Pick<GitRunContext, 'taskWorktree' | 'timonHome' | 'taskSourceRepo' | 'fenceMechanism'>;
}

const win = process.platform === 'win32';

function requireRoot(ctx: EffectContext, tool: string): string {
  if (!ctx.target.root) throw new Error(`${tool}: mission root is required`);
  return ctx.target.root;
}

function runCtx(ctx: EffectContext, opts: GitWriteOptions): GitRunContext {
  const extra = opts.forMission?.(ctx.missionId) ?? {};
  return {
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.exec ? { exec: opts.exec } : {}),
    ...(opts.taskWorktree ? { taskWorktree: true as const } : {}),
    ...(opts.timonHome ? { timonHome: opts.timonHome } : {}),
    ...(opts.taskSourceRepo ? { taskSourceRepo: opts.taskSourceRepo } : {}),
    ...(opts.fenceMechanism ? { fenceMechanism: opts.fenceMechanism } : {}),
    ...extra,
  };
}

async function gitAdd(ctx: EffectContext, opts: GitWriteOptions): Promise<{ staged: string[] }> {
  const root = requireRoot(ctx, 'git_add');
  const realRoot = fs.realpathSync.native(root);
  const rels: string[] = [];
  for (const resolved of ctx.target.paths) {
    let st: fs.Stats | null = null;
    try { st = fs.lstatSync(resolved); } catch { /* a deleted tracked file: staging its removal is fine */ }
    if (st?.isDirectory()) throw new Error('git_add: a directory would stage everything below it; name the files');
    const rel = nodePath.relative(realRoot, resolved);
    const relKey = win ? rel.toLowerCase() : rel;
    if (rel === '' || relKey.startsWith('..') || nodePath.isAbsolute(rel)) {
      throw new ToolEffectError('path_escape', 'git_add: a file resolves outside the mission root');
    }
    rels.push(rel.split(nodePath.sep).join('/'));
  }
  if (rels.length === 0) throw new Error('git_add: no files');
  const r = await runNeutralGit(['add', '--', ...rels], realRoot, runCtx(ctx, opts), { extraEnv: { GIT_LITERAL_PATHSPECS: '1' } });
  if (!r.ok) throw new Error(`git_add: ${r.error}`);
  return { staged: rels };
}

async function gitCommit(ctx: EffectContext, opts: GitWriteOptions): Promise<{ commit: string; branch: string }> {
  const root = requireRoot(ctx, 'git_commit');
  const input = ctx.input as GitCommitInput;
  const git = runCtx(ctx, opts);
  const head = await runNeutralGit(['symbolic-ref', '--quiet', 'HEAD'], root, git);
  if (!head.ok) throw new Error('git_commit: HEAD is detached or unreadable; commit only on a mission branch');
  const ref = head.stdout.trim();
  if (!ref.startsWith('refs/heads/')) throw new Error('git_commit: HEAD is not a local branch');
  const extra = opts.protectedBranches?.(ctx.missionId) ?? [];
  if (isProtectedBranch(ref, extra)) {
    throw new ToolEffectError('blocked', `git_commit: ${ref.slice('refs/heads/'.length)} is a protected branch`, 'block.protected_branch');
  }
  // `-m <message>` as two arguments: git takes the next one as the message even if it starts with `-`.
  const r = await runNeutralGit(['commit', '--quiet', '-m', input.message], root, git);
  if (!r.ok) throw new Error(`git_commit: ${r.error}`);
  const sha = await runNeutralGit(['rev-parse', '--verify', 'HEAD'], root, git);
  if (!sha.ok) throw new Error(`git_commit: committed, but HEAD could not be read: ${sha.error}`);
  return { commit: sha.stdout.trim(), branch: ref.slice('refs/heads/'.length) };
}

/** The effects for the executor's `deps.effects`, by tool name. */
export function createGitWriteEffects(opts: GitWriteOptions = {}): { git_add: ToolEffectFn; git_commit: ToolEffectFn } {
  return {
    git_add: (ctx) => gitAdd(ctx, opts),
    git_commit: (ctx) => gitCommit(ctx, opts),
  };
}
