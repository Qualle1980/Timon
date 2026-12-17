/**
 * A new project whose repository has a GitHub remote lands its jobs through
 * pull requests from the start: on creation, the daemon writes the same
 * integration setting a person would write by hand (`project-integration.ts`),
 * `mode: "pr"`, the remote's push URL as `remote_url`, and the account `gh`
 * signs in as. Without it, every new project would merge locally and the
 * plan's draft pull request (`plan-pr.ts`) would never open.
 *
 * Only on creation, never for a project that already has a setting: a
 * setting the caller sent, or one written meanwhile, always wins. Nothing is
 * pushed and nothing is written to the forge: one read of the signed-in
 * account (`gh api user`), with a short timeout because a person waits on the
 * answer. When that read fails (no network, not signed in, no `gh`), the
 * project keeps merging locally and the caller gets a warning; creating the
 * project never fails because of it.
 */
import { forgeEndpointOf } from './forge-network-url.js';
import { checkRemoteUrl } from './git-remote-url.js';
import { githubRepoFromUrl } from './host/forge.js';
import { ghLogin, type GhLoginOutcome } from './host/gh.js';
import { getHost } from './host/index.js';
import type { ExecResult } from './host/types.js';
import {
  checkProjectIntegration, DEFAULT_PROJECT_INTEGRATION, ProjectIntegrationPatchSchema, ProjectIntegrationSchema,
  readProjectIntegration, updateProjectIntegration, type ProjectIntegration, type ProjectIntegrationPatch,
} from './project-integration.js';
import { isPlausibleGitRef } from './task-git.js';

/** A person waits on the creation: gh gets this long to name the account. */
export const AUTO_PR_LOGIN_TIMEOUT_MS = 5_000;
const GIT_TIMEOUT_MS = 5_000;

/** Hosts that are GitHub itself (`ssh.github.com`: GitHub's SSH over port 443). */
const GITHUB_HOSTS = new Set(['github.com', 'ssh.github.com']);

export type ProjectIntegrationWarning = {
  field: 'integration';
  code: 'pr_mode_sign_in_missing' | 'pr_mode_not_enabled';
  message: string;
};

export type AutoPrDeps = {
  /** Stands in for `gh api user` in tests. */
  login?: () => Promise<GhLoginOutcome>;
  /** Stands in for the daemon's git (`git -C <cwd> …`) in tests. */
  git?: (cwd: string, args: string[]) => Promise<ExecResult>;
};

export type AutoPrOutcome =
  | { kind: 'enabled'; integration: ProjectIntegration }
  | { kind: 'skipped' }
  | { kind: 'warning'; warning: ProjectIntegrationWarning };

