/**
 * Push and delete-branch refuse `main`, `master`, and the target remote's
 * default branch, including refspec and upstream forms. Existing merge-gate
 * code is untouched: this only gates the HTTP routes.
 *
 * Decision helpers are async: default-branch lookup may call `ls-remote` and
 * must not block the daemon event loop with `execFileSync`.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 5_000;
const GIT_NET_TIMEOUT_MS = 20_000;

export type ProtectedBranchDecision =
  | { refuse: false; target: string }
  | { refuse: true; reason: 'protected' | 'undetermined'; target: string | null };

type GitResult = { ok: boolean; out: string };

type RemoteDefault =
  | { status: 'ok'; name: string }
  | { status: 'empty' }
  | { status: 'failed' };

const PLAIN_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const REFS_HEADS = /^refs\/heads\/([A-Za-z0-9][A-Za-z0-9._/-]*)$/i;

async function git(
  cwd: string, args: string[], timeout = GIT_TIMEOUT_MS, env: NodeJS.ProcessEnv = process.env,
): Promise<GitResult> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    });
    return { ok: true, out: stdout.trim() };
  } catch {
    return { ok: false, out: '' };
  }
}

/**
 * Only a plain branch name, or exactly `refs/heads/<name>`, may become a push
 * or delete target. Surrounding spaces, a leading `+`, a `:`, or
 * `refs/remotes/...` are never reinterpreted into a local branch to push.
 */
export function plainBranchName(raw: string): string | null {
  const heads = REFS_HEADS.exec(raw);
  if (heads?.[1]) {
    return PLAIN_BRANCH.test(heads[1]) && !/^refs\//i.test(heads[1]) ? heads[1] : null;
  }
  // `refs/remotes/...` and other refs forms are never plain names.
  if (/^refs\//i.test(raw)) return null;
  if (PLAIN_BRANCH.test(raw)) return raw;
  return null;
}

/**
 * Destination short name for a protection check on a non-plain form, or null
 * when none can be read. Never used as the push/delete target.
 */
export function destinationHintFromRef(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith('+')) value = value.slice(1).trim();
  const colon = value.indexOf(':');
  if (colon >= 0) value = value.slice(colon + 1).trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  if (lower.startsWith('refs/heads/')) value = value.slice('refs/heads/'.length);
  else if (lower.startsWith('refs/remotes/')) {
    const parts = value.split('/');
    value = parts.length >= 4 ? parts.slice(3).join('/') : parts[parts.length - 1] ?? '';
  }
  value = value.trim();
  if (!value || value === 'HEAD' || value.includes(':') || value.includes('\\') || value.includes('..')) {
    return null;
  }
  return value;
}

export function isProtectedBranchName(name: string, ...defaultBranches: Array<string | null>): boolean {
  const normalised = name.trim().toLowerCase();
  if (!normalised) return true;
  if (normalised === 'main' || normalised === 'master') return true;
  return defaultBranches.some((branch) => branch !== null && normalised === branch.trim().toLowerCase());
}

