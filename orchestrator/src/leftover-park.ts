/**
 * The TIMON bin. Puts a leftover aside that the person did not answer about, or that the evening
 * adviser sorted out on a drive without a Recycle Bin: into `Aufgehoben/<day>/<fresh folder>/`
 * with a note of where it came from. A move, never a delete and never a copy, and only when it is
 * certain to be safe: unchanged, allowed by the delete protection, not tracked by git, not in use,
 * on the same drive. Every item gets a folder of its own, so nothing can be overwritten.
 */
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileHost } from './host/index.js';
import type { PathDeleteDeps } from './general-path-delete.js';
import { RECENT_MAX_MS, type OwnScratchEntry } from './own-scratch-list.js';
import { inspectPath, isWithin, pathApiFor } from './path-delete-rules.js';
import { settingStr } from './settings.js';

export type ParkOutcome = { ok: true; from: string; to: string } | { ok: false; reason: string };

export function parkedRoot(workDir: string): string {
  return settingStr('TIMON_PARKED_DIR').trim() || pathApiFor(process.platform).join(workDir, 'Aufgehoben');
}

/** True only when git says for certain that nothing at `path` is tracked. */
async function untracked(dir: string, path: string): Promise<boolean> {
  try {
    const { stdout } = await execFileHost('git', ['-C', dir, 'ls-files', '--', path], { timeout: 15_000 });
    return stdout.trim() === '';
  } catch (err) {
    return /not a git repository/i.test((err as { stderr?: string }).stderr ?? '');
  }
}

export async function parkLeftover(
  entry: OwnScratchEntry,
  opts: { workDir: string; pathDeps: PathDeleteDeps; scratchDirs: readonly string[]; now: number; why?: string },
): Promise<ParkOutcome> {
  const { pathDeps, workDir, now } = opts;
  const context = pathDeps.context({ ownWorkDir: workDir });
  const api = pathApiFor(context.platform);
  let stat;
  try { stat = pathDeps.disk.lstat(entry.path); } catch { return { ok: false, reason: 'it is gone' }; }
  if (now - stat.mtimeMs < RECENT_MAX_MS || Math.trunc(stat.mtimeMs) !== Math.trunc(entry.mtimeMs)) return { ok: false, reason: 'it changed' };
  const seen = inspectPath(entry.path, context, pathDeps.disk);
  if (!seen.ok || !seen.sizeMeasured) return { ok: false, reason: 'the delete protection keeps it' };
  if (entry.sizeMeasured && (seen.snapshot.bytes !== entry.bytes || seen.snapshot.files !== entry.files)) return { ok: false, reason: 'it changed' };
  if (!opts.scratchDirs.some((dir) => isWithin(seen.snapshot.path, dir, context.platform))) return { ok: false, reason: 'it lies outside the scratch folders' };
  if (!(await untracked(api.dirname(entry.path), entry.path))) return { ok: false, reason: 'git tracks it, or git could not say' };

  const root = parkedRoot(workDir);
  let folder: string;
  try {
    const day = api.join(root, new Date(now).toISOString().slice(0, 10));
    mkdirSync(day, { recursive: true });
    folder = mkdtempSync(api.join(day, 'item-'));
  } catch {
    return { ok: false, reason: 'the folder for it could not be made' };
  }
  const to = api.join(folder, entry.name);
  const noteName = entry.name.toLowerCase() === 'herkunft.json' ? 'herkunft-2.json' : 'herkunft.json';
  const note = api.join(folder, noteName);
  try {
    // The note first: a moved item without its origin would be worse than a note without its item.
    writeFileSync(note, JSON.stringify({ from: entry.path, at: new Date(now).toISOString(), why: opts.why ?? 'no answer for three days' }, null, 2), { flag: 'wx' });
    renameSync(entry.path, to);
  } catch (err) {
    // Only what this call made itself is taken away again: the note and its folder.
    try { unlinkSync(note); rmdirSync(folder); } catch { /* an empty folder may stay behind */ }
    return { ok: false, reason: `it could not be moved (${(err as NodeJS.ErrnoException).code ?? 'error'})` };
  }
  return { ok: true, from: entry.path, to };
}
