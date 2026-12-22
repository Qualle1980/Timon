/**
 * The one door to the trash (`host/recycle-bin.ts`) for everything Timon moves there: the
 * General's deletion card, a project's working folder, the evening adviser's leftovers and the
 * list of own leftovers. No other file hands a path to the trash (`trash-guard.test.ts` reads
 * the source for it).
 *
 * The host adapter already refuses a drive whose Recycle Bin does not prove itself, and reports
 * a path that vanished without a record. This door adds what must hold whoever asked:
 *  - the disk decides: a path that is gone without the trash confirming the move is lost,
 *    whatever words came back, and a folder that is still there but holds less than before lost
 *    a part of itself;
 *  - after a loss nothing more is moved on that drive, for any caller, until the daemon restarts;
 *  - the person is told at once, with the paths, in an urgent alert the webview translates
 *    (`daemonMessages.trash_lost`).
 */
import { dbApi } from './db.js';
import { daemonMessage } from './daemon-message.js';
import { createNotification } from './notifications.js';
import { COUNT_MAX_ENTRIES, pathApiFor, type DiskApi, type PathSnapshot } from './path-delete-rules.js';
import type { TrashFn, TrashItem, TrashOutcome } from './host/recycle-bin.js';

/** What became of one path that was handed to the trash. */
export type MoveResult = {
  path: string;
  /** `lost`: gone, or gone in part, without the trash confirming the move. */
  outcome: 'trashed' | 'failed' | 'lost';
  detail?: string;
  /** A failure that holds for the whole drive: its trash cannot be relied on, so nothing was moved. */
  noBin?: true;
};

/** How many paths one alert names; the rest is in the audit log and the daemon log. */
const ALERT_MAX_PATHS = 20;

/** Drives on which something was lost since the daemon started, with the first path lost there. */
const stoppedDrives = new Map<string, string>();

/** Tests only: forgets the drives that were stopped. */
export function resetTrashGuardForTest(): void {
  stoppedDrives.clear();
}

/** The drive of a path as the person names it (`E:`); the root where there are no drive letters. */
export function driveOf(path: string, platform: NodeJS.Platform = process.platform): string {
  const root = pathApiFor(platform).parse(path).root;
  if (platform !== 'win32') return root || '/';
  return (root.replace(/[\\/]+$/, '') || path).toUpperCase();
}

/** Why nothing is moved on the drive of this path any more, or null when it is still trusted. */
export function trashStoppedOn(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const drive = driveOf(path, platform);
  const first = stoppedDrives.get(drive);
  if (!first) return null;
  return `not moved: on ${drive} a path vanished without a record in the Recycle Bin (${first}), so Timon moves nothing more on that drive until it is restarted`;
}

/**
 * What the disk shows of a path. `out-of-sight`: the drive itself does not answer (unplugged),
 * so the path is not lost, only unreachable. `unreadable`: the drive answers but the path gives
 * an error other than "not there", as a file does on Windows while it is being deleted under a
 * program that still holds it open.
 */
function stateOf(path: string, disk: DiskApi, platform: NodeJS.Platform): 'there' | 'gone' | 'unreadable' | 'out-of-sight' {
  try {
    disk.lstat(path);
    return 'there';
  } catch (err) {
    try { disk.lstat(pathApiFor(platform).parse(path).root || path); } catch { return 'out-of-sight'; }
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unreadable';
  }
}

/** How many entries a folder holds, or null when it cannot be counted (unreadable, too many). */
function countInside(dir: string, disk: DiskApi, platform: NodeJS.Platform): number | null {
  const api = pathApiFor(platform);
  const stack = [dir];
  let seen = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    let names: string[];
    try { names = disk.readdir(current); } catch { return null; }
    for (const name of names) {
      const full = api.join(current, name);
      let folder: boolean;
      try {
        const st = disk.lstat(full);
        folder = st.isDirectory() && !st.isSymbolicLink();
      } catch { continue; }
      seen += 1;
      if (seen > COUNT_MAX_ENTRIES) return null;
      if (folder) stack.push(full);
    }
  }
  return seen;
}

/** Stops the drives, writes the audit trail and tells the person. Never throws: the caller still has results to return. */
function reportLoss(lost: readonly string[], platform: NodeJS.Platform): void {
  const byDrive = new Map<string, string[]>();
  for (const path of lost) {
    const drive = driveOf(path, platform);
    byDrive.set(drive, [...(byDrive.get(drive) ?? []), path]);
  }
  for (const [drive, paths] of byDrive) {
    if (!stoppedDrives.has(drive)) stoppedDrives.set(drive, paths[0]!);
    console.error(`[trash] ${paths.length} path(s) on ${drive} vanished without a record in the Recycle Bin; nothing more is moved there until the daemon restarts: ${paths.join(' | ')}`);
    for (const path of paths) {
      try { dbApi.insertAuditLog({ actor: 'daemon', action: 'trash.lost', target: path.slice(0, 500) }); } catch (err) {
        console.error(`[trash] audit failed: ${(err as Error).message}`);
      }
    }
    const count = paths.length;
    const shown = paths.slice(0, ALERT_MAX_PATHS).join('\n');
    const more = Math.max(0, count - ALERT_MAX_PATHS);
    try {
      createNotification({
        type: 'alert',
        urgent: true,
        title: `Timon stopped moving things to the Recycle Bin on ${drive}`,
        body: `${count === 1 ? 'One item was' : `${count} items were`} sent to the Recycle Bin on ${drive}. `
          + `${count === 1 ? 'It is' : 'They are'} gone, but the Recycle Bin has no entry for ${count === 1 ? 'it' : 'them'}: `
          + `${count === 1 ? 'it' : 'they'} may be deleted for good. `
          + `Timon moves nothing more to the Recycle Bin on ${drive} until it is restarted. Look in the Recycle Bin first.\n${shown}`
          + (more > 0 ? `\n… and ${more} more, listed in the audit log.` : ''),
        source: 'trash',
        message: daemonMessage('trash_lost', { drive, count, paths: shown, more }),
      });
    } catch (err) {
      console.error(`[trash] the alert could not be written: ${(err as Error).message}`);
    }
  }
}

