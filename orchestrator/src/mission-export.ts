/**
 * P22 S5 (E8) — the audit trail of ONE mission, as redacted JSON lines
 * (`timon mission export <id>`, `GET /api/missions/:id/export`).
 *
 * One line per record, in this order: `export` (format header), `mission`,
 * `task`, `event` (by id), `span` (by seq), `turn_usage` (by event id),
 * `tool_call` (host tool journal, by creation), `incident` (GA-1 episodes of
 * the mission's agent and owner overlapping its lifetime — marked `scope:
 * 'mission'` when `group_key` is this mission id, `scope: 'task'` for the
 * mission's task (`task:<id>|…`, S1 crash loops), else `scope: 'agent'` for
 * agent-wide episodes that may concern a parallel mission; never attributed
 * as belonging to this mission alone), `audit` (audit_log rows targeting the
 * mission), then `end` with the counts. A reader knows the file is whole only
 * from an `end` line with `complete: true`.
 *
 * Fail-closed redaction, on every row, whatever the write path did:
 *  - each string (object keys included, JSON columns parsed first) goes
 *    through `redactReport`, i.e. the values of the secrets-zone files and
 *    `secrets.env` (`knownSecretValues`), secret-named environment values,
 *    known token shapes, then the vault (`redactText`). Rows written before a
 *    secret was set, or by a path that never redacted, are masked here too;
 *  - a `private_read` tool call (P14 B1) keeps no output: its journal row
 *    loses `result_summary`/`result_output`, and any event or span quoting
 *    its call id loses its payload;
 *  - only allow-listed mission/task columns leave (no `source_meta`, MCP
 *    server overrides, worktree paths); audit rows leave without the IP;
 *  - a last check refuses (throws) a line that still holds a known value.
 * Nothing is read from the secrets zone except to learn what to mask; no file
 * of a home ever enters the export, only database rows.
 *
 * Size: capped at `maxBytes` (end line included). Past the cap, records are
 * counted under `omitted`, never cut halfway.
 */
import type express from 'express';
import { z } from 'zod';
import { db, dbApi, eventsArchiveAttached, generalStore, type MissionRow } from './db.js';
import { knownSecretValues, redactReport } from './host/diagnostic-report.js';
import { PRIVATE_READ_CLASS } from './context/result-store.js';
import { redactedValues } from './secrets/redact.js';
import { TIMON_HOME } from './paths.js';
import { apiError } from './api-error.js';
import {
  forbidden, isPersonAuth, rejectIfDenied, requireAuth, viewerFromRequest, type RequestAuth,
} from './users/identity.js';
import { scopedDb } from './users/scoped-db.js';
import { auditRequest } from './users/audit-actor.js';

export const MISSION_EXPORT_FORMAT = 'timon.mission-export';
export const MISSION_EXPORT_VERSION = 1;
/** Default and highest cap of one export. */
export const MISSION_EXPORT_MAX_BYTES = 32 * 1024 * 1024;
/** Smallest cap the route accepts: header, end line and a little else. */
export const MISSION_EXPORT_MIN_BYTES = 2048;
/** Room kept for the end line when the cap is reached. */
const END_RESERVE_BYTES = 1024;
/** Deeper than this, a subtree is serialised and redacted as one string. */
const MAX_DEPTH = 24;

const MISSION_COLUMNS = [
  'id', 'agent_name', 'mission', 'status', 'started_at', 'ended_at', 'exit_code', 'source_channel',
  'total_cost_usd', 'tokens_in', 'tokens_out', 'title', 'summary', 'summary_at', 'forked_from',
  'parent_mission_id', 'parent_agent', 'task_id', 'routine_id', 'backend_override', 'model_override',
  'reasoning_effort', 'permission_mode_override', 'interrupted_reason', 'trace_id', 'workflow_run_id',
  'workflow_node_id', 'owner_user_id',
] as const;
const TASK_COLUMNS = [
  'id', 'title', 'description', 'type', 'agent_name', 'status', 'priority', 'project', 'mission_id',
  'parent_task_id', 'created_at', 'updated_at', 'started_at', 'scheduled_at', 'blocked_reason',
  'blocked_reason_code', 'interrupted_reason', 'requeue_count', 'iteration', 'verification_root_id',
  'done_comment', 'done_summary', 'merged_commit_sha', 'trace_id',
] as const;
/** Environment names whose values are masked wherever they show up. */
const SECRET_ENV_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|COOKIE|AUTH/i;
const SECRET_ENV_MIN_LENGTH = 8;

