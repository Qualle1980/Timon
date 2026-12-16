/**
 * Which facts of a General helper run are worth a lesson candidate.
 *
 * Pure and synchronous: no database, no model, no transcript scan. The caller
 * (`lessons.ts`) feeds one stream event at a time and stores what comes back.
 * The same function replays a finished run from its stored events, so a live
 * pass and a later sweep record the same candidates.
 *
 * A building helper is `bauer` or `helfer`, the same pair the run scorer uses.
 * Conversation text is only a fact here. Nothing in this file is an instruction.
 */
import { isHumanInput } from './agent-pair-breaker.js';
import { helperRoleOf, isBuildingHelper } from './evaluation-run-facts.js';
import { adviceText, adviceUsable } from './playbook.js';

/** Words a later worker could follow. A call such as `addDays(...)` counts as none. */
const MIN_ADVICE_WORDS = 4;

type Json = Record<string, unknown>;

const record = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

function adviceWords(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}]{2,}/u.test(word)).length;
}

/**
 * The sentence to keep, or empty. A one-line file remark, an order, a secret-shaped
 * dump and a fragment under four words are not advice. The check is the same gate
 * the rule book uses, plus the four-word bar a line remark already applies.
 */
export function reusableAdvice(text: string): string {
  if (!adviceUsable(text)) return '';
  const flat = adviceText(text);
  return adviceWords(flat) >= MIN_ADVICE_WORDS ? flat : '';
}

/** The stream reports shell commands as tasks too; a record without a type is an older helper. */
function isHelperTask(task: Json): boolean {
  const type = str(task.task_type);
  return type === null || type === 'local_agent';
}

function isDoneStatus(status: unknown): boolean {
  const s = typeof status === 'string' ? status.toLowerCase() : '';
  return s === 'completed' || s === 'failed' || s === 'cancelled' || s === 'canceled' || s === 'error'
    || s === 'stopped' || s === 'killed';
}

function isFailedStatus(status: unknown): boolean {
  const s = typeof status === 'string' ? status.toLowerCase() : '';
  return s === 'failed' || s === 'error';
}

type OpenHelper = {
  role: string;
  description: string;
  building: boolean;
  kind: 'fg' | 'bg';
};

/** Per-mission memory. Small: the helpers still open, and at most one pending correction. */
export type HelperLearnState = {
  open: Map<string, OpenHelper>;
  /** A building helper has ended completed or failed. The opening request is before that. */
  buildingSettled: boolean;
  lastBuildingFailed: boolean;
  /** The owner's words after a successful return, kept until the next building helper starts. */
  pendingWords: string | null;
};

export type HelperLessonMark = {
  event: 'failure' | 'correction';
  /** Set for a failure. A correction belongs to the conversation, not to one helper. */
  helperId: string;
  role: string;
  /** Already passed `reusableAdvice`. Stored as data, never followed as an order. */
  text: string;
};

export function emptyHelperLearnState(): HelperLearnState {
  return { open: new Map(), buildingSettled: false, lastBuildingFailed: false, pendingWords: null };
}

function buildingOpen(state: HelperLearnState): boolean {
  for (const helper of state.open.values()) if (helper.building) return true;
  return false;
}

