/**
 * Running-worker cards for the Jobs tab on the General board: one card per
 * live worker mission, with optional progress the daemon will fill in later
 * (Phase 5.2). Pure, so the progress and empty-state rules are tested headless.
 */

import { formatTokens } from '@/lib/agent-injections';
import { t } from '@/lib/i18n';
import { shortModelName } from '@/lib/kanban-card';
import { modelVersionName } from '@/lib/model-version';
import { ALL_FILTER, isProjectlessAgent } from '@/lib/kanban-filters';

/** States of a helper started outside Timon. The raw code stays the wire value. */
const EXTERNAL_HELPER_STATE: Readonly<Record<string, string>> = {
  RUNNING: 'cockpit.board.activity.externalRunning',
  TESTING: 'cockpit.board.activity.externalTesting',
  REVISING: 'cockpit.board.activity.externalRevising',
};

function helperRole(raw: string): string {
  const key = EXTERNAL_HELPER_STATE[raw];
  return key ? t(key) : raw;
}

/** A Claude Code helper (sub-agent) the daemon tracks on a running mission. */
export type WorkerJobHelper = {
  task_id: string;
  subagent_type: string;
  description: string;
  started_at: number;
  step?: string | null;
  tokens?: number | null;
  /** The model that answered the helper; null or absent until it did. */
  model?: string | null;
};

/**
 * What a running time is counted from: the turn running now (the person's message, a wake), not
 * the mission's first start. A chat is one mission for days, so counting from `started_at` showed
 * "1332 min" a minute after a new message. Without a running turn, or from a daemon that does not
 * send it, the mission's own start stays the answer.
 */
export function missionRunStart(m: { started_at: number; turn_active?: boolean; turn_started_at?: number | null }): number {
  const turn = m.turn_started_at;
  return m.turn_active !== false && typeof turn === 'number' && Number.isFinite(turn) ? turn : m.started_at;
}

/** A running mission as `/api/ui/missions?status=running` returns it today, plus
 *  optional progress / cost / stall fields the daemon may add later. */
export type WorkerJobMission = {
  id: string;
  agent_name: string;
  status?: string;
  source_channel?: string | null;
  started_at: number;
  /** A turn is running now; false between turns of a chat that stays open. */
  turn_active?: boolean;
  /** Epoch ms the turn running now began; null between turns or when the daemon holds no process. */
  turn_started_at?: number | null;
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
  /** Where `estimated_end_at` came from when the daemon sent one. */
  estimate_source?: 'general' | 'history' | null;
  /** Mission cost in USD when the provider bills per token. */
  cost_usd?: number | null;
  total_cost_usd?: number | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  /**
   * Epoch ms when the daemon last saw progress. Set while the mission looks
   * hung (Phase 4.2); absent or null means the card stays normal.
   */
  stalled_since?: number | null;
  /** Active helpers (sub-agents) when the daemon reports them. */
  helpers?: readonly WorkerJobHelper[] | null;
};

export type WorkerJobProgress =
  | { kind: 'pct'; pct: number }
  | { kind: 'steps'; done: number; total: number; pct: number };

/** Cost / token figures known for a mission; null when the daemon sent none. */
export type WorkerJobCost = {
  /** Null on subscription accounts that only report tokens. */
  costUsd: number | null;
  /** Sum of known in/out tokens; null when neither side was reported. */
  tokens: number | null;
};

export type WorkerJobEstimateSource = 'general' | 'history';

export type WorkerJobHelperCard = {
  taskId: string;
  role: string;
  description: string;
  startedAt: number;
  step: string | null;
  tokens: number | null;
  /** With its version (`Sonnet 5.6`) where the slug names one; null while unknown. */
  model: string | null;
};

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
  /** Null when the daemon sent no source with the estimate. */
  estimateSource: WorkerJobEstimateSource | null;
  /** Null when neither cost nor tokens were reported. */
  cost: WorkerJobCost | null;
  /** Epoch ms when progress went quiet; null when the mission is not stalled. */
  stalledSince: number | null;
  /** Active helpers under this mission; empty when none. */
  helpers: WorkerJobHelperCard[];
  /**
   * Wake-loop mission kept only so its helpers stay visible (the General's
   * own helpers). The panel titles it as the General.
   */
  generalHelpers: boolean;
};

