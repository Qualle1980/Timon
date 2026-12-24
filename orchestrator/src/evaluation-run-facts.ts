/**
 * Reads the measurable facts of one General run: a mission of the main agent
 * in which at least one building helper (`bauer` or `helfer`) ran.
 *
 * Every figure comes from the mission's stored events and columns the daemon
 * itself filled. A figure the stream does not hold is null, never 0. The
 * reader's pure twin is `evaluation-run-rubric.ts`.
 */
import { isHumanInput } from './agent-pair-breaker.js';
import { db, dbApi, type MissionRow } from './db.js';
import type { RunFacts } from './evaluation-run-rubric.js';
import { contextTokensOfAssistant } from './general-context-window.js';
import { mainConversationRow } from './general-permission-ceiling.js';
import { mainAgentName } from './main-agent.js';
import { initTurnUsage } from './turn-usage.js';

initTurnUsage(db);

/** The last N ended runs of the same owner that ended before this one form the baseline. */
const BASELINE_LIMIT = 30;
const TITLE_MAX = 120;
const BUILDING_ROLES: ReadonlySet<string> = new Set(['bauer', 'helfer']);
const KNOWN_ROLES = ['bauer', 'helfer', 'leser', 'recherche', 'pruefer', 'planer'] as const;

type Json = Record<string, unknown>;
const record = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function titleOf(text: string): string {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  return first.length <= TITLE_MAX ? first : first.slice(0, TITLE_MAX);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Role name of a sub-agent type (`frontend-pruefer` → `pruefer`). */
export function helperRoleOf(subagentType: string): string {
  const t = subagentType.trim().toLowerCase();
  for (const role of KNOWN_ROLES) {
    if (t === role || t.endsWith(`-${role}`)) return role;
  }
  return t || 'agent';
}

/** True when the helper is a building one: the mission is then a run. */
export function isBuildingHelper(subagentType: string): boolean {
  return BUILDING_ROLES.has(helperRoleOf(subagentType));
}

function isDoneStatus(status: unknown): boolean {
  const s = typeof status === 'string' ? status.toLowerCase() : '';
  return s === 'completed' || s === 'failed' || s === 'cancelled' || s === 'canceled' || s === 'error'
    || s === 'stopped' || s === 'killed';
}

/** The stream reports shell commands as tasks too; a record without a type is an older helper. */
function isHelperTask(task: Json): boolean {
  const type = str(task.task_type);
  return type === null || type === 'local_agent';
}

function isFailedStatus(status: unknown): boolean {
  const s = typeof status === 'string' ? status.toLowerCase() : '';
  return s === 'failed' || s === 'error';
}

type HelperSpan = {
  id: string;
  role: string;
  description: string;
  startedAt: number;
  endedAt: number | null;
  failed: boolean;
  building: boolean;
  kind: 'fg' | 'bg';
};

type MinuteBuckets = {
  minutesIdle: number;
  minutesOne: number;
  minutesTwo: number;
  minutesMany: number;
};

type Span = { startedAt: number; endedAt: number };

/**
 * When the run waited for the person: from the end of a turn to the next sign of one, less the
 * time a helper still worked in the background. The chat was open, nobody was at work.
 */
export function waitingSpans(events: readonly StoredEvent[], helpers: readonly Span[], to: number): Span[] {
  const gaps: Span[] = [];
  let since: number | null = null;
  for (const row of events) {
    if (row.timestamp >= to) break;
    if (row.type === 'result') since ??= row.timestamp;
    else if (since !== null && (row.type === 'user' || row.type === 'assistant')) {
      gaps.push({ startedAt: since, endedAt: row.timestamp });
      since = null;
    }
  }
  if (since !== null) gaps.push({ startedAt: since, endedAt: to });
  const busy = [...helpers].sort((a, b) => a.startedAt - b.startedAt);
  return gaps.flatMap((gap) => {
    const free: Span[] = [];
    let at = gap.startedAt;
    for (const h of busy) {
      if (h.endedAt <= at || h.startedAt >= gap.endedAt) continue;
      if (h.startedAt > at) free.push({ startedAt: at, endedAt: h.startedAt });
      at = Math.max(at, h.endedAt);
    }
    if (at < gap.endedAt) free.push({ startedAt: at, endedAt: gap.endedAt });
    return free;
  });
}

/**
 * Whole minutes of the run `[from, to)` with 0 / 1 / 2 / 3+ helpers active.
 * Minutes are counted from the run's own start, not the wall clock. A minute
 * spent wholly waiting for the person counts nowhere.
 */
export function concurrencyMinutes(
  spans: readonly Span[],
  from: number,
  to: number,
  waiting: readonly Span[] = [],
): MinuteBuckets {
  const empty = { minutesIdle: 0, minutesOne: 0, minutesTwo: 0, minutesMany: 0 };
  if (!(to > from)) return empty;
  const minuteCount = Math.max(1, Math.ceil((to - from) / 60_000));
  for (let m = 0; m < minuteCount; m += 1) {
    const minuteStart = from + m * 60_000;
    const minuteEnd = Math.min(to, minuteStart + 60_000);
    if (!(minuteEnd > minuteStart)) continue;
    let active = 0;
    for (const span of spans) {
      if (span.startedAt < minuteEnd && span.endedAt > minuteStart) active += 1;
    }
    if (active <= 0 && waiting.some((w) => w.startedAt <= minuteStart && w.endedAt >= minuteEnd)) continue;
    if (active <= 0) empty.minutesIdle += 1;
    else if (active === 1) empty.minutesOne += 1;
    else if (active === 2) empty.minutesTwo += 1;
    else empty.minutesMany += 1;
  }
  return empty;
}

type StoredEvent = { type: string; timestamp: number; payload: string };

function parsePayload(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return null; }
}

