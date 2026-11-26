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
const tails = new Map<string, Promise<unknown>>();

export function withRepoLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const before = tails.get(key) ?? Promise.resolve();
  const run = before.then(work, work);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(key, tail);
  // The last one out removes its entry: the map does not grow with old keys.
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}