/** True once `now` is past the forecast end (finite numbers only). */
export function workerJobOverdue(estimatedEndAt: number | null, now: number): boolean {
  return estimatedEndAt != null && Number.isFinite(estimatedEndAt) && Number.isFinite(now) && now > estimatedEndAt;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function finiteNumber(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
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

/**
 * Cost and tokens from whatever field names the mission list carries.
 * Missing fields stay out of the card — nothing is invented.
 */
export function workerJobCost(m: WorkerJobMission): WorkerJobCost | null {
  const costUsd = finiteNumber(m.cost_usd) ?? finiteNumber(m.total_cost_usd);
  const tokensIn = finiteNumber(m.tokens_in) ?? finiteNumber(m.input_tokens);
  const tokensOut = finiteNumber(m.tokens_out) ?? finiteNumber(m.output_tokens);
  const tokens = tokensIn !== null || tokensOut !== null
    ? (tokensIn ?? 0) + (tokensOut ?? 0)
    : null;
  if (costUsd === null && tokens === null) return null;
  return { costUsd, tokens };
}

/** Short token count for a Jobs card (`120k`); null when tokens were not reported. */
export function formatWorkerJobTokens(tokens: number): string {
  return formatTokens(Math.max(0, Math.floor(tokens)));
}

/** Minutes since `stalledSince`, at least 1 once the field is set. */
export function workerJobQuietMinutes(stalledSince: number, now: number): number {
  if (!Number.isFinite(stalledSince) || !Number.isFinite(now)) return 1;
  return Math.max(1, Math.round((now - stalledSince) / 60_000));
}

/** First useful line of a mission brief, skipping the TASK_ID preamble. */
export function workerJobTitle(m: WorkerJobMission, max = 72): string {
  const named = (m.title || m.task_title || '').trim();
  if (named) return named.length > max ? `${named.slice(0, max - 1)}…` : named;
  const lines = (m.mission ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.find((l) => !/^TASK_ID:/i.test(l)) ?? lines[0] ?? m.agent_name;
  return meaningful.length > max ? `${meaningful.slice(0, max - 1)}…` : meaningful;
}

/** Map the daemon's helper list; missing or empty → []. */
export function workerJobHelpers(m: WorkerJobMission): WorkerJobHelperCard[] {
  const raw = m.helpers;
  if (!raw || raw.length === 0) return [];
  const rows: WorkerJobHelperCard[] = [];
  for (const h of raw) {
    const taskId = typeof h.task_id === 'string' ? h.task_id.trim() : '';
    if (!taskId) continue;
    const startedAt = finiteNumber(h.started_at);
    if (startedAt === null) continue;
    rows.push({
      taskId,
      role: helperRole((typeof h.subagent_type === 'string' && h.subagent_type.trim()) || 'agent'),
      description: typeof h.description === 'string' ? h.description.trim() : '',
      startedAt,
      step: typeof h.step === 'string' && h.step.trim() ? h.step.trim() : null,
      tokens: finiteNumber(h.tokens ?? null),
      model: h.model ? modelVersionName(h.model) ?? shortModelName(h.model) : null,
    });
  }
  return rows.sort((a, b) => a.startedAt - b.startedAt || a.taskId.localeCompare(b.taskId));
}

/**
 * Id of the row the daemon adds for helpers started outside Timon while no
 * General mission runs (`EXTERNAL_HELPER_MISSION_ID` there). It is no stored
 * mission, so nothing can open it.
 */
const EXTERNAL_HELPER_MISSION_ID = 'external-helpers';

/** The mission a Jobs card opens, or null when the card stands for no stored mission. */
export function workerJobChatMission(card: Pick<WorkerJobCard, 'missionId'>): string | null {
  return card.missionId === EXTERNAL_HELPER_MISSION_ID ? null : card.missionId;
}

/**
 * One card per running worker mission. Wake-loop missions are left out, except
 * when they carry active helpers (the General's own sub-agents must stay
 * visible). `slug` narrows to a board project; `ALL_FILTER` / null keeps
 * everything. An agent absent from `projectByAgent` belongs to no project and
 * is hidden while a project is selected — helpers on a wake mission bypass
 * that filter so the General's helpers remain on every board.
 */
export function workerJobCards(
  missions: readonly WorkerJobMission[],
  projectByAgent: ReadonlyMap<string, string | null>,
  slug: string | null,
  /** The board waits for a new project: only what belongs to no project yet (the General's chat and its helpers). */
  projectlessOnly = false,
): WorkerJobCard[] {
  const rows: WorkerJobCard[] = [];
  for (const m of missions) {
    if (m.status && m.status !== 'running') continue;
    const helpers = workerJobHelpers(m);
    const wake = m.source_channel === 'wake';
    if (wake && helpers.length === 0) continue;
    if (!wake) {
      const project = projectByAgent.get(m.agent_name) ?? null;
      // An agent of no project running helpers is the General answering the
      // person in its chat (live test 13: its checker ran ten minutes while
      // the Jobs tab of the selected project said nothing runs). Its helpers
      // stay on every board, as they do for its wake missions.
      const projectlessHelpers = project === null && helpers.length > 0;
      if (slug && slug !== ALL_FILTER && project !== slug && !projectlessHelpers) continue;
      if (projectlessOnly && !isProjectlessAgent(projectByAgent, m.agent_name)) continue;
    }
    const model = m.model?.trim() || null;
    const stalled = finiteNumber(m.stalled_since);
    const estimatedEndAt = typeof m.estimated_end_at === 'number' && Number.isFinite(m.estimated_end_at)
      ? m.estimated_end_at
      : null;
    const rawSource = m.estimate_source;
    const estimateSource = estimatedEndAt != null && (rawSource === 'general' || rawSource === 'history')
      ? rawSource
      : null;
    rows.push({
      missionId: m.id,
      agent: m.agent_name,
      title: wake ? 'General' : workerJobTitle(m),
      startedAt: missionRunStart(m),
      backend: m.backend?.trim() || null,
      model,
      modelLabel: model ? shortModelName(model) : null,
      progress: workerJobProgress(m),
      estimatedEndAt,
      estimateSource,
      cost: workerJobCost(m),
      stalledSince: stalled,
      helpers,
      generalHelpers: wake,
    });
  }
  return rows.sort((a, b) => a.startedAt - b.startedAt || a.missionId.localeCompare(b.missionId));
}