/** Default branch as the last fetch or clone left it here, or null. */
async function localDefaultBranch(cwd: string, remote: string): Promise<string | null> {
  const local = await git(cwd, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`]);
  // A remote name may hold a slash itself: strip it whole, never at the first slash.
  const prefix = `refs/remotes/${remote}/`;
  return local.ok && local.out.startsWith(prefix) ? local.out.slice(prefix.length) : null;
}

/**
 * Default branch of one remote, asked at the remote: the local symref is not
 * updated by a fetch and anyone who can write the repository can plant one.
 * A failed answer is `failed` (undetermined for push); an answer without a
 * HEAD is an empty remote (`empty`).
 */
export async function remoteDefaultBranch(
  cwd: string, remote: string, env: NodeJS.ProcessEnv = process.env,
): Promise<RemoteDefault> {
  const ls = await git(cwd, ['ls-remote', '--symref', '--', remote, 'HEAD'], GIT_NET_TIMEOUT_MS, env);
  if (!ls.ok) return { status: 'failed' };
  const match = /^ref:\s+refs\/heads\/(\S+)/m.exec(ls.out);
  if (match?.[1]) return { status: 'ok', name: match[1] };
  return { status: 'empty' };
}

/**
 * Where a push to the remote goes: its push addresses, which may differ from the
 * one it fetches from. The remote's own name while both are the same.
 */
async function pushAddresses(cwd: string, remote: string): Promise<string[]> {
  const [fetches, pushes] = await Promise.all([
    git(cwd, ['remote', 'get-url', '--all', '--', remote]),
    git(cwd, ['remote', 'get-url', '--push', '--all', '--', remote]),
  ]);
  if (pushes.ok && fetches.ok && pushes.out === fetches.out && !pushes.out.includes('\n')) return [remote];
  const urls = pushes.ok ? pushes.out.split('\n').map((url) => url.trim()).filter(Boolean) : [];
  return urls.length > 0 ? [...new Set(urls)] : [remote];
}

/** Name of the remote that exists only in the environment of one `ls-remote`. */
const PROBE_REMOTE = 'timon-push-probe';
/** Settings of a remote that decide how it is reached. */
const REACH_SETTINGS = ['proxy', 'proxyAuthMethod', 'uploadpack'] as const;

/**
 * Environment in which `PROBE_REMOTE` is one push address of the remote, reached
 * as the remote is. `get-url` has applied the rewrite rules already and a push
 * applies them once: the address is its own longest match, so it stays as it is.
 */
async function probeEnv(cwd: string, remote: string, address: string): Promise<NodeJS.ProcessEnv> {
  const entries: Array<[string, string]> = [
    [`remote.${PROBE_REMOTE}.url`, address],
    [`url.${address}.insteadOf`, address],
  ];
  for (const name of REACH_SETTINGS) {
    const value = await git(cwd, ['config', '--get', `remote.${remote}.${name}`]);
    if (value.ok) entries.push([`remote.${PROBE_REMOTE}.${name}`, value.out]);
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  entries.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${first + i}`] = key;
    env[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  env.GIT_CONFIG_COUNT = String(first + entries.length);
  return env;
}

async function pushDefaultBranches(cwd: string, remote: string): Promise<RemoteDefault[]> {
  return Promise.all((await pushAddresses(cwd, remote)).map(async (address) => (
    address === remote
      ? remoteDefaultBranch(cwd, remote)
      : remoteDefaultBranch(cwd, PROBE_REMOTE, await probeEnv(cwd, remote, address)))));
}

const defaultNames = (found: RemoteDefault[]): string[] => found.flatMap((d) => (d.status === 'ok' ? [d.name] : []));

async function listRemotes(cwd: string): Promise<string[]> {
  const listed = await git(cwd, ['remote']);
  if (!listed.ok) return [];
  return listed.out.split('\n').map((r) => r.trim()).filter(Boolean);
}

/**
 * Same remote selection as `push` in gitremote.ts: body `remote` when declared,
 * else the branch's tracked remote, else `origin`, else the first remote.
 * `push` does not honour `branch.<n>.pushRemote` or `push.default`.
 */
export async function resolvePushRemote(
  cwd: string,
  localBranch: string | null,
  bodyRemote?: string,
): Promise<string | null> {
  const remotes = await listRemotes(cwd);
  if (bodyRemote !== undefined) return remotes.includes(bodyRemote) ? bodyRemote : null;
  if (localBranch) {
    const tracked = await git(cwd, ['config', '--get', `branch.${localBranch}.remote`]);
    if (tracked.ok && tracked.out && remotes.includes(tracked.out)) return tracked.out;
  }
  if (remotes.includes('origin')) return 'origin';
  return remotes[0] ?? null;
}

async function upstreamMergeBranch(cwd: string, localBranch: string): Promise<string | null> {
  const merge = await git(cwd, ['config', '--get', `branch.${localBranch}.merge`]);
  if (!merge.ok || !merge.out) return null;
  return destinationHintFromRef(merge.out) ?? plainBranchName(merge.out);
}

/**
 * Decide whether a push target is allowed. `branchField` empty/undefined means
 * the current branch (and its upstream merge ref). Non-plain forms are never
 * reinterpreted into a local branch to push: a protected destination yields
 * `protected`, every other non-plain form yields `undetermined`.
 */
export async function decidePushTarget(
  cwd: string,
  branchField: string | undefined,
  opts: { remote?: string } = {},
): Promise<ProtectedBranchDecision> {
  let localName: string | null;
  let nonPlainDestination: string | null = null;

  if (branchField === undefined || branchField === '') {
    const current = await git(cwd, ['branch', '--show-current']);
    if (!current.ok || !current.out) return { refuse: true, reason: 'undetermined', target: null };
    localName = current.out;
  } else {
    localName = plainBranchName(branchField);
    if (!localName) {
      nonPlainDestination = destinationHintFromRef(branchField);
      if (!nonPlainDestination) return { refuse: true, reason: 'undetermined', target: null };
    }
  }

  const remote = await resolvePushRemote(cwd, localName, opts.remote);
  let defaults: string[] = [];
  let localDefault: string | null = null;
  if (remote) {
    localDefault = await localDefaultBranch(cwd, remote);
    const named = localName ?? nonPlainDestination;
    if (named && isProtectedBranchName(named, localDefault)) {
      return { refuse: true, reason: 'protected', target: named };
    }
    const found = await pushDefaultBranches(cwd, remote);
    defaults = defaultNames(found);
    if (named && isProtectedBranchName(named, ...defaults)) {
      return { refuse: true, reason: 'protected', target: named };
    }
    // One push address of a declared remote did not answer: its default cannot be known.
    if (found.some((d) => d.status === 'failed')) {
      return { refuse: true, reason: 'undetermined', target: localName };
    }
  } else if (opts.remote !== undefined) {
    // Body names a remote the repository does not declare: still refuse
    // main/master here; `push` answers "remote not found" for the rest.
    defaults = [];
  } else {
    return { refuse: true, reason: 'undetermined', target: localName };
  }

  if (nonPlainDestination) {
    if (isProtectedBranchName(nonPlainDestination, ...defaults, localDefault)) {
      return { refuse: true, reason: 'protected', target: nonPlainDestination };
    }
    return { refuse: true, reason: 'undetermined', target: nonPlainDestination };
  }

  if (!localName) return { refuse: true, reason: 'undetermined', target: null };

  if (isProtectedBranchName(localName, ...defaults, localDefault)) {
    return { refuse: true, reason: 'protected', target: localName };
  }

  // `push` uses `branch.<n>.merge` in the refspec when an upstream exists.
  // It does not read `pushRemote` or `push.default=upstream`. Another remote
  // than the tracked one gets the branch under its own name (`pushElsewhere`).
  const upstream = remote === await resolvePushRemote(cwd, localName) ? await upstreamMergeBranch(cwd, localName) : null;
  if (upstream && isProtectedBranchName(upstream, ...defaults, localDefault)) {
    return { refuse: true, reason: 'protected', target: upstream };
  }

  return { refuse: false, target: localName };
}

/**
 * Decide whether a delete-branch target is allowed (force included). Local only:
 * when no remote answers, still refuses main/master and any default known from
 * local remote HEADs; does not fail only because the machine is offline.
 */
export async function decideDeleteTarget(cwd: string, branchField: string): Promise<ProtectedBranchDecision> {
  const target = plainBranchName(branchField);
  if (!target) {
    const hint = destinationHintFromRef(branchField);
    if (hint && isProtectedBranchName(hint, null)) {
      return { refuse: true, reason: 'protected', target: hint };
    }
    return { refuse: true, reason: 'undetermined', target: hint };
  }

  if (isProtectedBranchName(target, null)) {
    return { refuse: true, reason: 'protected', target };
  }

  const remotes = await listRemotes(cwd);
  for (const remote of remotes) {
    // A remote that does not answer says nothing: the deletion is local.
    // Both ends count: the branch may be the default where it is fetched from.
    const [fetched, pushed] = await Promise.all([remoteDefaultBranch(cwd, remote), pushDefaultBranches(cwd, remote)]);
    const live = defaultNames([fetched, ...pushed]);
    if (isProtectedBranchName(target, ...live, await localDefaultBranch(cwd, remote))) {
      return { refuse: true, reason: 'protected', target };
    }
  }

  return { refuse: false, target };
}