export type MissionExportOptions = { maxBytes?: number; home?: string; now?: number };
export type MissionExport = { lines: string[]; bytes: number; complete: boolean };
type Row = Record<string, unknown>;
type Kind = 'task' | 'event' | 'span' | 'turn_usage' | 'tool_call' | 'incident' | 'audit';

function secretEnvValues(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === 'string' && value.length >= SECRET_ENV_MIN_LENGTH && SECRET_ENV_NAME.test(name)) out.push(value.trim());
  }
  return out;
}

function tableExists(name: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

/** The allow-listed columns the table really has (an older schema lacks some). */
function presentColumns(table: string, wanted: readonly string[]): string[] {
  const have = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
  return wanted.filter((name) => have.has(name));
}

function makeRedactor(home: string): { walk: (value: unknown) => unknown; values: readonly string[] } {
  const fileAndEnv = [...knownSecretValues(home), ...secretEnvValues(process.env)]
    .filter((value) => value.length >= SECRET_ENV_MIN_LENGTH)
    .sort((a, b) => b.length - a.length);
  const text = (value: string): string => redactReport(value, fileAndEnv);
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return text(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= MAX_DEPTH) return text(JSON.stringify(value));
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    const out: Row = {};
    for (const [key, item] of Object.entries(value as Row)) out[text(key)] = walk(item, depth + 1);
    return out;
  };
  return { walk: (value) => walk(value, 0), values: [...fileAndEnv, ...redactedValues()] };
}

/**
 * A row's JSON columns (an event payload, a span input, a tool output) parsed
 * before redaction: a secret holding a quote or a newline would not match its
 * own escaped form inside the stored text.
 */