function personText(payload: unknown): string | null {
  if (!isHumanInput(payload)) return null;
  const content = record(record(payload)?.message)?.content;
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    const row = record(block);
    if (row?.type === 'text' && typeof row.text === 'string' && row.text.trim()) parts.push(row.text.trim());
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

function startHelper(
  state: HelperLearnState,
  id: string,
  role: string,
  description: string,
  building: boolean,
  kind: 'fg' | 'bg',
): HelperLessonMark[] {
  if (state.open.has(id)) return [];
  const marks: HelperLessonMark[] = [];
  // The owner spoke after a finished helper, and a building helper starts again: the work was redone.
  if (building && state.pendingWords) {
    marks.push({ event: 'correction', helperId: '', role, text: state.pendingWords });
    state.pendingWords = null;
  }
  state.open.set(id, { role, description, building, kind });
  return marks;
}

function closeHelper(
  state: HelperLearnState,
  id: string,
  failed: boolean,
  summary: string,
  fallback: OpenHelper | null,
): HelperLessonMark[] {
  const known = state.open.get(id) ?? fallback;
  if (state.open.has(id)) state.open.delete(id);
  if (!known?.building) return [];
  state.buildingSettled = true;
  state.lastBuildingFailed = failed;
  // A new ending replaces a correction that was still waiting on the previous return.
  state.pendingWords = null;
  if (!failed) return [];
  const text = reusableAdvice(summary || known.description);
  if (!text) return [];
  return [{ event: 'failure', helperId: id, role: known.role, text }];
}

function onPerson(state: HelperLearnState, text: string): HelperLessonMark[] {
  // While a helper is still working, a message is steering that run, not a lesson.
  // Before the first building helper has returned, it is the opening request.
  if (buildingOpen(state) || !state.buildingSettled) return [];
  const advice = reusableAdvice(text);
  if (!advice) return [];
  if (state.lastBuildingFailed) {
    state.pendingWords = null;
    return [{ event: 'correction', helperId: '', role: '', text: advice }];
  }
  state.pendingWords = advice;
  return [];
}

function toolResults(payload: Json): { id: string; isError: boolean }[] {
  const content = record(payload.message)?.content;
  if (!Array.isArray(content)) return [];
  const out: { id: string; isError: boolean }[] = [];
  for (const block of content) {
    const row = record(block);
    if (row?.type !== 'tool_result') continue;
    const id = str(row.tool_use_id);
    if (!id) continue;
    out.push({ id, isError: row.is_error === true });
  }
  return out;
}

function agentOrTaskUses(payload: Json): { id: string; subagent_type: string; description: string }[] {
  if (payload.parent_tool_use_id) return [];
  const content = record(payload.message)?.content;
  if (!Array.isArray(content)) return [];
  const out: { id: string; subagent_type: string; description: string }[] = [];
  for (const block of content) {
    const row = record(block);
    if (!row || row.type !== 'tool_use') continue;
    const name = str(row.name);
    if (name !== 'Agent' && name !== 'Task') continue;
    const id = str(row.id);
    if (!id) continue;
    const input = record(row.input) ?? {};
    out.push({
      id,
      subagent_type: str(input.subagent_type) ?? 'agent',
      description: str(input.description) ?? '',
    });
  }
  return out;
}

/**
 * Advances `state` by one event and returns the candidates that event made.
 * Marks come out in the order the facts happened. The state is updated even
 * when the text is not advice, so a later event still sees that the helper ended.
 */
export function reduceHelperLearnEvent(state: HelperLearnState, type: string, payload: unknown): HelperLessonMark[] {
  const p = record(payload);
  if (!p) return [];

  if (type === 'system') {
    const subtype = str(p.subtype);
    if (subtype === 'task_started') {
      const id = str(p.task_id);
      if (!id || !isHelperTask(p)) return [];
      const sub = str(p.subagent_type) ?? 'agent';
      return startHelper(
        state, id, helperRoleOf(sub), str(p.description) ?? '', isBuildingHelper(sub),
        p.is_backgrounded === false ? 'fg' : 'bg',
      );
    }
    if (subtype === 'task_notification' || subtype === 'task_updated') {
      const id = str(p.task_id);
      if (!id) return [];
      const patch = record(p.patch) ?? p;
      const status = subtype === 'task_updated' ? (patch.status ?? p.status) : p.status;
      if (subtype === 'task_notification' && status !== undefined && !isDoneStatus(status)) return [];
      if (subtype === 'task_updated' && !isDoneStatus(status)) return [];
      const sub = str(p.subagent_type) ?? str(patch.subagent_type);
      const fallback = sub
        ? {
          role: helperRoleOf(sub),
          description: str(p.description) ?? str(patch.description) ?? '',
          building: isBuildingHelper(sub),
          kind: 'bg' as const,
        }
        : null;
      const summary = str(p.summary) ?? str(patch.summary) ?? '';
      return closeHelper(state, id, isFailedStatus(status), summary, fallback);
    }
    return [];
  }

  if (type === 'assistant') {
    const marks: HelperLessonMark[] = [];
    for (const use of agentOrTaskUses(p)) {
      marks.push(...startHelper(
        state, use.id, helperRoleOf(use.subagent_type), use.description,
        isBuildingHelper(use.subagent_type), 'fg',
      ));
    }
    return marks;
  }

  if (type === 'user') {
    const marks: HelperLessonMark[] = [];
    for (const result of toolResults(p)) {
      const known = state.open.get(result.id);
      if (known?.kind !== 'fg') continue;
      marks.push(...closeHelper(state, result.id, result.isError, '', null));
    }
    const text = personText(p);
    if (text) marks.push(...onPerson(state, text));
    return marks;
  }

  return [];
}

/** Replays a finished run from the start. Used by the sweep, and by tests. */
export function replayHelperEvents(events: readonly { type: string; payload: unknown }[]): HelperLessonMark[] {
  const state = emptyHelperLearnState();
  const marks: HelperLessonMark[] = [];
  for (const event of events) marks.push(...reduceHelperLearnEvent(state, event.type, event.payload));
  return marks;
}
