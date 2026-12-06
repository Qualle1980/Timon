/**
 * Running-worker cards for the Jobs tab on the General board: one card per
 * live worker mission, with optional progress the daemon will fill in later
 * (Phase 5.2). Pure, so the progress and empty-state rules are tested headless.
 */

import { shortModelName } from '@/lib/kanban-card';
import { ALL_FILTER } from '@/lib/kanban-filters';

/** A running mission as `/api/ui/missions?status=running` returns it today, plus
 *  optional progress fields the daemon may add later. */
export type WorkerJobMission = {
  id: string;
  agent_name: string;
  status?: string;
  source_channel?: string | null;
  started_at: number;
  /** Kanban task this mission runs, when the daemon linked one. */
  task_id?: string | null;
  title?: string | null;
  task_title?: string | null;
  mission?: string | null;
  backend?: string | null;
  model?: string | null;
  /** 0–100 when the daemon reports a percentage. */
  progress_pct?: number | null;
  /** Step list progress: done of total. */
  progress_done?: number | null;
  progress_total?: number | null;
  /** Alternate step shape some streams may send. */
  progress?: { done?: number | null; total?: number | null } | null;
  /** Epoch ms of the forecast end; omitted until the daemon can estimate. */
  estimated_end_at?: number | null;
};

export type WorkerJobProgress =
  | { kind: 'pct'; pct: number }
  | { kind: 'steps'; done: number; total: number; pct: number };

export type WorkerJobCard = {
  missionId: string;
  agent: string;
  /** Short title of the work (task title, mission title, or first useful line). */
  title: string;
  startedAt: number;
  backend: string | null;
  model: string | null;
  /** Short model label for the card (e.g. "Sonnet 5.5"); null when unknown. */
  modelLabel: string | null;
  /** Null when the daemon sent no progress — the card must not invent a percent. */
  progress: WorkerJobProgress | null;
  estimatedEndAt: number | null;
};

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

/** Progress from optional daemon fields; null when none are present or usable. */
export function workerJobProgress(m: WorkerJobMission): WorkerJobProgress | null {
  if (typeof m.progress_pct === 'number' && Number.isFinite(m.progress_pct)) {
    return { kind: 'pct', pct: clampPct(m.progress_pct) };
  }
  const done = m.progress_done ?? m.progress?.done;
  const total = m.progress_total ?? m.progress?.total;
  if (typeof done === 'number' && typeof total === 'number' && total > 0 && Number.isFinite(done) && Number.isFinite(total)) {
    return { kind: 'steps', done: Math.max(0, Math.floor(done)), total: Math.floor(total), pct: clampPct((100 * done) / total) };
  }
  return null;
}

/** First useful line of a mission brief, skipping the TASK_ID preamble. */
export function workerJobTitle(m: WorkerJobMission, max = 72): string {
  const named = (m.title || m.task_title || '').trim();
  if (named) return named.length > max ? `${named.slice(0, max - 1)}…` : named;
  const lines = (m.mission ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.find((l) => !/^TASK_ID:/i.test(l)) ?? lines[0] ?? m.agent_name;
  return meaningful.length > max ? `${meaningful.slice(0, max - 1)}…` : meaningful;
}

/**
 * One card per running worker mission. Wake-loop missions are left out.
 * `slug` narrows to a board project; `ALL_FILTER` / null keeps everything.
 * An agent absent from `projectByAgent` belongs to no project and is hidden
 * while a project is selected.
 */
export function workerJobCards(
  missions: readonly WorkerJobMission[],
  projectByAgent: ReadonlyMap<string, string | null>,
  slug: string | null,
): WorkerJobCard[] {
  const rows: WorkerJobCard[] = [];
  for (const m of missions) {
    if (m.status && m.status !== 'running') continue;
    if (m.source_channel === 'wake') continue;
    const project = projectByAgent.get(m.agent_name) ?? null;
    if (slug && slug !== ALL_FILTER && project !== slug) continue;
    const model = m.model?.trim() || null;
    rows.push({
      missionId: m.id,
      agent: m.agent_name,
      title: workerJobTitle(m),
      startedAt: m.started_at,
      backend: m.backend?.trim() || null,
      model,
      modelLabel: model ? shortModelName(model) : null,
      progress: workerJobProgress(m),
      estimatedEndAt: typeof m.estimated_end_at === 'number' && Number.isFinite(m.estimated_end_at)
        ? m.estimated_end_at
        : null,
    });
  }
  return rows.sort((a, b) => a.startedAt - b.startedAt || a.missionId.localeCompare(b.missionId));
}
