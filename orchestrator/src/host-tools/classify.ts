/**
 * P11 host tools — classification (slice S1).
 *
 * `classify` turns an agent's request into an envelope and its effective
 * class, or a refusal. Order (each step can only refuse or tighten):
 *   1. schema: known (name, version), input parsed by the strict schema;
 *   2. hash: the agent's schema hash equals the registered one;
 *   3. path check: every target path resolves inside the mission root
 *      (injected hook; S2 builds the real guard). A throwing hook refuses;
 *   4. BLOCK rules: conversion mission, protected branch, add-all pathspecs,
 *      .git paths, credential files, Timon's own data folder (TIMON_HOME);
 *   5. delete is at least ASK;
 *   6. the registered class.
 * The effective class is the strictest of steps 4-6: no rule lowers a
 * registration and no registration lowers a rule. There is no bypass list.
 *
 * Pure: no db, no file system (the path hook aside). The executor (S5) calls
 * it before the card and again after approval, comparing envelope digests.
 */
import {
  type ClassifyContext, type ClassifyOutcome, type ResolvedTarget, type RuleId, type ToolCallEnvelope,
  type ToolClass, type ToolCallRequest, type ToolEffect, type ToolError, type RequestedTarget, isStricter,
} from './types.js';
import type { ToolRegistry } from './registry.js';

/** Bump whenever a rule below changes: it is part of every envelope digest, so old approvals lapse. */
export const CLASSIFY_RULE_VERSION = 'p11-classify-5';

/** Never written by a tool, whatever the mission's configuration adds. */
const ALWAYS_PROTECTED = ['main', 'master'] as const;

/** Effects that act on files and therefore must name every path they touch. */
const FILE_EFFECTS: ReadonlySet<ToolEffect> = new Set(['read', 'write', 'delete']);

const CREDENTIAL_NAMES: ReadonlySet<string> = new Set([
  '.env', '.npmrc', '.netrc', '_netrc', '.git-credentials', '.pypirc', '.pgpass', '.htpasswd',
  'credentials', 'credentials.json', 'secrets.json', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  // Agent CLIs' own sign-ins: Claude `.credentials.json`, Codex `auth.json`.
  '.credentials.json', 'auth.json',
]);
const CREDENTIAL_DIRS: ReadonlySet<string> = new Set([
  '.ssh', '.aws', '.gnupg', '.azure', '.kube', '.docker',
  // Agent CLI config dirs (Claude, Codex).
  '.claude', '.codex',
]);
const CREDENTIAL_EXTS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'] as const;

function fail(code: ToolError['code'], message: string, ruleId?: RuleId): ClassifyOutcome {
  return { ok: false, error: ruleId ? { code, message, ruleId } : { code, message } };
}

/** Path segments as Windows reads them: either separator, case-folded, trailing dots/spaces dropped. */
function segments(path: string): string[] {
  return path.split(/[\\/]+/).map((s) => s.toLowerCase().replace(/[. ]+$/, '')).filter((s) => s.length > 0);
}

function isGitDirPath(path: string): boolean {
  // `.git` itself, `.git.` / `.git ` (Win32 strips them), and the 8.3 alias `GIT~1`.
  return segments(path).some((s) => s === '.git' || /^git~\d+$/.test(s));
}

/** Separator- and (on Windows) case-folded form for prefix comparison. */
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
 * A resolved path inside Timon's own data folder: the daemon token, the vault
 * key, the database. Paths under WORKSPACE_DIR are agent working folders and
 * are not credentials. A flagged task worktree root below the home may read
 * its own files. A chat root under other TIMON_HOME subtrees (browser-profiles,
 * …) keeps nothing.
 */
function isTimonDataPath(path: string, data: ClassifyContext['timonData']): boolean {
  if (!data || !isInside(path, data.home)) return false;
  if (data.workspaceDir && isInside(path, data.workspaceDir)) return false;
  const root = data.realRoot;
  const taskRootBelowHome = data.taskWorktree === true
    && root !== null
    && isInside(root, data.home)
    && foldPath(root) !== foldPath(data.home);
  return !(taskRootBelowHome && isInside(path, root));
}

function isCredentialPath(path: string): boolean {
  const segs = segments(path);
  if (segs.some((s) => CREDENTIAL_DIRS.has(s))) return true;
  const base = segs[segs.length - 1];
  if (base === undefined) return false;
  return CREDENTIAL_NAMES.has(base) || base.startsWith('.env.') || CREDENTIAL_EXTS.some((e) => base.endsWith(e));
}