async function hostGit(cwd: string, args: string[]): Promise<ExecResult> {
  return getHost().execAsync('git', ['-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS, windowsHide: true });
}

/** Whether `url` points at a repository on github.com itself (not another
 *  forge, not an SSH alias whose real host Timon cannot tell). */
export function isGithubComUrl(url: string): boolean {
  if (!checkRemoteUrl(url).ok || !githubRepoFromUrl(url)) return false;
  const endpoint = forgeEndpointOf(url);
  return endpoint !== null && GITHUB_HOSTS.has(endpoint.host);
}

type Runner = (args: string[]) => Promise<ExecResult | null>;

/** Answer of git on success, trimmed; null on any failure. */
async function read(run: Runner, args: string[]): Promise<string | null> {
  const r = await run(args);
  return r && r.code === 0 && !r.timedOut ? r.stdout.trim() : null;
}

/** The remote the pull requests go through: `origin` when it pushes to
 *  github.com, else the first remote that does. Its push URL as git really
 *  sends to it, the one `pr-open.ts` compares with `remote_url`. */
async function githubRemote(run: Runner): Promise<{ remote: string; url: string } | null> {
  const names = ((await read(run, ['remote'])) ?? '').split('\n').map((n) => n.trim()).filter(Boolean);
  const ordered = names.includes('origin') ? ['origin', ...names.filter((n) => n !== 'origin')] : names;
  for (const remote of ordered) {
    if (!isPlausibleGitRef(remote)) continue;
    const urls = ((await read(run, ['remote', 'get-url', '--push', '--all', '--', remote])) ?? '')
      .split('\n').map((l) => l.trim()).filter(Boolean);
    // Several push URLs: no single repository to open the pull request on.
    if (urls.length === 1 && isGithubComUrl(urls[0]!)) return { remote, url: urls[0]! };
  }
  return null;
}

/**
 * The GitHub repository (`owner/name`) of the git folder `cwd` and the remote it was found through, or null
 * when the folder is not a git repository or has no github.com remote. Reads only; never throws.
 */
export async function githubRemoteOf(
  cwd: string, git: (cwd: string, args: string[]) => Promise<ExecResult> = hostGit,
): Promise<{ remote: string; url: string; repo: string } | null> {
  const run: Runner = async (args) => {
    try { return await git(cwd, args); } catch { return null; }
  };
  if ((await read(run, ['rev-parse', '--is-inside-work-tree'])) !== 'true') return null;
  const found = await githubRemote(run);
  const repo = found ? githubRepoFromUrl(found.url) : null;
  return found && repo ? { ...found, repo } : null;
}

/** The branch the pull requests target: the remote's default branch as the
 *  clone recorded it, else the branch checked out, else the default `main`. */
async function targetBranch(run: Runner, remote: string): Promise<string> {
  const remoteHead = await read(run, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`]);
  const prefix = `${remote}/`;
  if (remoteHead?.startsWith(prefix)) {
    const branch = remoteHead.slice(prefix.length);
    if (branch && isPlausibleGitRef(branch)) return branch;
  }
  const head = await read(run, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (head && isPlausibleGitRef(head)) return head;
  return DEFAULT_PROJECT_INTEGRATION.target;
}

function warning(code: ProjectIntegrationWarning['code'], message: string): AutoPrOutcome {
  return { kind: 'warning', warning: { field: 'integration', code, message } };
}

/**
 * Turns pull-request mode on for the just-created project `slug` when its
 * folder is a git repository with a github.com remote and gh names the
 * signed-in account. Never throws.
 */
export async function enablePrModeOnCreate(slug: string, cwd: string | null | undefined, deps: AutoPrDeps = {}): Promise<AutoPrOutcome> {
  try {
    if (!cwd) return { kind: 'skipped' };
    if (readProjectIntegration(slug).configured) return { kind: 'skipped' };
    const git = deps.git ?? hostGit;
    const run: Runner = async (args) => {
      try { return await git(cwd, args); } catch { return null; }
    };
    if ((await read(run, ['rev-parse', '--is-inside-work-tree'])) !== 'true') return { kind: 'skipped' };
    const found = await githubRemote(run);
    if (!found) return { kind: 'skipped' };
    const target = await targetBranch(run, found.remote);

    let login: GhLoginOutcome;
    try {
      login = await (deps.login ?? (() => ghLogin(null, undefined, AUTO_PR_LOGIN_TIMEOUT_MS)))();
    } catch {
      login = { ok: false, code: 'gh_failed', reason: 'gh could not be run' };
    }
    if (!login.ok) {
      return warning('pr_mode_sign_in_missing', `pull request mode not turned on: GitHub sign-in missing (${login.reason})`);
    }

    // Written meanwhile (a person's PUT during the gh call): theirs wins.
    if (readProjectIntegration(slug).configured) return { kind: 'skipped' };
    const integration = updateProjectIntegration(slug, {
      mode: 'pr', remote: found.remote, target, remote_url: found.url, account: login.login,
    });
    return { kind: 'enabled', integration };
  } catch (err) {
    return warning('pr_mode_not_enabled', `pull request mode not turned on: ${(err as Error).message}`);
  }
}

export class IntegrationOnCreateError extends Error {
  constructor(readonly code: 'invalid' | 'person_required', message: string) {
    super(message);
    this.name = 'IntegrationOnCreateError';
  }
}

/**
 * The `integration` a creation request carries, checked BEFORE the project
 * is written so a refused setting leaves no project behind: `undefined` lets
 * the daemon decide (`enablePrModeOnCreate`), `null` keeps the local merge,
 * an object is the caller's own setting, held to the rules of
 * `PUT /api/projects/:slug/integration` (letting Timon resolve a
 * contributor's conflict is a person's choice there too).
 */
export function integrationOnCreate(raw: unknown, person: boolean): { kind: 'auto' } | { kind: 'local' } | { kind: 'given'; patch: ProjectIntegrationPatch } {
  if (raw === undefined) return { kind: 'auto' };
  if (raw === null) return { kind: 'local' };
  const patch = ProjectIntegrationPatchSchema.safeParse(raw);
  if (!patch.success) {
    throw new IntegrationOnCreateError('invalid', `integration: ${patch.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ')}`);
  }
  const merged = ProjectIntegrationSchema.safeParse({ ...DEFAULT_PROJECT_INTEGRATION, ...patch.data });
  if (!merged.success) {
    throw new IntegrationOnCreateError('invalid', `integration: ${merged.error.issues.map((i) => i.message).join('; ')}`);
  }
  try { checkProjectIntegration(merged.data); } catch (err) {
    throw new IntegrationOnCreateError('invalid', `integration: ${(err as Error).message}`);
  }
  if (!person && merged.data.contributor_conflicts === 'resolve') {
    throw new IntegrationOnCreateError('person_required', 'only a signed-in person lets Timon resolve a contributor\'s conflict');
  }
  return { kind: 'given', patch: patch.data };
}
