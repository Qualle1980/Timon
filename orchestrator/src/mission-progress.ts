/**
 * Worker progress without token cost (plan after app test 8, phase 5.2): the
 * step list a worker keeps for itself, read from the stream the daemon already
 * stores. No model call, no reporting tool: only what the CLI emitted anyway.
 *
 * Read from the mission's own `assistant` rows (never a sub-agent's, which carry
 * `parent_tool_use_id`):
 *   - `TodoWrite` (Claude CLI, and every ACP backend: `acp/events.ts` turns an
 *     ACP `plan` update into one): `todos[]` with `status`; replaces the list.
 *   - `todo_list` (codex `exec --json`): `items[]` with `completed`; replaces it.
 *   - `update_plan` (codex tool): `plan[]` with `status`; replaces it.
 *   - `TaskCreate` / `TaskUpdate` / `TaskStop` (Claude task tools): change it.
 *
 * Kept in memory per mission, fed by `processEvent`. A mission the daemon has no
 * entry for (restart, a task tool met first) is folded once from its journal,
 * so a restart does not blank the cards. No list: no progress (null), never guessed.
 */
import { dbApi } from './db.js';
import { CHAT_VIEW_SQL, likeContains } from './mission-events-view.js';

export type StepStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type Step = { readonly id: string; readonly text: string; readonly status: StepStatus };

/** What the missions API and the General's notices read. */
export type StepProgress = {
  /** Steps completed. */
  readonly done: number;
  /** Steps on the list, cancelled ones left out. */
  readonly total: number;
  /** The step in progress, shortened; null when none is marked so. */
  readonly step: string | null;
};

/** Tools whose input is the whole list: anything before them no longer counts. */
const LIST_TOOLS: readonly string[] = ['TodoWrite', 'todo_list', 'update_plan'];
/** Tools that change one entry of the list. */
const TASK_TOOLS: readonly string[] = ['TaskCreate', 'TaskUpdate', 'TaskStop'];
const ALL_TOOLS: readonly string[] = [...LIST_TOOLS, ...TASK_TOOLS];

/** Longest step text handed out: a card line, not the step's full brief. */
export const PROGRESS_STEP_MAX = 80;
/** Missions whose list stays in memory, least recently touched evicted first. */
export const PROGRESS_CACHE_MAX = 500;

type Json = Record<string, unknown>;
type ToolUse = { name: string; input: unknown };
const record = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function statusOf(v: unknown): StepStatus {
  const s = typeof v === 'string' ? v.toLowerCase() : '';
  if (s === 'completed' || s === 'done') return 'completed';
  if (s === 'in_progress' || s === 'doing' || s === 'active') return 'in_progress';
  if (s === 'cancelled' || s === 'canceled' || s === 'skipped' || s === 'deleted') return 'cancelled';
  return 'pending';
}

/** Mission → its latest step list (`null`: read, and none found). */
const lists = new Map<string, Step[] | null>();

function remember(missionId: string, steps: Step[] | null): void {
  lists.delete(missionId);
  lists.set(missionId, steps);
  while (lists.size > PROGRESS_CACHE_MAX) {
    const oldest = lists.keys().next().value;
    if (oldest === undefined) break;
    lists.delete(oldest);
  }
}

/**
 * One todo tool call applied to the list. `undefined`: not a todo tool, the list
 * stays as it is. A list tool replaces it whole, so the latest list wins.
 */
export function applyStepTool(prev: readonly Step[] | null, name: string, input: unknown): Step[] | null | undefined {
  const inp = record(input) ?? {};
  if (name === 'TodoWrite' || name === 'update_plan') {
    const raw = name === 'TodoWrite' ? inp.todos : inp.plan;
    if (!Array.isArray(raw)) return prev ? [...prev] : null;
    return raw.map((t, i) => {
      const o = record(t) ?? {};
      return {
        id: str(o.id) ?? String(i + 1),
        text: str(o.content) ?? str(o.step) ?? str(o.subject) ?? '',
        status: statusOf(o.status),
      };
    });
  }
  if (name === 'todo_list') {
    if (!Array.isArray(inp.items)) return prev ? [...prev] : null;
    return inp.items.map((t, i): Step => {
      const o = record(t) ?? {};
      return { id: str(o.id) ?? String(i + 1), text: str(o.text) ?? '', status: o.completed === true ? 'completed' : 'pending' };
    });
  }
  if (name === 'TaskCreate') {
    const list = prev ? [...prev] : [];
    // The CLI numbers its tasks in creation order ("1", "2"…): TaskUpdate names them so.
    list.push({ id: String(list.length + 1), text: str(inp.subject) ?? str(inp.title) ?? '', status: 'pending' });
    return list;
  }
  if (name === 'TaskUpdate' || name === 'TaskStop') {
    if (!prev) return null;
    const raw = inp.taskId ?? inp.task_id ?? inp.id;
    const id = typeof raw === 'number' ? String(raw) : str(raw);
    const at = id === null ? -1 : prev.findIndex((s) => s.id === id);
    if (at === -1) return [...prev];
    const next = [...prev];
    const cur = next[at]!;
    next[at] = name === 'TaskStop'
      ? { ...cur, status: 'cancelled' }
      : { ...cur, status: inp.status === undefined ? cur.status : statusOf(inp.status), text: str(inp.subject) ?? cur.text };
    return next;
  }
  return undefined;
}

