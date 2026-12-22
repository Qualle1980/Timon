/**
 * Active helpers (Claude Code sub-agents) of a running mission, kept in memory
 * for the Jobs panel. Fed from the same stream `processEvent` already stores:
 *   - `system` / `background_tasks_changed` — full current background list
 *   - `system` / `task_started` | `task_progress` | `task_updated` | `task_notification`
 *   - foreground `Agent` tool_use (+ `tool_progress` / matching `tool_result`)
 * No DB table: a restart starts empty until the next stream events arrive.
 *
 * A General helper that runs longer than `TIMON_GENERAL_HELPER_NOTICE_MS` gets
 * one short notice in the General's conversation (`agent.ts`).
 */
import { settingNum } from './settings.js';

export type MissionHelper = {
  readonly task_id: string;
  readonly subagent_type: string;
  readonly description: string;
  /** Epoch ms when the helper started. */
  readonly started_at: number;
  /** Latest step text from task_progress / tool_progress; null when unknown. */
  readonly step: string | null;
  /** Total tokens when the stream reported them; null when unknown. */
  readonly tokens: number | null;
  /** The model that answered the helper first (not the one ordered); null until it answered. */
  readonly model: string | null;
};

export const GENERAL_HELPER_NOTICE_SETTING = 'TIMON_GENERAL_HELPER_NOTICE_MS';
/** Default of `TIMON_GENERAL_HELPER_NOTICE_MS`: twenty minutes, well past a builder's usual run. */
export const GENERAL_HELPER_NOTICE_DEFAULT_MS = 1_200_000;

/** How long a General helper may run before one notice; 0 or less turns notices off. */
export function generalHelperNoticeMs(): number {
  const v = settingNum(GENERAL_HELPER_NOTICE_SETTING);
  return typeof v === 'number' && Number.isFinite(v) ? v : GENERAL_HELPER_NOTICE_DEFAULT_MS;
}

type HelperKind = 'bg' | 'fg';

/** `task_type` as the CLI names it (`local_agent`, `local_bash`); null when the stream did not say. */
type HelperEntry = MissionHelper & {
  readonly kind: HelperKind;
  readonly task_type: string | null;
  /** The `Agent` call that started it: the helper's own messages name it as their parent. */
  readonly tool_use_id: string | null;
};

/** Missions whose helpers stay in memory, least recently touched evicted first. */
export const HELPERS_CACHE_MAX = 500;
/** Longest step / description line on a Jobs sub-row. */
export const HELPER_TEXT_MAX = 80;

const byMission = new Map<string, Map<string, HelperEntry>>();
/** Helpers already named in a notice this process (`missionId\\0taskId`). */
const noticedHelpers = new Set<string>();

type Json = Record<string, unknown>;
const record = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function noticeKey(missionId: string, taskId: string): string {
  return `${missionId}\0${taskId}`;
}

function shorten(text: string | null): string | null {
  if (!text) return null;
  const one = text.replace(/\s+/g, ' ').trim();
  if (!one) return null;
  return one.length > HELPER_TEXT_MAX ? `${one.slice(0, HELPER_TEXT_MAX - 1)}…` : one;
}

function touch(missionId: string): Map<string, HelperEntry> {
  let map = byMission.get(missionId);
  if (!map) {
    map = new Map();
    byMission.set(missionId, map);
  } else {
    // Refresh LRU order.
    byMission.delete(missionId);
    byMission.set(missionId, map);
  }
  while (byMission.size > HELPERS_CACHE_MAX) {
    const oldest = byMission.keys().next().value;
    if (oldest === undefined) break;
    byMission.delete(oldest);
  }
  return map;
}

function publicOf(entry: HelperEntry): MissionHelper {
  const { kind: _kind, task_type: _taskType, tool_use_id: _toolUseId, ...rest } = entry;
  return rest;
}

function upsert(missionId: string, entry: HelperEntry): void {
  const map = touch(missionId);
  const prev = map.get(entry.task_id);
  if (prev) {
    map.set(entry.task_id, {
      ...entry,
      started_at: prev.started_at || entry.started_at,
      step: entry.step ?? prev.step,
      tokens: entry.tokens ?? prev.tokens,
      description: entry.description || prev.description,
      subagent_type: entry.subagent_type || prev.subagent_type,
      task_type: entry.task_type ?? prev.task_type,
      tool_use_id: entry.tool_use_id ?? prev.tool_use_id,
      model: prev.model ?? entry.model,
    });
  } else {
    map.set(entry.task_id, entry);
  }
}

function removeHelper(missionId: string, taskId: string): void {
  const map = byMission.get(missionId);
  if (!map) return;
  map.delete(taskId);
  noticedHelpers.delete(noticeKey(missionId, taskId));
  if (map.size === 0) byMission.delete(missionId);
}

function isDoneStatus(status: unknown): boolean {
  const s = typeof status === 'string' ? status.toLowerCase() : '';
  return s === 'completed' || s === 'failed' || s === 'cancelled' || s === 'canceled' || s === 'error' || s === 'killed' || s === 'stopped';
}

