/**
 * Pure helpers of the morning card's "move to the Recycle Bin" action: which
 * to-delete items can be moved at all, and what the server's per-path answer
 * means. Kept out of the component so the rules are testable without a DOM.
 */
import type { BriefingStructuredItem } from '@/lib/briefing';

export type TrashProblemKind = 'refused' | 'failed' | 'changed' | 'unknown';
export type TrashProblem = { kind: TrashProblemKind; detail: string };
export type TrashOutcome = { moved: string[]; problems: Record<string, TrashProblem> };

type ToDeleteItem = Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>;

/** A stored path is usable only when it is a real path; a bare name is never turned into one. */
export function trashablePath(item: ToDeleteItem): string | null {
  const p = item.path;
  return typeof p === 'string' && (p.includes('/') || p.includes('\\')) ? p : null;
}

const KINDS: readonly TrashProblemKind[] = ['refused', 'failed', 'changed'];

/**
 * Reads `{ results: [{ path, outcome, detail? }] }` of the trash route. Every
 * requested path ends up either moved (outcome "trashed") or with a problem:
 * a path the answer does not mention is a problem too, never a silent success.
 */
export function applyTrashResults(requested: readonly string[], body: unknown): TrashOutcome {
  const list = body && typeof body === 'object' ? (body as { results?: unknown }).results : undefined;
  const byPath = new Map<string, { outcome: string; detail: string }>();
  if (Array.isArray(list)) {
    for (const r of list) {
      if (!r || typeof r !== 'object') continue;
      const { path, outcome, detail } = r as { path?: unknown; outcome?: unknown; detail?: unknown };
      if (typeof path !== 'string' || typeof outcome !== 'string') continue;
      byPath.set(path, { outcome, detail: typeof detail === 'string' ? detail : '' });
    }
  }
  const moved: string[] = [];
  const problems: Record<string, TrashProblem> = {};
  for (const path of requested) {
    const r = byPath.get(path);
    if (r?.outcome === 'trashed') { moved.push(path); continue; }
    const kind = KINDS.find((k) => k === r?.outcome) ?? 'unknown';
    problems[path] = { kind, detail: r?.detail ?? '' };
  }
  return { moved, problems };
}