/** The todo tool calls of one stored `assistant` payload, in order; none for a sub-agent's. */
function todoUses(payload: unknown): ToolUse[] {
  const p = record(payload);
  if (!p || p.parent_tool_use_id) return [];
  const content = record(p.message)?.content;
  if (!Array.isArray(content)) return [];
  const uses: ToolUse[] = [];
  for (const b of content) {
    const block = record(b);
    if (block?.type === 'tool_use' && typeof block.name === 'string' && ALL_TOOLS.includes(block.name)) {
      uses.push({ name: block.name, input: block.input });
    }
  }
  return uses;
}

function fold(prev: Step[] | null, uses: readonly ToolUse[]): Step[] | null {
  let list = prev;
  for (const u of uses) {
    const next = applyStepTool(list, u.name, u.input);
    if (next !== undefined) list = next;
  }
  return list;
}

type Row = { id: number; payload: string };
function parseRow(row: Row): unknown {
  try { return JSON.parse(row.payload); } catch { return null; }
}
const namedSql = (names: readonly string[]): string =>
  names.map((n) => `payload LIKE ${likeContains(`"name":"${n}"`)}`).join(' OR ');
const LIST_ROWS_SQL = `type = 'assistant' AND (${namedSql(LIST_TOOLS)}) AND ${CHAT_VIEW_SQL}`;
const TODO_ROWS_SQL = `type = 'assistant' AND (${namedSql(ALL_TOOLS)}) AND ${CHAT_VIEW_SQL}`;

/**
 * The list as the journal leaves it: from the last row that replaced it whole,
 * then the task tool rows after it. Indexed scans, once per mission and daemon
 * life, and only for a mission that is read or uses a task tool first.
 */
function readFromJournal(missionId: string): Step[] | null {
  let from = 0;
  // Newest first: a sub-agent's list row does not count, the next one down may.
  for (let below = Number.MAX_SAFE_INTEGER; ;) {
    const rows = dbApi.scanMissionEvents(missionId, {
      where: `id < ? AND ${LIST_ROWS_SQL}`, params: [below], order: 'DESC', limit: 20, columns: 'id, payload',
    }) as Row[];
    const hit = rows.find((r) => todoUses(parseRow(r)).some((u) => LIST_TOOLS.includes(u.name)));
    if (hit) { from = hit.id; break; }
    if (rows.length < 20) break;
    below = rows.at(-1)!.id;
  }
  const rows = dbApi.scanMissionEvents(missionId, {
    where: `id >= ? AND ${TODO_ROWS_SQL}`, params: [from], order: 'ASC', columns: 'id, payload',
  }) as Row[];
  return rows.reduce<Step[] | null>((list, row) => fold(list, todoUses(parseRow(row))), null);
}

function known(missionId: string): Step[] | null {
  if (lists.has(missionId)) {
    const steps = lists.get(missionId) ?? null;
    remember(missionId, steps);
    return steps;
  }
  let steps: Step[] | null = null;
  try {
    steps = readFromJournal(missionId);
  } catch (err) {
    // A read for a card or a notice: it never fails its caller.
    console.warn(`[progress] step list of ${missionId} not read: ${(err as Error).message}`);
  }
  remember(missionId, steps);
  return steps;
}

/**
 * Feeds one stored stream event (`processEvent`, after `insertEvent`). Only an
 * `assistant` row carrying a todo tool changes anything. A task tool met before
 * any list folds the journal once instead, which already holds this row.
 */
export function noteStepEvent(missionId: string, type: string, payload: unknown): void {
  if (type !== 'assistant') return;
  const uses = todoUses(payload);
  if (uses.length === 0) return;
  if (!lists.has(missionId) && !LIST_TOOLS.includes(uses[0]!.name)) {
    known(missionId);
    return;
  }
  remember(missionId, fold(lists.get(missionId) ?? null, uses));
}

/** Counts of a list; null when there is none or it holds no step. */
export function progressOf(steps: readonly Step[] | null): StepProgress | null {
  if (!steps) return null;
  const counted = steps.filter((s) => s.status !== 'cancelled');
  if (counted.length === 0) return null;
  const current = (counted.find((s) => s.status === 'in_progress')?.text ?? '').replace(/\s+/g, ' ');
  const step = current
    ? (current.length > PROGRESS_STEP_MAX ? `${current.slice(0, PROGRESS_STEP_MAX - 1)}…` : current)
    : null;
  return { done: counted.filter((s) => s.status === 'completed').length, total: counted.length, step };
}

/** The mission's latest step list as counts, or null when it kept none. */
export function missionStepProgress(missionId: string): StepProgress | null {
  return progressOf(known(missionId));
}

export type ProgressFields = { progress_done: number | null; progress_total: number | null; progress_step: string | null };

/** The API fields; all null without a list (`app/src/lib/worker-jobs.ts` reads them). */
export function progressFields(p: StepProgress | null): ProgressFields {
  return { progress_done: p?.done ?? null, progress_total: p?.total ?? null, progress_step: p?.step ?? null };
}

/** The fields of a mission the API lists: only a live one is read, the others are null. */
export function missionProgressFields(missionId: string, alive: boolean): ProgressFields {
  return progressFields(alive ? missionStepProgress(missionId) : null);
}

/** One line for the General's notices, or null without a list. */
export function progressLine(p: StepProgress | null): string | null {
  if (!p) return null;
  return `Its step list: ${p.done}/${p.total} done${p.step ? `, current step: ${p.step}` : ''}.`;
}

/** Forget every list held in memory, as a daemon restart does (tests). */
export function clearStepProgress(): void {
  lists.clear();
}
