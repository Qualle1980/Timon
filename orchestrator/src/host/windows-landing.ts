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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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

  const moved = await moveBranchCas({ repo: o.repo, branch: o.baseBranch, oldSha: o.baseSha, newSha: o.resultSha });
  if (!moved.ok) return moved;
  return finishOk(o, moved.worktreeUpdated);
}

export type MergeInTempResult =
  | { ok: true; baseSha: string; mergeSha: string }
  | { ok: false; code: 'conflict' | 'git_failed'; reason: string; files?: string[] };

/**
 * Merges `branch` into the current tip of `base` with `--no-ff`, in a
 * temporary worktree on a detached HEAD: neither the base nor any checkout of
 * the person moves here (the caller moves the base after, by compare-and-swap
 * on `baseSha`). A conflict is aborted and named, never resolved. The
 * temporary worktree is removed on every path; the merge commit stays in the
 * repository's objects for the caller to land.
 */
export async function mergeBranchInTemp(o: {
  repo: string;
  base: string;
  branch: string;
  tempPath: string;
  message: string;
}): Promise<MergeInTempResult> {
  const baseSha = await revParse(o.repo, `refs/heads/${o.base}`);
  if (!baseSha) return { ok: false, code: 'git_failed', reason: `the base branch ${o.base} does not exist` };
  if (!(await revParse(o.repo, `refs/heads/${o.branch}`))) {
    return { ok: false, code: 'git_failed', reason: `the task branch ${o.branch} does not exist` };
  }
  // Leftovers of a run cut short would make `worktree add` refuse the path.
  await landGit(['worktree', 'remove', '--force', o.tempPath], o.repo);
  await landGit(['worktree', 'prune'], o.repo);
  const added = await landGit(['worktree', 'add', '-q', '--detach', o.tempPath, baseSha], o.repo);
  if (added.code !== 0) return { ok: false, code: 'git_failed', reason: firstLine(added.stderr) || 'the integration worktree could not be created' };
  try {
    // A repository with no identity of its own still gets a merge commit.
    const email = await landGit(['config', 'user.email'], o.tempPath);
    const identity = email.code === 0 && email.stdout.trim() !== '' ? [] : ['user.name=Timon', 'user.email=timon@localhost'];
    const merge = await landGit(['merge', '--no-ff', '--no-edit', '-m', o.message, `refs/heads/${o.branch}`], o.tempPath, identity);
    if (merge.code !== 0) {
      const unmerged = await landGit(['diff', '--name-only', '--diff-filter=U'], o.tempPath);
      const files = unmerged.stdout.split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
      await landGit(['merge', '--abort'], o.tempPath);
      if (files.length > 0) {
        return { ok: false, code: 'conflict', reason: `${o.branch} conflicts with ${o.base} in ${files.slice(0, 10).join(', ')}`, files };
      }
      return { ok: false, code: 'git_failed', reason: firstLine(merge.stderr) || firstLine(merge.stdout) || 'merge failed' };
    }
    const mergeSha = await revParse(o.tempPath, 'HEAD');
    if (!mergeSha) return { ok: false, code: 'git_failed', reason: 'the merge commit cannot be read' };
    return { ok: true, baseSha, mergeSha };
  } finally {
    await landGit(['worktree', 'remove', '--force', o.tempPath], o.repo);
    await landGit(['worktree', 'prune'], o.repo);
  }
}

export type MoveResult =
  | { ok: true; worktreeUpdated: boolean }
  | { ok: false; code: 'base_moved' | 'ref_failed' | 'checkout_dirty'; reason: string; retry: 'resubmit' | 'again' };

/**
 * Moves `branch` from `oldSha` to `newSha`, a descendant whose objects the
 * repository already holds. Not checked out anywhere: `update-ref` with the old
 * sha as compare-and-swap. Checked out in the main copy or a linked worktree: a
 * dirty tree refuses, a clean one fast-forwards there so HEAD, index and files
 * stay in sync.
 */
export async function moveBranchCas(o: { repo: string; branch: string; oldSha: string; newSha: string }): Promise<MoveResult> {
  const ref = `refs/heads/${o.branch}`;
  const checkout = await findBaseCheckout(o.repo, o.branch);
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
        reason: `the checkout of ${o.branch} has uncommitted changes`,
        retry: 'again',
      };
    }
    const head = await revParse(checkout, 'HEAD');
    if (head !== o.oldSha) {
      return { ok: false, code: 'base_moved', reason: 'base branch moved', retry: 'resubmit' };
    }
    const merge = await landGit(['merge', '--ff-only', o.newSha], checkout);
    if (merge.code !== 0) {
      const after = await revParse(o.repo, ref);
      if (after !== o.oldSha && after !== o.newSha) {
        return { ok: false, code: 'ref_failed', reason: firstLine(merge.stderr) || 'merge failed', retry: 'again' };
      }
      return { ok: false, code: 'base_moved', reason: firstLine(merge.stderr) || 'base branch moved', retry: 'resubmit' };
    }
    return { ok: true, worktreeUpdated: true };
  }

  const update = await landGit(['update-ref', ref, o.newSha, o.oldSha], o.repo);
  if (update.code !== 0) {
    if ((await revParse(o.repo, ref)) === o.newSha) return { ok: true, worktreeUpdated: false };
    return { ok: false, code: 'base_moved', reason: firstLine(update.stderr) || 'base branch moved', retry: 'resubmit' };
  }
  return { ok: true, worktreeUpdated: false };
}