function agentOrTaskUses(payload: Json): { id: string; subagent_type: string; description: string }[] {
  if (payload.parent_tool_use_id) return [];
  const content = record(payload.message)?.content;
  if (!Array.isArray(content)) return [];
  const out: { id: string; subagent_type: string; description: string }[] = [];
  for (const b of content) {
    const block = record(b);
    if (!block || block.type !== 'tool_use') continue;
    const name = str(block.name);
    if (name !== 'Agent' && name !== 'Task') continue;
    const id = str(block.id);
    if (!id) continue;
    const input = record(block.input) ?? {};
    out.push({
      id,
      subagent_type: str(input.subagent_type) ?? 'agent',
      description: str(input.description) ?? '',
    });
  }
  return out;
}

function toolResults(payload: Json): { id: string; isError: boolean }[] {
  const content = record(payload.message)?.content;
  if (!Array.isArray(content)) return [];
  const out: { id: string; isError: boolean }[] = [];
  for (const b of content) {
    const block = record(b);
    if (block?.type !== 'tool_result') continue;
    const id = str(block.tool_use_id);
    if (!id) continue;
    out.push({ id, isError: block.is_error === true });
  }
  return out;
}

function personText(payload: unknown): string | null {
  if (!isHumanInput(payload)) return null;
  const content = record(record(payload)?.message)?.content;
  if (typeof content === 'string') return content.trim() || null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const b of content) {
    const block = record(b);
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.length > 0 ? parts.join('\n') : null;
}

/**
 * Reconstructs every helper that started in the mission's stored events.
 * A helper without an end notification ends at `missionEnd` (not failed).
 * A helper that was resumed yields one span per start, all with the same id.
 */