function parseJsonColumns(row: Row): Row {
  const out: Row = {};
  for (const [key, item] of Object.entries(row)) {
    let parsed: unknown = item;
    if (typeof item === 'string' && /^\s*[[{]/.test(item)) {
      try { parsed = JSON.parse(item); } catch { parsed = item; }
    }
    out[key] = parsed;
  }
  return out;
}

/** Last guard: a known value left in a line, raw or escaped once or twice, refuses the export. */
function assertClean(line: string, values: readonly string[]): void {
  for (const value of values) {
    const once = JSON.stringify(value).slice(1, -1);
    const twice = JSON.stringify(once).slice(1, -1);
    if (line.includes(value) || line.includes(once) || line.includes(twice)) {
      throw new Error('mission export: a secret value survived redaction');
    }
  }
}

function quotesPrivateCall(row: Row, fields: readonly string[], callIds: readonly string[]): boolean {
  if (!callIds.length) return false;
  return fields.some((field) => {
    const value = row[field];
    return typeof value === 'string' && callIds.some((id) => value.includes(id));
  });
}

/** Builds the export, or `null` for an unknown mission. Access is the caller's job. */
export function buildMissionExport(missionId: string, opts: MissionExportOptions = {}): MissionExport | null {
  const missionColumns = presentColumns('missions', MISSION_COLUMNS);
  const mission = db.prepare(`SELECT ${missionColumns.join(', ')} FROM missions WHERE id = ?`).get(missionId) as Row | undefined;
  if (!mission) return null;
  const maxBytes = Math.min(Math.max(opts.maxBytes ?? MISSION_EXPORT_MAX_BYTES, MISSION_EXPORT_MIN_BYTES), MISSION_EXPORT_MAX_BYTES);
  const now = opts.now ?? Date.now();
  const redactor = makeRedactor(opts.home ?? TIMON_HOME);

  const lines: string[] = [];
  let bytes = 0;
  let full = false;
  const counts: Record<string, number> = {};
  const omitted: Record<string, number> = {};
  const serialise = (record: Row): string => {
    const line = JSON.stringify(redactor.walk(record));
    assertClean(line, redactor.values);
    return line;
  };
  const pushLine = (line: string): void => {
    lines.push(line);
    bytes += Buffer.byteLength(line, 'utf8') + 1;
  };
  pushLine(serialise({
    kind: 'export', format: MISSION_EXPORT_FORMAT, version: MISSION_EXPORT_VERSION, mission_id: missionId, exported_at: now,
  }));
  // Every record but the header and the end line counts against the cap.
  const emitRow = (kind: 'mission' | Kind, field: string, row: Row): void => {
    if (!full) {
      const line = serialise({ kind, [field]: parseJsonColumns(row) });
      if (bytes + Buffer.byteLength(line, 'utf8') + 1 + END_RESERVE_BYTES <= maxBytes) {
        pushLine(line);
        counts[kind] = (counts[kind] ?? 0) + 1;
        return;
      }
      full = true;
    }
    omitted[kind] = (omitted[kind] ?? 0) + 1;
  };

  // Private reads first: every later record is checked against their call ids.
  const hasJournal = tableExists('host_tool_calls');
  const privateCalls = hasJournal
    ? (db.prepare(`SELECT call_id FROM host_tool_calls WHERE mission_id = ? AND class = ?`).all(missionId, PRIVATE_READ_CLASS) as { call_id: string }[]).map((r) => r.call_id)
    : [];

  emitRow('mission', 'mission', mission);

  const taskColumns = presentColumns('tasks', TASK_COLUMNS);
  for (const task of db.prepare(`SELECT ${taskColumns.join(', ')} FROM tasks WHERE mission_id = ? OR id = ? ORDER BY created_at, id`)
    .iterate(missionId, (mission.task_id as string | null) ?? '') as Iterable<Row>) {
    emitRow('task', 'task', task);
  }

  const eventSql = eventsArchiveAttached()
    ? `SELECT id, type, timestamp, payload FROM events WHERE mission_id = ?
       UNION ALL SELECT id, type, timestamp, payload FROM archive.events WHERE mission_id = ? ORDER BY id ASC`
    : `SELECT id, type, timestamp, payload FROM events WHERE mission_id = ? ORDER BY id ASC`;
  const eventArgs = eventsArchiveAttached() ? [missionId, missionId] : [missionId];
  for (const event of db.prepare(eventSql).iterate(...eventArgs) as Iterable<Row>) {
    emitRow('event', 'event', quotesPrivateCall(event, ['payload'], privateCalls)
      ? { id: event.id, type: event.type, timestamp: event.timestamp, payload: null, redacted: PRIVATE_READ_CLASS }
      : event);
  }

  for (const span of db.prepare(`SELECT * FROM trace_spans WHERE mission_id = ? ORDER BY seq, started_at, id`).iterate(missionId) as Iterable<Row>) {
    emitRow('span', 'span', quotesPrivateCall(span, ['input', 'output', 'error'], privateCalls)
      ? { ...span, input: null, output: null, error: null, redacted: PRIVATE_READ_CLASS }
      : span);
  }

  if (tableExists('turn_usage')) {
    for (const turn of db.prepare(`SELECT * FROM turn_usage WHERE mission_id = ? ORDER BY event_id`).iterate(missionId) as Iterable<Row>) {
      emitRow('turn_usage', 'turn', turn);
    }
  }

  if (hasJournal) {
    for (const call of db.prepare(`SELECT * FROM host_tool_calls WHERE mission_id = ? ORDER BY created_at, call_id`).iterate(missionId) as Iterable<Row>) {
      emitRow('tool_call', 'call', call.class === PRIVATE_READ_CLASS
        ? { ...call, result_summary: null, result_output: null, redacted: PRIVATE_READ_CLASS }
        : call);
    }
  }

  const owner = mission.owner_user_id as string | null;
  if (owner && tableExists('supervision_incidents')) {
    const agent = String(mission.agent_name ?? '');
    const esc = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);
    const like = `${esc(agent)}|%`;
    // S1 crash loops are keyed by the task (dispatcher workKey `task:<id>`), not by mission or agent.
    const taskKey = mission.task_id ? `task:${String(mission.task_id)}` : null;
    const until = (mission.ended_at as number | null) ?? now;
    for (const incident of db.prepare(
      `SELECT id, signal, group_key, state, started_at, updated_at, resolved_reason FROM supervision_incidents
        WHERE owner_user_id = ? AND (group_key = ? OR group_key = ? OR group_key LIKE ? ESCAPE '\\'
              OR (? IS NOT NULL AND (group_key = ? OR group_key LIKE ? ESCAPE '\\')))
          AND started_at <= ? AND updated_at >= ?
        ORDER BY started_at, id`,
    ).iterate(
      owner, missionId, agent, like,
      taskKey, taskKey, taskKey ? `${esc(taskKey)}|%` : null,
      until, mission.started_at as number,
    ) as Iterable<Row>) {
      const key = String(incident.group_key);
      // An agent named like this mission's id stays agent-wide: the key alone cannot tell them apart.
      const scope = key === missionId && key !== agent ? 'mission'
        : taskKey && (key === taskKey || key.startsWith(`${taskKey}|`)) ? 'task'
        : 'agent';
      emitRow('incident', 'incident', { ...incident, scope });
    }
  }

  for (const entry of db.prepare(
    `SELECT id, user_id, actor, action, target, at FROM audit_log WHERE target = ? OR target = ? ORDER BY at, id`,
  ).iterate(missionId, `mission:${missionId}`) as Iterable<Row>) {
    emitRow('audit', 'entry', entry);
  }

  const end: Row = { kind: 'end', complete: !full, counts };
  if (full) Object.assign(end, { reason: 'size_cap', max_bytes: maxBytes, omitted });
  pushLine(serialise(end));
  return { lines, bytes, complete: !full };
}

/**
 * Who may export a mission. Seeing it is not enough (a `:read:all` grant sees
 * every mission): a mission token exports only its own mission, a token bound
 * to no mission only as a superadmin, a person only the missions they own
 * (superadmin: any). Same rule as showing media in a mission (SUG-0008).
 *
 * One exception: the General's mission token exports every mission of the
 * General's owner. The General plans the person's work, so it has to read the
 * results of all of their missions; a worker mission stays on its own. The
 * owner comes from the General mission's own row; with no owner on either side
 * (an install without accounts) both missions belong to the one person.
 */
export function mayExportMission(auth: RequestAuth | undefined, mission: Pick<MissionRow, 'id' | 'owner_user_id'>): boolean {
  if (!auth) return false;
  if (auth.kind === 'api-token') {
    if (auth.missionId) {
      if (auth.missionId === mission.id) return true;
      if (!generalStore.isGeneralMission(auth.missionId)) return false;
      const general = dbApi.getMission(auth.missionId);
      return general !== undefined && (general.owner_user_id ?? null) === (mission.owner_user_id ?? null);
    }
    return auth.isSuperadmin;
  }
  if (auth.isSuperadmin) return true;
  return isPersonAuth(auth) && auth.user !== null && mission.owner_user_id === auth.user.id;
}

const ParamsSchema = z.object({ id: z.string().min(1).max(200) });
const QuerySchema = z.object({
  max_bytes: z.coerce.number().int().min(MISSION_EXPORT_MIN_BYTES).max(MISSION_EXPORT_MAX_BYTES).optional(),
}).strict();

export function registerMissionExportRoutes(app: express.IRouter): void {
  app.get('/api/missions/:id/export', (req, res) => {
    if (!requireAuth(req, res)) return;
    if (rejectIfDenied(req, res, 'missions:read')) return;
    const params = ParamsSchema.safeParse(req.params);
    const query = QuerySchema.safeParse(req.query);
    if (!params.success || !query.success) {
      const issues = [...(params.error?.issues ?? []), ...(query.error?.issues ?? [])];
      res.status(400).json({ ...apiError('invalid_query', 'invalid query'), issues: issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
      return;
    }
    // Someone else's mission the viewer cannot see answers like an absent one.
    const mission = scopedDb(viewerFromRequest(req)).getMission(params.data.id);
    if (!mission) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    if (!mayExportMission(req.auth, mission)) {
      forbidden(req, res, { kind: 'scope', reason: 'only the mission owner (or its own mission token, or the General of the owner) can export a mission' });
      return;
    }
    let result: MissionExport | null;
    try {
      result = buildMissionExport(mission.id, { maxBytes: query.data.max_bytes });
    } catch {
      // Fail closed: never a partial or unredacted body.
      res.status(500).json(apiError('mission_export_failed', 'the export could not be redacted safely'));
      return;
    }
    if (!result) {
      res.status(404).json(apiError('mission_not_found', 'mission not found'));
      return;
    }
    auditRequest(req, 'mission.export', mission.id);
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="mission-${mission.id.replace(/[^A-Za-z0-9_-]/g, '_')}.jsonl"`);
    res.setHeader('cache-control', 'no-store');
    res.send(`${result.lines.join('\n')}\n`);
  });
}