/** The branch a ref or refspec writes to, normalized: `+HEAD:refs/heads/Main` -> `main`. */
function destinationBranch(ref: string): string {
  let r = ref.trim();
  if (r.startsWith('+')) r = r.slice(1);
  const colon = r.lastIndexOf(':');
  if (colon >= 0) r = r.slice(colon + 1);
  r = r.replace(/^refs\/heads\//i, '').replace(/^refs\/remotes\/[^/]+\//i, '');
  return r.toLowerCase();
}

/**
 * True when a ref or refspec writes to main, master or a configured protected
 * branch (case-folded, `+`, `HEAD:` and `refs/heads/` stripped). Shared with
 * the effects that find their branch only at run time (git_commit reads HEAD).
 */
export function isProtectedBranch(ref: string, extra: readonly string[] = []): boolean {
  const target = destinationBranch(ref);
  return ALWAYS_PROTECTED.some((b) => b === target) || extra.some((b) => destinationBranch(b) === target);
}

/** A pathspec that can add more than the named file: options, `.`, wildcards, magic, empty. */
function isAddAllSpec(spec: string): boolean {
  const s = spec.trim().replace(/\\/g, '/');
  if (s === '' || s.startsWith('-') || s.startsWith(':')) return true;
  if (/[*?[\]]/.test(s)) return true;
  const noSlash = s.replace(/\/+$/, '');
  return noSlash === '.' || noSlash === '' || noSlash.endsWith('/.');
}

function blockRule(effect: ToolEffect, raw: RequestedTarget, resolved: ResolvedTarget, ctx: ClassifyContext): RuleId | null {
  // Same scope as conversionToolCardRefusal (users/conversion-mission.ts): no
  // shell, no file read or write, no git. Only Timon's own state may be read.
  if (ctx.conversionMission && effect !== 'status') return 'block.conversion_mission';
  if (resolved.refs.some((r) => isProtectedBranch(r, ctx.protectedBranches))) return 'block.protected_branch';
  if (resolved.pathspecs.some(isAddAllSpec)) return 'block.add_all';
  // Raw and resolved: a resolution may reveal (or hide) a `.git` segment.
  const allPaths = [...(raw.paths ?? []), ...resolved.paths, ...resolved.pathspecs];
  if (allPaths.some(isGitDirPath)) return 'block.git_dir';
  if (allPaths.some(isCredentialPath)) return 'block.credential_file';
  // Resolved paths only: they are real and absolute, the raw ones are relative to the root.
  if (resolved.paths.some((p) => isTimonDataPath(p, ctx.timonData))) return 'block.credential_file';
  return null;
}

export function classify(registry: ToolRegistry, request: ToolCallRequest, ctx: ClassifyContext): ClassifyOutcome {
  // 1. Schema.
  const tool = registry.get(request.tool, request.version);
  if (!tool) return fail('unknown_tool', `no host tool ${request.tool}@${request.version}`);
  const parsed = tool.input.safeParse(request.input);
  if (!parsed.success) {
    // Field paths and issue codes only: never echo the input's values.
    const where = parsed.error.issues.map((i) => `${i.path.join('.') || '(input)'}: ${i.code}`).join('; ');
    return fail('invalid_input', `${tool.name}@${tool.version}: ${where}`);
  }
  // 2. Hash.
  if (request.schemaHash !== tool.schemaHash) {
    return fail('schema_hash_mismatch', `${tool.name}@${tool.version}: schema changed since it was listed`);
  }
  // 3. Target and path check.
  let raw: RequestedTarget;
  try {
    raw = tool.target ? tool.target(parsed.data) : {};
  } catch {
    return fail('invalid_input', `${tool.name}@${tool.version}: target could not be read from the input`);
  }
  const rawPaths = raw.paths ?? [];
  if (FILE_EFFECTS.has(tool.effect) && rawPaths.length === 0) {
    return fail('invalid_input', `${tool.name}@${tool.version}: a file tool must name the paths it touches`);
  }
  const needsRoot = rawPaths.length > 0 || tool.effect === 'git_read' || tool.effect === 'git_write';
  if (needsRoot && ctx.root === null) return fail('no_worktree', `${tool.name} needs a mission worktree`);
  let resolvedPaths: readonly string[] = [];
  if (rawPaths.length > 0) {
    let check;
    try {
      check = ctx.checkPaths(rawPaths, ctx.root as string);
    } catch {
      return fail('path_escape', `${tool.name}: path check failed`);
    }
    if (!check.ok) return fail('path_escape', `${tool.name}: ${check.detail}`);
    if (check.resolved.length !== rawPaths.length) return fail('path_escape', `${tool.name}: path check resolved an incomplete list`);
    resolvedPaths = check.resolved;
  }
  const target: ResolvedTarget = {
    root: ctx.root,
    paths: [...resolvedPaths],
    refs: [...(raw.refs ?? [])],
    pathspecs: [...(raw.pathspecs ?? [])],
  };
  const envelope: ToolCallEnvelope = {
    missionId: request.missionId,
    ownerUserId: request.ownerUserId,
    callId: request.callId,
    tool: tool.name,
    version: tool.version,
    schemaHash: tool.schemaHash,
    input: parsed.data,
    effect: tool.effect,
    target,
    ruleVersion: CLASSIFY_RULE_VERSION,
  };
  // 4-6. Strictest wins; on a tie the earlier rule keeps the credit.
  const candidates: Array<[ToolClass, RuleId]> = [];
  const block = blockRule(tool.effect, raw, target, ctx);
  if (block) candidates.push(['BLOCK', block]);
  if (tool.effect === 'delete') candidates.push(['ASK', 'delete_needs_ask']);
  candidates.push([tool.class, 'registered']);
  let [cls, ruleId] = candidates[0]!;
  for (const [c, r] of candidates.slice(1)) if (isStricter(c, cls)) [cls, ruleId] = [c, r];
  return { ok: true, class: cls, ruleId, envelope };
}