export function helpersFromEvents(
  events: readonly StoredEvent[],
  missionEnd: number | null,
): HelperSpan[] {
  const open = new Map<string, HelperSpan>();
  const done: HelperSpan[] = [];

  // One helper shows up as the `Agent` call, in the background list and as
  // `task_started`. Where the last one exists, it alone counts.
  const startedTasks = new Set<string>();
  const startedCalls = new Set<string>();
  for (const row of events) {
    if (row.type !== 'system') continue;
    const p = record(parsePayload(row.payload));
    if (!p || p.subtype !== 'task_started' || !isHelperTask(p)) continue;
    const taskId = str(p.task_id);
    if (!taskId) continue;
    startedTasks.add(taskId);
    const call = str(p.tool_use_id);
    if (call) startedCalls.add(call);
  }

  const close = (id: string, at: number, failed: boolean): void => {
    const span = open.get(id);
    if (!span) return;
    open.delete(id);
    done.push({ ...span, endedAt: at, failed: span.failed || failed });
  };

  for (const row of events) {
    const payload = parsePayload(row.payload);
    const p = record(payload);
    if (!p) continue;

    if (row.type === 'system') {
      const subtype = str(p.subtype);
      if (subtype === 'task_started') {
        const taskId = str(p.task_id);
        if (!taskId || open.has(taskId) || !isHelperTask(p)) continue;
        const sub = str(p.subagent_type) ?? 'agent';
        open.set(taskId, {
          id: taskId,
          role: helperRoleOf(sub),
          description: str(p.description) ?? '',
          startedAt: row.timestamp,
          endedAt: null,
          failed: false,
          building: isBuildingHelper(sub),
          kind: p.is_backgrounded === false ? 'fg' : 'bg',
        });
        continue;
      }
      if (subtype === 'task_progress' || subtype === 'task_updated') {
        const taskId = str(p.task_id);
        if (!taskId) continue;
        const patch = record(p.patch) ?? p;
        const status = patch.status ?? p.status;
        if (isDoneStatus(status)) close(taskId, row.timestamp, isFailedStatus(status));
        continue;
      }
      if (subtype === 'task_notification') {
        const taskId = str(p.task_id);
        if (!taskId) continue;
        if (p.status === undefined || isDoneStatus(p.status)) {
          close(taskId, row.timestamp, isFailedStatus(p.status));
        }
        continue;
      }
      if (subtype === 'background_tasks_changed' && Array.isArray(p.tasks)) {
        const live = new Set<string>();
        for (const raw of p.tasks) {
          const t = record(raw);
          if (!t) continue;
          const taskId = str(t.task_id);
          if (!taskId) continue;
          live.add(taskId);
          if (open.has(taskId) || startedTasks.has(taskId) || !isHelperTask(t)) continue;
          const sub = str(t.subagent_type) ?? 'agent';
          open.set(taskId, {
            id: taskId,
            role: helperRoleOf(sub),
            description: str(t.description) ?? '',
            startedAt: finite(t.start_time) ?? row.timestamp,
            endedAt: null,
            failed: false,
            building: isBuildingHelper(sub),
            kind: 'bg',
          });
        }
        for (const [id, span] of [...open.entries()]) {
          if (span.kind === 'bg' && !live.has(id)) close(id, row.timestamp, false);
        }
      }
      continue;
    }

    if (row.type === 'assistant') {
      for (const use of agentOrTaskUses(p)) {
        if (open.has(use.id) || startedCalls.has(use.id)) continue;
        open.set(use.id, {
          id: use.id,
          role: helperRoleOf(use.subagent_type),
          description: use.description,
          startedAt: row.timestamp,
          endedAt: null,
          failed: false,
          building: isBuildingHelper(use.subagent_type),
          kind: 'fg',
        });
      }
      continue;
    }

    if (row.type === 'user') {
      for (const result of toolResults(p)) {
        const span = open.get(result.id);
        if (span?.kind === 'fg') close(result.id, row.timestamp, result.isError);
      }
      continue;
    }

    if (row.type === 'result') {
      for (const [id, span] of [...open.entries()]) {
        if (span.kind === 'fg') close(id, row.timestamp, false);
      }
    }
  }

  for (const span of open.values()) {
    done.push({
      ...span,
      endedAt: missionEnd,
      // Still open at mission end without a failed status: not a failure.
      failed: span.failed,
    });
  }
  return done.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

/**
 * When the run last did something: an answer, a turn's end or a helper's sign
 * of life. A conversation left open afterwards is not working time.
 */
function lastWorkAt(events: readonly StoredEvent[], from: number, endedAt: number): number {
  let last: number | null = null;
  for (const row of events) {
    if (row.timestamp < from || row.timestamp > endedAt) continue;
    const works = row.type === 'assistant' || row.type === 'result'
      || (row.type === 'system' && (str(record(parsePayload(row.payload))?.subtype) ?? '').startsWith('task_'));
    if (works) last = Math.max(last ?? 0, row.timestamp);
  }
  return last ?? endedAt;
}

function peakContextOf(events: readonly StoredEvent[], from: number, to: number): number | null {
  let peak = 0;
  for (const row of events) {
    if (row.timestamp < from || row.timestamp > to) continue;
    if (row.type !== 'assistant' && row.type !== 'context_compacted') continue;
    const payload = parsePayload(row.payload);
    if (row.type === 'assistant') {
      peak = Math.max(peak, contextTokensOfAssistant(payload) ?? 0);
    } else {
      const before = record(payload)?.before_tokens;
      if (typeof before === 'number' && Number.isFinite(before)) peak = Math.max(peak, before);
    }
  }
  return peak > 0 ? peak : null;
}

function costOf(missionId: string, from: number, to: number): number | null {
  const row = db.prepare(
    `SELECT COUNT(*) AS n, COUNT(cost_usd) AS known, SUM(cost_usd) AS cost
       FROM turn_usage WHERE mission_id = ? AND ts BETWEEN ? AND ?`,
  ).get(missionId, from, to) as { n: number; known: number; cost: number | null };
  if (row.n === 0) {
    // Fall back to the mission's own total when no turn rows exist.
    const mission = dbApi.getMission(missionId);
    return mission?.total_cost_usd ?? null;
  }
  return row.known === row.n ? row.cost : null;
}

function toolErrorsOf(missionId: string): number | null {
  const row = db.prepare(
    `SELECT errors FROM mission_span_totals WHERE mission_id = ?`,
  ).get(missionId) as { errors: number } | undefined;
  return row ? row.errors : null;
}

function personMessagesOf(events: readonly StoredEvent[]): { count: number; first: string | null } {
  let count = 0;
  let first: string | null = null;
  for (const row of events) {
    if (row.type !== 'user') continue;
    const text = personText(parsePayload(row.payload));
    if (text === null) continue;
    count += 1;
    if (first === null) first = text;
  }
  return { count, first };
}

/**
 * The two figures an earlier run contributes to a baseline. They depend on the stored events of
 * an ended mission only, never on the clock, so one reading serves every later run of the sweep.
 */
export type BaselineSample = { msToFirstBuilder: number | null; durationMs: number | null };

/** Samples read so far, by mission id; `null` marks a mission that is no run. One sweep owns one. */
export type BaselineCache = Map<string, BaselineSample | null>;

function* baselineOf(mission: MissionRow, endAt: number, cache: BaselineCache | undefined): Generator<void, RunFacts['baseline']> {
  const candidates = db.prepare(
    `SELECT id, ended_at FROM missions
      WHERE id <> ? AND owner_user_id IS ? AND ended_at IS NOT NULL AND ended_at < ?
        AND lower(agent_name) = lower(?)
        AND parent_mission_id IS NULL AND task_id IS NULL AND routine_id IS NULL
        AND workflow_run_id IS NULL
        AND (source_channel IS NULL OR source_channel NOT IN ('dispatcher','agent','routine','workflow','wake','librarian','fork','system'))
      ORDER BY ended_at DESC LIMIT ?`,
  ).all(mission.id, mission.owner_user_id, endAt, mission.agent_name, BASELINE_LIMIT * 3) as {
    id: string;
    ended_at: number;
  }[];

  const firstBuilders: number[] = [];
  const totals: number[] = [];
  for (const row of candidates) {
    if (firstBuilders.length >= BASELINE_LIMIT && totals.length >= BASELINE_LIMIT) break;
    let sample = cache?.get(row.id);
    if (sample === undefined) {
      const facts = yield* readRunFactsSteps(row.id, { now: row.ended_at, skipBaseline: true, baselineCache: cache });
      sample = facts && facts.endedAt !== null
        ? { msToFirstBuilder: facts.msToFirstBuilder, durationMs: facts.durationMs }
        : null;
      cache?.set(row.id, sample);
      // One mission's events are the unit of work: let the sweep give the event loop a turn.
      yield;
    }
    if (!sample) continue;
    if (sample.msToFirstBuilder != null && firstBuilders.length < BASELINE_LIMIT) {
      firstBuilders.push(sample.msToFirstBuilder);
    }
    if (sample.durationMs != null && totals.length < BASELINE_LIMIT) {
      totals.push(sample.durationMs);
    }
  }
  return {
    medianMsToFirstBuilder: median(firstBuilders),
    samplesToFirstBuilder: firstBuilders.length,
    medianMsTotal: median(totals),
    samplesTotal: totals.length,
  };
}

export type ReadRunFactsOpts = {
  now?: number;
  /** Skip the baseline query (used while building baselines). */
  skipBaseline?: boolean;
  /** Where a sweep keeps what it read of ended missions, so no mission is read twice for baselines. */
  baselineCache?: BaselineCache;
};

/**
 * Facts of the mission `missionId` as a General run. Null when it is not the
 * main agent's conversation, has no building helper, or does not exist.
 * `endedAt` is null while the mission still runs.
 */
export function readRunFacts(missionId: string, opts: ReadRunFactsOpts = {}): RunFacts | null {
  return drive(readRunFactsSteps(missionId, opts));
}

/** Runs a generator to its end without ever giving the event loop a turn. */
export function drive<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * `readRunFacts` as steps: it yields between the earlier missions of the baseline, so a sweep can
 * hand the event loop a turn there. The result is the same however the steps are driven.
 */
export function* readRunFactsSteps(missionId: string, opts: ReadRunFactsOpts = {}): Generator<void, RunFacts | null> {
  const mission = dbApi.getMission(missionId);
  if (!mission) return null;
  if (!mainConversationRow(mission, mainAgentName)) {
    if (mission.ended_at !== null) opts.baselineCache?.set(mission.id, null);
    return null;
  }

  const events = dbApi.scanMissionEvents(missionId, {
    where: `type IN ('system', 'assistant', 'user', 'result', 'context_compacted')`,
    order: 'ASC',
    columns: 'type, timestamp, payload',
  }) as StoredEvent[];

  const helpers = helpersFromEvents(events, mission.ended_at);
  if (!helpers.some((h) => h.building)) {
    if (mission.ended_at !== null) opts.baselineCache?.set(mission.id, null);
    return null;
  }

  const now = opts.now ?? Date.now();
  const endedAt = mission.ended_at;
  const until = endedAt ?? now;
  const workedUntil = endedAt === null ? until : lastWorkAt(events, mission.started_at, endedAt);
  const people = personMessagesOf(events);

  const helpersByRole: Record<string, number> = {};
  let msToFirstBuilder: number | null = null;
  const counted = new Set<string>();
  const failed = new Set<string>();
  for (const h of helpers) {
    if (!counted.has(h.id)) helpersByRole[h.role] = (helpersByRole[h.role] ?? 0) + 1;
    counted.add(h.id);
    if (h.failed) failed.add(h.id);
    if (h.building && msToFirstBuilder === null) {
      msToFirstBuilder = Math.max(0, h.startedAt - mission.started_at);
    }
  }

  const closedSpans = helpers
    .filter((h): h is HelperSpan & { endedAt: number } => h.endedAt !== null)
    .map((h) => ({ startedAt: h.startedAt, endedAt: h.endedAt }));
  const waiting = endedAt === null ? [] : waitingSpans(events, closedSpans, workedUntil);
  const waitedMs = waiting.reduce((sum, w) => sum + w.endedAt - w.startedAt, 0);
  const durationMs = Math.max(0, workedUntil - mission.started_at - waitedMs);
  const minutes = endedAt === null
    ? { minutesIdle: null, minutesOne: null, minutesTwo: null, minutesMany: null }
    : concurrencyMinutes(closedSpans, mission.started_at, workedUntil, waiting);

  if (endedAt !== null) opts.baselineCache?.set(mission.id, { msToFirstBuilder, durationMs });

  const titleSource = (mission.title?.trim() || people.first || '').trim();

  return {
    missionId: mission.id,
    title: titleOf(titleSource || 'Untitled run'),
    project: mission.memory_project && mission.memory_project.length > 0 ? mission.memory_project : null,
    ownerUserId: mission.owner_user_id,
    agent: mission.agent_name,
    startedAt: mission.started_at,
    endedAt,
    durationMs: endedAt === null ? null : durationMs,
    helpersByRole,
    helperCalls: counted.size,
    failedHelpers: failed.size,
    minutesIdle: minutes.minutesIdle,
    minutesOne: minutes.minutesOne,
    minutesTwo: minutes.minutesTwo,
    minutesMany: minutes.minutesMany,
    msToFirstBuilder,
    personMessages: people.count,
    toolErrors: toolErrorsOf(mission.id),
    costUsd: costOf(mission.id, mission.started_at, until),
    peakContext: peakContextOf(events, mission.started_at, until),
    baseline: opts.skipBaseline || endedAt === null
      ? {
          medianMsToFirstBuilder: null,
          samplesToFirstBuilder: 0,
          medianMsTotal: null,
          samplesTotal: 0,
        }
      : yield* baselineOf(mission, endedAt, opts.baselineCache),
  };
}

/**
 * Ended main-agent missions that ended at or after `sinceMs`, oldest first, before anyone has
 * looked at what their helpers were. A still-running mission is never listed.
 */
export function finishedMainMissions(sinceMs: number): MissionRow[] {
  const main = mainAgentName();
  if (!main) return [];
  return db.prepare(
    `SELECT * FROM missions
      WHERE lower(agent_name) = lower(?) AND ended_at IS NOT NULL AND ended_at >= ?
        AND parent_mission_id IS NULL AND task_id IS NULL AND routine_id IS NULL
        AND workflow_run_id IS NULL
        AND (source_channel IS NULL OR source_channel NOT IN ('dispatcher','agent','routine','workflow','wake','librarian','fork','system'))
      ORDER BY ended_at ASC`,
  ).all(main, sinceMs) as MissionRow[];
}

/** True when a building helper ran in the mission (reads its stored events once). */
export function ranBuildingHelper(m: MissionRow): boolean {
  const events = dbApi.scanMissionEvents(m.id, {
    where: `type IN ('system', 'assistant')`,
    order: 'ASC',
    columns: 'type, timestamp, payload',
  }) as StoredEvent[];
  return helpersFromEvents(events, m.ended_at).some((h) => h.building);
}

/**
 * Ended main-agent missions that ran at least one building helper and ended at
 * or after `sinceMs`, oldest first. A still-running mission is never listed.
 */
export function listFinishedRuns(sinceMs: number, now: number = Date.now()): string[] {
  void now;
  return finishedMainMissions(sinceMs).filter(ranBuildingHelper).map((m) => m.id);
}
