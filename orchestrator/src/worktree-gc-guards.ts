/**
 * Guards of the worktree garbage collector, isolated from `worktree-gc.ts` to
 * be testable: this module imports neither `db.js` nor `agent.js`, so it does not
 * touch SQLite at load.
 *
 * What they protect: a freshly created worktree is NOT a leftover.
 * On 2026-08-13, a GC pass fell between the creation of the worktree of
 * task b73f0bd2 and the write of its `worktree_path` column. The folder
 * being in no known path and its branch still pointing at HEAD
 * (no commit), it was judged orphaned and integrated: deleted. The agent's
 * mission died 82 ms after its spawn, cwd missing.
 */
import { statSync } from 'node:fs';

/** Was the folder touched too recently for us to touch it?
 *  An unreadable path is treated as young: we abstain rather than
 *  delete on the strength of a failed `stat`. */
export function isWithinGrace(path: string, graceMs: number, now: number): boolean {
  try {
    return now - statSync(path).mtimeMs < graceMs;
  } catch {
    return true;
  }
}

export type OrphanVerdict = 'skip' | 'grace' | 'candidate';

/**
 * Is a folder of `~/.timon/worktrees/` a candidate for deletion?
 *
 * - `skip`: it belongs to a living task — nothing to decide, move on.
 * - `grace`: too young to be a leftover; to look at again on the next pass.
 * - `candidate`: no task claims it any more. The absolute guard
 *   (unintegrated branch = never delete) remains to be applied next,
 *   it lives in `worktree-gc.ts` because it queries git.
 */
export function classifyOrphan(input: {
  /** Path already claimed by a task's `worktree_path` column. */
  isKnownPath: boolean;
  /** A task carries the folder's id, whatever its worktree_path column. */
  taskExists: boolean;
  withinGrace: boolean;
}): OrphanVerdict {
  if (input.isKnownPath || input.taskExists) return 'skip';
  if (input.withinGrace) return 'grace';
  return 'candidate';
}

/**
 * Why a pass left a folder or a branch in place. The pass line used to say
 * "0 disposed, N kept" with N counted per task, so a chain of three tasks
 * sharing one folder counted three, and nothing told an unmerged leftover
 * from a chain still at work.
 *
 * - `unmerged`: its HEAD or tip is in no holder (merge sha, base, HEAD).
 * - `uncommitted`: the folder holds changes never committed.
 * - `chain open`: a task naming it is not DONE (or was reopened).
 * - `awaiting landing`: integrated into a branch that has not landed yet.
 * - `grace`: an orphan folder too young to judge.
 * - `other`: git could not answer, or the folder is not one of its worktrees.
 */
export type KeepReason = 'unmerged' | 'uncommitted' | 'chain open' | 'awaiting landing' | 'grace' | 'other';

/** Display order of the reasons in the pass line. */
const KEEP_REASONS: readonly KeepReason[] = ['unmerged', 'uncommitted', 'chain open', 'awaiting landing', 'grace', 'other'];

/** Maps the refusal text of `removeWorktreeGuarded` / `deleteBranchGuarded`
 *  to a reason; the texts are theirs, the label only serves the report. */
export function keepReasonOf(refusal: string): KeepReason {
  if (/not merged/.test(refusal)) return 'unmerged';
  if (/never committed/.test(refusal)) return 'uncommitted';
  if (/not DONE|reopened/.test(refusal)) return 'chain open';
  return 'other';
}

/**
 * Outcome of one pass, one entry per folder or branch (the key), whatever the
 * number of tasks naming it. A disposal wins over a keep: once a folder is
 * gone, a sibling task that no longer finds it must not report it kept. The
 * first reason given for a key stays.
 */
export class GcTally {
  private readonly disposedKeys = new Set<string>();
  private readonly keptKeys = new Map<string, KeepReason>();

  dispose(key: string): void {
    this.disposedKeys.add(key);
    this.keptKeys.delete(key);
  }

  keep(key: string, reason: KeepReason): void {
    if (this.disposedKeys.has(key) || this.keptKeys.has(key)) return;
    this.keptKeys.set(key, reason);
  }

  get disposed(): number {
    return this.disposedKeys.size;
  }

  get kept(): number {
    return this.keptKeys.size;
  }

  /** Kept entries per reason, only the reasons that occur. */
  reasons(): Partial<Record<KeepReason, number>> {
    const out: Partial<Record<KeepReason, number>> = {};
    for (const reason of this.keptKeys.values()) out[reason] = (out[reason] ?? 0) + 1;
    return out;
  }

  /** `3 worktree(s) disposed, 12 kept (7 unmerged, 3 chain open, 2 grace)`. */
  summary(): string {
    const counts = this.reasons();
    const detail = KEEP_REASONS.filter((r) => counts[r]).map((r) => `${counts[r]} ${r}`).join(', ');
    return `${this.disposed} worktree(s) disposed` + (this.kept > 0 ? `, ${this.kept} kept (${detail})` : '');
  }
}