/**
 * Puts a staged result of a fenced `code` task on its task branch, never on the
 * base: the branch goes through review, and only the General integrates it.
 *
 * The branch ref moves with a compare-and-swap on the value read just before
 * (created when missing). The review worktree holds the result on a detached
 * HEAD, so the branch is never checked out by Timon and a later landing can
 * move it again; a branch a person checked out elsewhere is left alone.
 */
export async function landStagedOnBranch(o: {
  repo: string;
  stagingRepo: string;
  stagingRef: string;
  branch: string;
  resultSha: string;
  /** Where the review reads the result: created, or moved to the result. */
  worktreePath: string;
}): Promise<LandResult> {
  const ref = `refs/heads/${o.branch}`;
  const current = await revParse(o.repo, ref);
  if (current !== o.resultSha) {
    const stagingSha = await stagingRev(o.stagingRepo, o.stagingRef);
    if (stagingSha !== o.resultSha) {
      return { ok: false, code: 'staging_missing', reason: stagingSha ? 'staging ref does not hold the result SHA' : 'staging ref is missing', retry: 'resubmit' };
    }
    const fetch = await landGit(['fetch', o.stagingRepo, o.stagingRef], o.repo, ['protocol.file.allow=always']);
    if (fetch.code !== 0) {
      return { ok: false, code: 'staging_missing', reason: firstLine(fetch.stderr) || 'fetch from staging failed', retry: 'resubmit' };
    }
    let checkout = await findBaseCheckout(o.repo, o.branch);
    if (checkout) {
      // Timon's own review worktree of this task may hold the branch (`worktree_create`
      // checked it out, live run 05/12/2026): a clean one lets go of it. A branch is
      // checked out in one worktree at most, so a second listing tells whether it was ours.
      const released = await releaseOwnCheckout(o.worktreePath, o.branch);
      if (released) return { ok: false, code: 'checkout_dirty', reason: released, retry: 'again' };
      checkout = await findBaseCheckout(o.repo, o.branch);
    }
    if (checkout === undefined) {
      return { ok: false, code: 'ref_failed', reason: 'cannot list the worktrees of the repository', retry: 'again' };
    }
    if (checkout) {
      return { ok: false, code: 'checkout_dirty', reason: `the task branch ${o.branch} is checked out in ${checkout}: switch that copy to another branch`, retry: 'again' };
    }
    // An empty old value: the branch must not exist yet.
    const update = await landGit(['update-ref', ref, o.resultSha, current ?? ''], o.repo);
    if (update.code !== 0 && (await revParse(o.repo, ref)) !== o.resultSha) {
      return { ok: false, code: 'ref_failed', reason: firstLine(update.stderr) || 'the task branch could not be moved', retry: 'again' };
    }
  }
  const placed = await placeReviewWorktree(o.repo, o.worktreePath, o.resultSha);
  if (placed) return { ok: false, code: 'ref_failed', reason: placed, retry: 'again' };
  return { ok: true, landedSha: o.resultSha, worktreeUpdated: true, note: null };
}

/**
 * Detaches the task's review worktree when it has `branch` checked out and is clean.
 * Null when it was detached or does not hold the branch (the caller lists the worktrees
 * again); the reason when it holds the branch with uncommitted changes.
 */
async function releaseOwnCheckout(path: string, branch: string): Promise<string | null> {
  if (!existsSync(join(path, '.git'))) return null;
  const head = await landGit(['symbolic-ref', '-q', 'HEAD'], path);
  if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${branch}`) return null;
  const dirty = await landGit(['status', '--porcelain', '--untracked-files=no'], path);
  if (dirty.code !== 0 || dirty.stdout.trim() !== '') {
    return `the task branch ${branch} is checked out in the review worktree ${path}, which has uncommitted changes`;
  }
  const detached = await landGit(['checkout', '-q', '--detach'], path);
  return detached.code === 0 ? null : firstLine(detached.stderr) || `the review worktree ${path} could not let go of ${branch}`;
}

/** The review worktree on `sha` (detached); null when done, the reason otherwise. */
async function placeReviewWorktree(repo: string, path: string, sha: string): Promise<string | null> {
  // A checkout of its own (`.git` file of a linked worktree), not a parent repository the
  // folder happens to sit in. Paths are not compared: Windows may spell one in 8.3 form.
  if (existsSync(join(path, '.git'))) {
    if ((await revParse(path, 'HEAD')) === sha) return null;
    const dirty = await landGit(['status', '--porcelain', '--untracked-files=no'], path);
    if (dirty.code !== 0 || dirty.stdout.trim() !== '') {
      return `the review worktree ${path} has uncommitted changes`;
    }
    const moved = await landGit(['checkout', '-q', '--detach', sha], path);
    return moved.code === 0 ? null : firstLine(moved.stderr) || 'the review worktree could not move to the result';
  }
  // Pruned folders of an earlier worktree would make `worktree add` refuse the path.
  await landGit(['worktree', 'prune'], repo);
  const added = await landGit(['worktree', 'add', '-q', '--detach', path, sha], repo);
  return added.code === 0 ? null : firstLine(added.stderr) || 'the review worktree could not be created';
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
