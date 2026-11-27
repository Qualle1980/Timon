/**
 * P11 S4: read-only git host tools — git_status, git_log, git_diff.
 *
 * Every git invocation goes through `runNeutralGit` (git-run.ts: config scan,
 * then `neutralGitCall`; fixed argv from typed options only; mission root as
 * cwd). No user-supplied raw git args.
 */
import { z } from 'zod';
import type { ResolvedTarget, ToolDefinition } from '../types.js';
import { runNeutralGit, type GitExec, type GitExecResult, type GitRunContext } from './git-run.js';

export type { GitExec, GitExecResult };

const MAX_LOG_ENTRIES = 200;
const MAX_DIFF_BYTES = 512 * 1024;

/** Kept as the S4 name; the runner (config scan + neutralGitCall) lives in git-run.ts. */
export type GitReadContext = GitRunContext;

function requireRoot(target: ResolvedTarget): string {
  if (!target.root) throw new Error('git tool: mission root is required');
  return target.root;
}

// ---------------------------------------------------------------------------
// git_status

const gitStatusInput = z.strictObject({
  path: z.string().min(1).optional(),
});
export type GitStatusInput = z.output<typeof gitStatusInput>;

export type GitStatusOutput =
  | { readonly ok: true; readonly porcelain: string }
  | { readonly ok: false; readonly error: string };

export const gitStatusTool: ToolDefinition<typeof gitStatusInput> = {
  name: 'git_status',
  version: 1,
  description: 'Read-only git status (--porcelain) for the mission worktree.',
  input: gitStatusInput,
  effect: 'git_read',
  class: 'SAFE',
  target: (input) => (input.path ? { paths: [input.path] } : {}),
};

export async function gitStatusEffect(
  target: ResolvedTarget,
  input: GitStatusInput,
  ctx: GitReadContext = {},
): Promise<GitStatusOutput> {
  const root = requireRoot(target);
  // Fixed argv only — never interpolate user strings into free-form git args.
  const argv = input.path
    ? (['status', '--porcelain=v1', '-u', '--', input.path] as const)
    : (['status', '--porcelain=v1', '-u'] as const);
  const r = await runNeutralGit(argv, root, ctx);
  if (!r.ok) return r;
  return { ok: true, porcelain: r.stdout };
}

// ---------------------------------------------------------------------------
// git_log

const gitLogInput = z.strictObject({
  path: z.string().min(1).optional(),
  maxCount: z.number().int().min(1).max(MAX_LOG_ENTRIES).optional(),
});
export type GitLogInput = z.output<typeof gitLogInput>;

export interface GitLogEntry {
  readonly hash: string;
  readonly subject: string;
}

export type GitLogOutput =
  | { readonly ok: true; readonly entries: GitLogEntry[] }
  | { readonly ok: false; readonly error: string };

export const gitLogTool: ToolDefinition<typeof gitLogInput> = {
  name: 'git_log',
  version: 1,
  description: 'Read-only git log (max 200 commits) for the mission worktree.',
  input: gitLogInput,
  effect: 'git_read',
  class: 'SAFE',
  target: (input) => (input.path ? { paths: [input.path] } : {}),
};

const LOG_FORMAT = '%H%x09%s';

export async function gitLogEffect(
  target: ResolvedTarget,
  input: GitLogInput,
  ctx: GitReadContext = {},
): Promise<GitLogOutput> {
  const root = requireRoot(target);
  const maxCount = input.maxCount ?? MAX_LOG_ENTRIES;
  const argv = input.path
    ? (['log', `--max-count=${maxCount}`, `--format=${LOG_FORMAT}`, '--', input.path] as const)
    : (['log', `--max-count=${maxCount}`, `--format=${LOG_FORMAT}`] as const);
  const r = await runNeutralGit(argv, root, ctx);
  if (!r.ok) return r;
  const entries: GitLogEntry[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0) {
      entries.push({ hash: line, subject: '' });
    } else {
      entries.push({ hash: line.slice(0, tab), subject: line.slice(tab + 1) });
    }
    if (entries.length >= MAX_LOG_ENTRIES) break;
  }
  return { ok: true, entries };
}

// ---------------------------------------------------------------------------
// git_diff

const gitDiffInput = z.strictObject({
  scope: z.enum(['staged', 'worktree']),
  paths: z.array(z.string().min(1)).optional(),
});
export type GitDiffInput = z.output<typeof gitDiffInput>;

export type GitDiffOutput =
  | { readonly ok: true; readonly diff: string; readonly truncated: boolean }
  | { readonly ok: false; readonly error: string };

export const gitDiffTool: ToolDefinition<typeof gitDiffInput> = {
  name: 'git_diff',
  version: 1,
  description: 'Read-only git diff (staged or worktree, max 512 KiB) for the mission worktree.',
  input: gitDiffInput,
  effect: 'git_read',
  class: 'SAFE',
  target: (input) => (input.paths && input.paths.length > 0 ? { paths: input.paths } : {}),
};

export async function gitDiffEffect(
  target: ResolvedTarget,
  input: GitDiffInput,
  ctx: GitReadContext = {},
): Promise<GitDiffOutput> {
  const root = requireRoot(target);
  const base = input.scope === 'staged'
    ? (['diff', '--cached'] as const)
    : (['diff'] as const);
  const argv = input.paths && input.paths.length > 0
    ? [...base, '--', ...input.paths]
    : [...base];
  // Diff exits 1 when there are changes; buffer above the return cap so we can truncate.
  const r = await runNeutralGit(argv, root, ctx, {
    maxBuffer: Math.max(2 * 1024 * 1024, MAX_DIFF_BYTES * 4),
    allowExitOne: true,
  });
  if (!r.ok) return r;
  const raw = r.stdout;
  if (Buffer.byteLength(raw, 'utf8') > MAX_DIFF_BYTES) {
    // Truncate on UTF-8 byte boundary.
    const buf = Buffer.from(raw, 'utf8').subarray(0, MAX_DIFF_BYTES);
    return { ok: true, diff: buf.toString('utf8'), truncated: true };
  }
  return { ok: true, diff: raw, truncated: false };
}
