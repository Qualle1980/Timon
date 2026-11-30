/**
 * Compare-and-swap landing of a staged result onto the base branch (P16 §2.5, P16d-5).
 *
 * Objects come from Timon's staging repository (`refs/timon/staging/<missionId>`).
 * When the base branch is not checked out anywhere, the ref moves with
 * `update-ref` (CAS on the expected base SHA). When it is checked out in the
 * main copy or a linked worktree, a dirty tree refuses the land; a clean one
 * fast-forwards with `merge --ff-only` in that copy so HEAD, index and files
 * stay in sync. Every git call uses the daemon's neutral `-c` and environment.
 * Not wired yet: the landing pump uses it from Teil B on.
 */
import { execFile } from 'node:child_process';
import { fixedGitConfig, neutralGitEnv } from './git-neutral.js';

export type LandMode = 'local' | 'remote';

export type LandResult =
  | { ok: true; landedSha: string; worktreeUpdated: boolean; note: string | null }
  | {
    ok: false;
    code: 'base_moved' | 'ref_failed' | 'publish_failed' | 'staging_missing' | 'checkout_dirty';
    reason: string;
    retry: 'resubmit' | 'again';
  };

export async function landStaged(o: {
  repo: string;
  stagingRepo: string;
  stagingRef: string;
  baseBranch: string;
  baseSha: string;
  resultSha: string;
  mode: LandMode;
  publish?: (branch: string, sha: string) => Promise<{ ok: boolean; reason?: string }>;
}): Promise<LandResult> {
  const baseRef = `refs/heads/${o.baseBranch}`;

  const current = await revParse(o.repo, baseRef);
  if (current === o.resultSha) {
    return finishOk(o, false);
  }

  const stagingSha = await stagingRev(o.stagingRepo, o.stagingRef);
  if (!stagingSha) {
    return { ok: false, code: 'staging_missing', reason: 'staging ref is missing', retry: 'resubmit' };
  }
  if (stagingSha !== o.resultSha) {
    return { ok: false, code: 'staging_missing', reason: 'staging ref does not hold the result SHA', retry: 'resubmit' };
  }

  const fetch = await landGit(
    ['fetch', o.stagingRepo, o.stagingRef],
    o.repo,
    ['protocol.file.allow=always'],
  );
  if (fetch.code !== 0) {
    return { ok: false, code: 'staging_missing', reason: firstLine(fetch.stderr) || 'fetch from staging failed', retry: 'resubmit' };
  }

  const checkout = await findBaseCheckout(o.repo, o.baseBranch);
  // Unknown whether the base is checked out: update-ref could move a checked-out branch under its files.
  if (checkout === undefined) {
    return { ok: false, code: 'ref_failed', reason: 'cannot list the worktrees of the repository', retry: 'again' };
  }
  if (checkout) {
    const dirty = await landGit(['status', '--porcelain', '--untracked-files=no'], checkout);
    if (dirty.code !== 0) {
      return { ok: false, code: 'ref_failed', reason: firstLine(dirty.stderr) || 'status failed', retry: 'again' };
    }
    if (dirty.stdout.trim() !== '') {
      return {
        ok: false,
        code: 'checkout_dirty',
        reason: `the checkout of ${o.baseBranch} has uncommitted changes`,
        retry: 'again',
      };
    }
    const head = await revParse(checkout, 'HEAD');
    if (head !== o.baseSha) {
      return { ok: false, code: 'base_moved', reason: 'base branch moved', retry: 'resubmit' };
    }
    const merge = await landGit(['merge', '--ff-only', o.resultSha], checkout);
    if (merge.code !== 0) {
      const after = await revParse(o.repo, baseRef);
      if (after !== o.baseSha && after !== o.resultSha) {
        return { ok: false, code: 'ref_failed', reason: firstLine(merge.stderr) || 'merge failed', retry: 'again' };
      }
      return { ok: false, code: 'base_moved', reason: firstLine(merge.stderr) || 'base branch moved', retry: 'resubmit' };
    }
    return finishOk(o, true);
  }

  const update = await landGit(['update-ref', baseRef, o.resultSha, o.baseSha], o.repo);
  if (update.code !== 0) {
    const after = await revParse(o.repo, baseRef);
    if (after === o.resultSha) {
      return finishOk(o, false);
    }
    return { ok: false, code: 'base_moved', reason: firstLine(update.stderr) || 'base branch moved', retry: 'resubmit' };
  }
  return finishOk(o, false);
}

async function finishOk(
  o: {
    mode: LandMode;
    baseBranch: string;
    resultSha: string;
    publish?: (branch: string, sha: string) => Promise<{ ok: boolean; reason?: string }>;
  },
  worktreeUpdated: boolean,
): Promise<LandResult> {
  if (o.mode === 'remote') {
    if (!o.publish) {
      return { ok: false, code: 'publish_failed', reason: 'publish callback missing', retry: 'again' };
    }
    const published = await o.publish(o.baseBranch, o.resultSha);
    if (!published.ok) {
      return {
        ok: false,
        code: 'publish_failed',
        reason: published.reason ?? 'publish failed',
        retry: 'again',
      };
    }
  }
  return { ok: true, landedSha: o.resultSha, worktreeUpdated, note: null };
}

type GitResult = { code: number; stdout: string; stderr: string };

function spawnGit(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((done) => {
    execFile('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0;
      done({ code, stdout: stdout ?? '', stderr: (stderr ?? '') || (error ? error.message : '') });
    });
  });
}

function landGit(args: string[], cwd: string, extraConfig: string[] = []): Promise<GitResult> {
  const config = [...fixedGitConfig(), ...extraConfig];
  return spawnGit(
    ['--no-pager', ...config.flatMap((pair) => ['-c', pair]), ...args],
    cwd,
    neutralGitEnv(process.env),
  );
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/)[0]?.slice(0, 300) ?? '';
}

async function revParse(cwd: string, rev: string): Promise<string | null> {
  const r = await landGit(['rev-parse', '--verify', '-q', rev], cwd);
  return r.code === 0 ? r.stdout.trim() : null;
}

async function stagingRev(stagingRepo: string, ref: string): Promise<string | null> {
  const r = await landGit(['--git-dir', stagingRepo, 'rev-parse', '--verify', '-q', ref], stagingRepo);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * Path of the worktree (main copy or linked) that has `baseBranch` checked out,
 * null when the branch is not checked out anywhere, undefined when the list cannot be read.
 */
async function findBaseCheckout(repo: string, baseBranch: string): Promise<string | null | undefined> {
  const list = await landGit(['worktree', 'list', '--porcelain'], repo);
  if (list.code !== 0) return undefined;
  const want = `refs/heads/${baseBranch}`;
  let path: string | null = null;
  let branch: string | null = null;
  const consider = (): string | null => {
    if (path && branch === want) return path;
    return null;
  };
  for (const line of list.stdout.split(/\r?\n/)) {
    if (line === '') {
      const hit = consider();
      if (hit) return hit;
      path = null;
      branch = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      path = line.slice('worktree '.length);
      branch = null;
    } else if (line.startsWith('branch ')) {
      branch = line.slice('branch '.length);
    } else if (line === 'detached') {
      branch = null;
    }
  }
  return consider();
}
