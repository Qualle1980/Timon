/**
 * One step at a time per repository (P24.5). The protected-branch check reads
 * the remotes, then the publish asks git to resolve them again: a remote added,
 * changed or removed in between would send the checked branch somewhere the
 * check never looked. Every route that reads or changes where the code goes
 * runs under this lock, keyed by the repository folder.
 *
 * In-process only: it orders this daemon's requests. A process that writes
 * `.git/config` itself can already run git itself; that is the permission
 * layer's matter, not this one's.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

const real = (p: string): string => {
  let out = p;
  try { out = realpathSync.native(p); } catch { /* keep the path as given */ }
  return process.platform === 'win32' || process.platform === 'darwin' ? out.toLowerCase() : out;
};

/**
 * The lock key of a checkout: its repository's common git directory, so a
 * linked worktree and its main checkout (one config, one set of remotes)
 * share it. Read from the files, git is not run. Anything unreadable falls
 * back on the folder itself.
 */
export function repoLockKey(cwd: string): string {
  const dotGit = resolve(cwd, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return real(dotGit);
    const line = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!line?.[1]) return real(cwd);
    const gitDir = resolve(dirname(dotGit), line[1].trim());
    const commonFile = resolve(gitDir, 'commondir');
    if (!existsSync(commonFile)) return real(gitDir);
    const common = readFileSync(commonFile, 'utf8').trim();
    return real(isAbsolute(common) ? common : resolve(gitDir, common));
  } catch {
    return real(cwd);
  }
}

const tails = new Map<string, Promise<unknown>>();

/** `withRepoLock` keyed by the checkout's repository (`repoLockKey`). */
export function withCheckoutLock<T>(cwd: string, work: () => Promise<T>): Promise<T> {
  return withRepoLock(repoLockKey(cwd), work);
}

export function withRepoLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = tails.get(key) ?? Promise.resolve();
  const run = before.then(work, work);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(key, tail);
  // The last one out removes its entry: the map does not grow with old keys.
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}
