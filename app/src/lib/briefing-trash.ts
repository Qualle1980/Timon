/**
 * Pure helpers of the morning card's "move to the Recycle Bin" action: which
 * to-delete items can be moved at all, and what the server's per-path answer
 * means. Kept out of the component so the rules are testable without a DOM.
 */
import type { BriefingStructuredItem } from '@/lib/briefing';

/**
 * `lost`: the path is gone but the Recycle Bin holds no record of it, so it may be deleted for
 * good. `noBin`: nothing was moved because the Recycle Bin of the drive cannot be relied on.
 */
export type TrashProblemKind = 'refused' | 'failed' | 'changed' | 'lost' | 'noBin' | 'unknown';
export type TrashProblem = { kind: TrashProblemKind; detail: string };
export type TrashOutcome = { moved: string[]; problems: Record<string, TrashProblem> };

type ToDeleteItem = Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>;

/** A stored path is usable only when it is a real path; a bare name is never turned into one. */
export function trashablePath(item: ToDeleteItem): string | null {
  const p = item.path;
  return typeof p === 'string' && (p.includes('/') || p.includes('\\')) ? p : null;
}

const KINDS: readonly TrashProblemKind[] = ['refused', 'failed', 'changed', 'lost'];

/** The paths that are gone without a record in the Recycle Bin: said apart, never as "it stayed". */
export function lostPaths(outcome: TrashOutcome): string[] {
  return Object.keys(outcome.problems).filter((p) => outcome.problems[p]?.kind === 'lost');
}

/**
 * Reads `{ results: [{ path, outcome, detail? }] }` of the trash route. Every
 * requested path ends up either moved (outcome "trashed") or with a problem:
 * a path the answer does not mention is a problem too, never a silent success.
 */
export function applyTrashResults(requested: readonly string[], body: unknown): TrashOutcome {
  const list = body && typeof body === 'object' ? (body as { results?: unknown }).results : undefined;
  const byPath = new Map<string, { outcome: string; detail: string; noBin: boolean }>();
  if (Array.isArray(list)) {
    for (const r of list) {
      if (!r || typeof r !== 'object') continue;
      const { path, outcome, detail, noBin } = r as { path?: unknown; outcome?: unknown; detail?: unknown; noBin?: unknown };
      if (typeof path !== 'string' || typeof outcome !== 'string') continue;
      byPath.set(path, { outcome, detail: typeof detail === 'string' ? detail : '', noBin: noBin === true });
    }
  }
  const moved: string[] = [];
  const problems: Record<string, TrashProblem> = {};
  for (const path of requested) {
    const r = byPath.get(path);
    if (r?.outcome === 'trashed') { moved.push(path); continue; }
    // A loss stays a loss whatever else the answer says about the drive.
    const kind = r?.outcome !== 'lost' && r?.noBin ? 'noBin' : KINDS.find((k) => k === r?.outcome) ?? 'unknown';
    problems[path] = { kind, detail: r?.detail ?? '' };
  }
  return { moved, problems };
}