/** Replace every background helper with the list from `background_tasks_changed`. */
function replaceBackground(missionId: string, tasks: unknown, now: number): void {
  const map = touch(missionId);
  const before = new Map(map);
  for (const [id, entry] of [...map.entries()]) {
    if (entry.kind === 'bg') map.delete(id);
  }
  if (!Array.isArray(tasks)) {
    if (map.size === 0) byMission.delete(missionId);
    return;
  }
  for (const raw of tasks) {
    const t = record(raw);
    if (!t) continue;
    const taskId = str(t.task_id);
    if (!taskId) continue;
    const started = finite(t.start_time) ?? now;
    const known = before.get(taskId);
    upsert(missionId, {
      kind: 'bg',
      task_type: str(t.task_type),
      tool_use_id: known?.tool_use_id ?? null,
      model: known?.model ?? null,
      task_id: taskId,
      subagent_type: str(t.subagent_type) ?? 'agent',
      description: shorten(str(t.description)) ?? '',
      started_at: started,
      step: known?.step ?? null,
      tokens: known?.tokens ?? null,
    });
  }
  if ((byMission.get(missionId)?.size ?? 0) === 0) byMission.delete(missionId);
}

function noteSystem(missionId: string, payload: Json, now: number): void {
  const subtype = str(payload.subtype);
  if (subtype === 'background_tasks_changed') {
    replaceBackground(missionId, payload.tasks, now);
    return;
  }
  if (subtype === 'task_started') {
    const taskId = str(payload.task_id);
    if (!taskId) return;
    upsert(missionId, {
      kind: payload.is_backgrounded === false ? 'fg' : 'bg',
      task_type: str(payload.task_type),
      tool_use_id: str(payload.tool_use_id),
      model: null,
      task_id: taskId,
      subagent_type: str(payload.subagent_type) ?? 'agent',
      description: shorten(str(payload.description)) ?? '',
      started_at: now,
      step: null,
      tokens: null,
    });
    return;
  }
  if (subtype === 'task_progress') {
    const taskId = str(payload.task_id);
    if (!taskId) return;
    const map = byMission.get(missionId);
    const prev = map?.get(taskId);
    const usage = record(payload.usage);
    const tokens = finite(usage?.total_tokens);
    const step = shorten(str(payload.description)) ?? shorten(str(payload.last_tool_name));
    if (prev) {
      upsert(missionId, {
        ...prev,
        step: step ?? prev.step,
        tokens: tokens ?? prev.tokens,
      });
    } else {
      upsert(missionId, {
        kind: 'bg',
        task_type: str(payload.task_type),
        tool_use_id: str(payload.tool_use_id),
        model: null,
        task_id: taskId,
        subagent_type: str(payload.subagent_type) ?? 'agent',
        description: shorten(str(payload.description)) ?? '',
        started_at: now,
        step,
        tokens,
      });
    }
    return;
  }
  if (subtype === 'task_updated') {
    const taskId = str(payload.task_id);
    if (!taskId) return;
    const patch = record(payload.patch) ?? payload;
    if (isDoneStatus(patch.status)) removeHelper(missionId, taskId);
    return;
  }
  if (subtype === 'task_notification') {
    const taskId = str(payload.task_id);
    if (!taskId) return;
    // A notification with a terminal status ends the helper; otherwise it still
    // counts as a sign of life and we keep the row (status may be progress).
    if (payload.status === undefined || isDoneStatus(payload.status)) {
      removeHelper(missionId, taskId);
    }
  }
}

/** Foreground Agent tool_use blocks on an assistant message. */
function agentUses(payload: Json): { id: string; subagent_type: string; description: string }[] {
  if (payload.parent_tool_use_id) return [];
  const content = record(payload.message)?.content;
  if (!Array.isArray(content)) return [];
  const out: { id: string; subagent_type: string; description: string }[] = [];
  for (const b of content) {
    const block = record(b);
    if (!block || block.type !== 'tool_use' || block.name !== 'Agent') continue;
    const id = str(block.id);
    if (!id) continue;
    const input = record(block.input) ?? {};
    out.push({
      id,
      subagent_type: str(input.subagent_type) ?? 'agent',
      description: shorten(str(input.description)) ?? '',
    });
  }
  return out;
}

function toolResultIds(payload: Json): string[] {
  const content = record(payload.message)?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const b of content) {
    const block = record(b);
    if (block?.type === 'tool_result') {
      const id = str(block.tool_use_id);
      if (id) ids.push(id);
    }
  }
  return ids;
}

/** A helper's own message names the model that answers it; the first one stays. */
function noteAnswerModel(missionId: string, payload: Json): void {
  const parent = str(payload.parent_tool_use_id);
  if (!parent) return;
  const model = str(record(payload.message)?.model);
  // `<synthetic>` marks a message the CLI wrote itself.
  if (!model || model.startsWith('<')) return;
  const map = byMission.get(missionId);
  for (const [id, entry] of map ?? []) {
    if (entry.model === null && (entry.tool_use_id === parent || id === parent)) map!.set(id, { ...entry, model });
  }
}