/**
 * Asks the trash whether it can take the items, one answer per item. A drive that was stopped
 * is refused without asking; an item the trash gave no answer for is refused too.
 */
export async function trashPreflightChecked(
  items: readonly TrashItem[],
  preflight: (items: TrashItem[]) => Promise<TrashOutcome[]>,
  platform: NodeJS.Platform = process.platform,
): Promise<TrashOutcome[]> {
  const open = items.filter((item) => trashStoppedOn(item.path, platform) === null);
  const asked = open.length > 0 ? await preflight(open) : [];
  return items.map((item) => {
    const stopped = trashStoppedOn(item.path, platform);
    if (stopped) return { path: item.path, ok: false, noBin: true as const, error: stopped };
    return asked.find((answer) => answer.path === item.path)
      ?? { path: item.path, ok: false, error: 'the trash gave no answer for this path, so it cannot be relied on to take it' };
  });
}

/**
 * Hands the paths to the trash and says what became of each, from what the disk shows
 * afterwards. One result per snapshot, in the same order.
 */
export async function moveToTrashChecked(
  snapshots: readonly PathSnapshot[],
  deps: { trash: TrashFn; disk: DiskApi },
  platform: NodeJS.Platform = process.platform,
): Promise<MoveResult[]> {
  const results = new Map<string, MoveResult>();
  const open: PathSnapshot[] = [];
  for (const snap of snapshots) {
    const stopped = trashStoppedOn(snap.path, platform);
    if (stopped) results.set(snap.path, { path: snap.path, outcome: 'failed', noBin: true, detail: stopped });
    else open.push(snap);
  }
  if (open.length > 0) {
    const items: TrashItem[] = open.map((s) => ({ path: s.path, kind: s.kind, bytes: s.bytes, longestPath: s.longestPath }));
    let outcomes: TrashOutcome[];
    try { outcomes = await deps.trash(items); } catch (err) {
      console.error(`[trash] the move failed: ${(err as Error).message}`);
      outcomes = items.map((it) => ({ path: it.path, ok: false, error: 'the move stopped with an unexpected error (see the daemon log)' }));
    }
    const lost: string[] = [];
    for (const snap of open) {
      const out = outcomes.find((o) => o.path === snap.path);
      const state = stateOf(snap.path, deps.disk, platform);
      const driveWide = out?.noBin || out?.stopped ? { noBin: true as const } : {};
      // The trash says it never touched the path: whatever became of it is not this move's doing.
      const untouched = Boolean(out?.missing || out?.stopped || out?.noBin);
      let result: MoveResult;
      if (state === 'out-of-sight') {
        result = { path: snap.path, outcome: 'failed', detail: `${out?.ok ? 'the move reported success' : (out?.error ?? 'no answer for this path')}; the drive does not answer now, so nothing is known about the path` };
      } else if (state === 'unreadable' && (out?.ok || untouched)) {
        result = { path: snap.path, outcome: 'failed', detail: `${out?.ok ? 'the move reported success' : (out?.error ?? 'not moved')}; the path cannot be read now, so nothing is known about it`, ...driveWide };
      } else if (state === 'unreadable') {
        // It could be read a moment ago, the move was not confirmed, and now the path only gives
        // an error: that is what a file looks like while it is being deleted. Never a quiet failure.
        result = { path: snap.path, outcome: 'lost', detail: `the path cannot be read any more and the Recycle Bin did not confirm the move (${out?.error ?? 'no answer for this path'}): it may have been deleted for good` };
      } else if (state === 'there') {
        const before = snap.files + snap.dirs;
        const now = !out?.ok && snap.kind === 'directory' && before > 0 ? countInside(snap.path, deps.disk, platform) : null;
        if (out?.ok) {
          result = { path: snap.path, outcome: 'failed', detail: 'the move reported success but the path is still there: it could not be verified gone' };
        } else if (now !== null && now < before) {
          // The folder stayed and holds less than a moment ago: what is missing went nowhere the trash knows of.
          result = { path: snap.path, outcome: 'lost', detail: `part of it is gone: ${before - now} of its ${before} entries are missing and the Recycle Bin did not confirm the move (${out?.error ?? 'no answer for this path'})` };
        } else {
          result = { path: snap.path, outcome: 'failed', detail: out?.error ?? 'no answer for this path', ...driveWide };
        }
      } else if (out?.ok) {
        result = { path: snap.path, outcome: 'trashed' };
      } else if (untouched) {
        // The trash never touched it (it says so), and it is gone: someone else took it away.
        result = { path: snap.path, outcome: 'failed', detail: out?.missing ? (out.error ?? 'it is no longer there: nothing was moved') : `${out?.error ?? 'not moved'}; it is no longer there, though Timon did not move it`, ...driveWide };
      } else {
        result = { path: snap.path, outcome: 'lost', detail: out?.error ?? 'the path is gone but the trash did not confirm the move: it may have been deleted for good' };
      }
      if (result.outcome === 'lost') lost.push(snap.path);
      results.set(snap.path, result);
    }
    if (lost.length > 0) reportLoss(lost, platform);
  }
  return snapshots.map((snap) => results.get(snap.path) ?? { path: snap.path, outcome: 'failed', detail: 'no answer for this path' });
}
