/**
 * The `unsaved` step of the end-of-workday run: for every registered project that is a git repository, what
 * a commit or a remote does not hold yet. Read only and offline (`gitUnsaved` in git.ts): nothing is fetched,
 * committed, stashed or uploaded, and a repository's own hooks or helpers never run.
 *
 * What it says about itself is built in one place (`describeUnsavedOutcome`); the interface maps the known
 * sentences to its own texts (`app/src/lib/workday-end.ts`, UNSAVED_REASONS). Change a sentence here and there
 * together. A project that could not be read is named as such, never counted as clean.
 */
import { dbApi } from './db.js';
import { gitUnsaved, type GitUnsaved } from './git.js';
import { projectRepositories } from './project-repositories.js';
import { listProjects } from './projects.js';
import {
  UNSAVED_LIST_MAX,
  type UnsavedProject,
  type UnsavedResult,
} from './workday-end-types.js';

export type UnsavedStepResult = {
  state: 'done' | 'skipped' | 'failed' | 'timeout';
  detail: string;
  done: number | null;
  total: number | null;
  result: UnsavedResult | null;
};

export type UnsavedHooks = {
  /** True once the run is cancelled or this step's time is used up; no further project is read. */
  stopped: () => boolean;
  onProgress?: (done: number, total: number) => void;
  /** Tests name the projects and their reading; the defaults are the registered projects and `gitUnsaved`. */
  projects?: () => ReadonlyArray<{ slug: string; cwd: string }>;
  read?: (cwd: string) => Promise<GitUnsaved>;
};

export type UnsavedOutcome = {
  /** Projects with a folder: the ones that were to be read. */
  candidates: number;
  /** Of those, the ones that were read or tried before the stop. */
  processed: number;
  notGit: number;
  stoppedEarly: boolean;
  result: UnsavedResult;
};

function registeredProjects(): ReadonlyArray<{ slug: string; cwd: string }> {
  const out: { slug: string; cwd: string }[] = [];
  for (const slug of listProjects()) {
    const cwd = dbApi.getProjectRow(slug)?.cwd;
    if (cwd) out.push({ slug, cwd });
  }
  return out;
}

export async function readUnsavedWork(hooks: UnsavedHooks): Promise<UnsavedOutcome> {
  const list = projectRepositories((hooks.projects ?? registeredProjects)());
  const read = hooks.read ?? gitUnsaved;
  let checked = 0;
  let clean = 0;
  let unreadable = 0;
  let noRemote = 0;
  let notGit = 0;
  let processed = 0;
  let stoppedEarly = false;
  const projects: UnsavedProject[] = [];
  for (const { slug, cwd } of list) {
    if (hooks.stopped()) { stoppedEarly = true; break; }
    let got: GitUnsaved;
    try {
      got = await read(cwd);
    } catch {
      got = { state: 'unreadable', reason: 'git_failed' };
    }
    processed += 1;
    hooks.onProgress?.(processed, list.length);
    if (got.state === 'not_git') { notGit += 1; continue; }
    checked += 1;
    if (got.state === 'unreadable') {
      unreadable += 1;
      projects.push({ slug, state: 'unreadable', uncommitted: 0, unpushed: null, noRemote: false, reason: got.reason });
      continue;
    }
    if (got.noRemote) noRemote += 1;
    if (got.uncommitted > 0 || (got.unpushed ?? 0) > 0 || got.noRemote) {
      projects.push({
        slug, state: 'unsaved', uncommitted: got.uncommitted, unpushed: got.unpushed, noRemote: got.noRemote,
      });
    } else {
      clean += 1;
    }
  }
  // The ones with work first, then the unreadable ones, then a repository that only lacks a remote.
  const rank = (p: UnsavedProject): number => (p.state === 'unreadable' ? 1 : hasWork(p) ? 0 : 2);
  projects.sort((a, b) => rank(a) - rank(b) || a.slug.localeCompare(b.slug));
  return {
    candidates: list.length,
    processed,
    notGit,
    stoppedEarly,
    result: { checked, clean, unreadable, noRemote, projects: projects.slice(0, UNSAVED_LIST_MAX) },
  };
}

function hasWork(p: UnsavedProject): boolean {
  return p.state === 'unsaved' && (p.uncommitted > 0 || (p.unpushed ?? 0) > 0);
}

/** The outcome as a step result. Pure. */
export function describeUnsavedOutcome(o: UnsavedOutcome): UnsavedStepResult {
  const r = o.result;
  const counter = o.candidates > 0 ? { done: o.processed, total: o.candidates } : { done: null, total: null };
  if (r.checked === 0) {
    if (o.stoppedEarly) return { state: 'timeout', detail: 'time limit reached', ...counter, result: null };
    return { state: 'skipped', detail: 'no project is a git repository', done: null, total: null, result: null };
  }
  // Counted over all, not over the capped list.
  const withWork = r.projects.filter(hasWork).length;
  const parts: string[] = [];
  if (withWork > 0) parts.push(`${withWork} of ${r.checked} project(s) with unsaved work`);
  else if (r.checked - r.unreadable > 0) parts.push(`nothing unsaved in ${r.checked - r.unreadable} project(s)`);
  if (r.noRemote > 0) parts.push(`${r.noRemote} project(s) without a remote`);
  if (r.unreadable > 0) parts.push(`${r.unreadable} project(s) could not be read`);
  if (o.stoppedEarly) parts.push('time limit reached');
  // Every repository unreadable: nothing is known, which is a failure and no "all saved".
  const state: UnsavedStepResult['state'] = r.unreadable === r.checked ? 'failed' : o.stoppedEarly ? 'timeout' : 'done';
  return { state, detail: parts.join('; '), ...counter, result: r };
}

export async function runEveningUnsaved(hooks: UnsavedHooks): Promise<UnsavedStepResult> {
  return describeUnsavedOutcome(await readUnsavedWork(hooks));
}