/**
 * Feeds one stored stream event (`processEvent`, after `insertEvent`).
 * `now` is injectable for tests.
 */
export function noteHelperEvent(missionId: string, type: string, payload: unknown, now = Date.now()): void {
  const p = record(payload);
  if (!p) return;

  if (type === 'system') {
    noteSystem(missionId, p, now);
    return;
  }

  if (type === 'assistant') {
    noteAnswerModel(missionId, p);
    for (const use of agentUses(p)) {
      upsert(missionId, {
        kind: 'fg',
        task_type: null,
        tool_use_id: use.id,
        model: null,
        task_id: use.id,
        subagent_type: use.subagent_type,
        description: use.description,
        started_at: now,
        step: null,
        tokens: null,
      });
    }
    return;
  }

  if (type === 'tool_progress') {
    const parent = str(p.parent_tool_use_id) ?? str(p.tool_use_id);
    if (!parent) return;
    const map = byMission.get(missionId);
    const prev = map?.get(parent);
    if (!prev) return;
    const step = shorten(str(p.tool_name)) ?? shorten(str(p.last_tool_name)) ?? prev.step;
    upsert(missionId, { ...prev, step });
    return;
  }

  if (type === 'user') {
    for (const id of toolResultIds(p)) {
      const entry = byMission.get(missionId)?.get(id);
      if (entry?.kind === 'fg') removeHelper(missionId, id);
    }
    return;
  }

  // Turn end: drop foreground helpers that never got a tool_result. Background
  // helpers can outlive the turn and stay until task_updated / notification /
  // background_tasks_changed, or until the mission process exits.
  if (type === 'result') {
    const map = byMission.get(missionId);
    if (!map) return;
    for (const [id, entry] of [...map.entries()]) {
      if (entry.kind === 'fg') map.delete(id);
    }
    if (map.size === 0) byMission.delete(missionId);
  }
}

/** Active helpers of a mission, oldest start first. */
export function missionHelpers(missionId: string): MissionHelper[] {
  const map = byMission.get(missionId);
  if (!map || map.size === 0) return [];
  return [...map.values()]
    .map(publicOf)
    .sort((a, b) => a.started_at - b.started_at || a.task_id.localeCompare(b.task_id));
}

/** Background helpers of a mission that have not reported an end (a lost notification keeps one counted). */
export function backgroundHelperCount(missionId: string): number {
  let n = 0;
  for (const entry of byMission.get(missionId)?.values() ?? []) if (entry.kind === 'bg') n += 1;
  return n;
}

export type HelperFields = { helpers: MissionHelper[] };

/** API field for the Jobs panel; empty once the process is gone. */
export function missionHelperFields(missionId: string, alive: boolean): HelperFields {
  return { helpers: alive ? missionHelpers(missionId) : [] };
}

/** Drop every helper of a mission (process exit / mission end). */
export function clearMissionHelpers(missionId: string): void {
  const map = byMission.get(missionId);
  if (map) {
    for (const taskId of map.keys()) noticedHelpers.delete(noticeKey(missionId, taskId));
  }
  byMission.delete(missionId);
}

/** Forget every helper held in memory (tests / daemon restart). */
export function clearAllMissionHelpers(): void {
  byMission.clear();
  noticedHelpers.clear();
}

/**
 * Background helpers of `missionId` that have run at least `limitMs` and have not
 * been noticed yet. Empty when the feature is off (`limitMs` ≤ 0). A foreground
 * helper is waited for in the same turn, and a background shell is no helper.
 */
export function helpersDueForNotice(
  missionId: string,
  now: number = Date.now(),
  limitMs: number = generalHelperNoticeMs(),
): MissionHelper[] {
  if (limitMs <= 0) return [];
  return missionHelpers(missionId).filter((h) => {
    const entry = byMission.get(missionId)?.get(h.task_id);
    if (entry?.kind !== 'bg' || entry.task_type === 'local_bash') return false;
    if (noticedHelpers.has(noticeKey(missionId, h.task_id))) return false;
    return now - h.started_at >= limitMs;
  });
}

/** Mark a helper as already noticed so a later sweep does not name it again. */
export function markHelperNoticed(missionId: string, taskId: string): void {
  noticedHelpers.add(noticeKey(missionId, taskId));
}

/**
 * One short English notice: helper name/type and running minutes. Facts only.
 */
export function helperOverrunNoticeText(helper: MissionHelper, now: number = Date.now()): string {
  const minutes = Math.max(1, Math.round((now - helper.started_at) / 60_000));
  const name = helper.description.trim() || helper.subagent_type;
  return `Helper still running: \`${name}\` (type \`${helper.subagent_type}\`) for ${minutes} min.`;
}
