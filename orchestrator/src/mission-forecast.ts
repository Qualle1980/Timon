/**
 * Worker mission duration samples and end-time forecasts for the Jobs card.
 *
 * When a worker mission ends successfully, TIMON stores its duration with the
 * features it already knows (task type, backend, model, size class). A running
 * worker mission then gets `estimated_end_at` from the median of the last ≥3
 * matching samples (type+size, else type alone). With fewer than 3 hits, a
 * General estimate parsed from the brief wins; otherwise there is no forecast.
 *
 * General conversations and wake-loop missions are never sampled or forecast.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { bus, type BusEvent } from './bus.js';
import { db, dbApi, generalStore, type MissionRow, type TaskType } from './db.js';

export const SIZE_CLASSES = ['S', 'M', 'L'] as const;
export type SizeClass = (typeof SIZE_CLASSES)[number];

export type EstimateSource = 'general' | 'history';

export type MissionDurationSample = {
  id: string;
  mission_id: string;
  task_type: string;
  backend: string | null;
  model: string | null;
  size_class: SizeClass;
  duration_ms: number;
  ended_at: number;
  owner_user_id: string | null;
};

export type MissionForecast = {
  estimated_end_at: number;
  estimate_source: EstimateSource;
  /** Duration used for the forecast (ms). */
  duration_ms: number;
};

/** Brief / package text shorter than this is size S. */
export const SIZE_S_MAX_CHARS = 2_000;
/** Brief / package text up to this (inclusive) is size M; above is L. */
export const SIZE_M_MAX_CHARS = 8_000;

/** How many recent samples to consider when picking a median. */
const HISTORY_WINDOW = 20;
/** Minimum matching samples before a history forecast is offered. */
export const MIN_HISTORY_SAMPLES = 3;

/**
 * Additive schema: an older daemon ignores the table. Not a destructive
 * migration — leave DESTRUCTIVE_MIGRATIONS alone.
 */
export function ensureMissionDurationSchema(database: Database.Database): void {
  database.exec(`
CREATE TABLE IF NOT EXISTS mission_duration_samples (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  backend TEXT,
  model TEXT,
  size_class TEXT NOT NULL CHECK (size_class IN ('S', 'M', 'L')),
  duration_ms INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  owner_user_id TEXT
)`);
  const have = new Set(
    (database.prepare(`PRAGMA table_info(mission_duration_samples)`).all() as { name: string }[])
      .map((c) => c.name),
  );
  const additions: Array<[string, string]> = [
    ['backend', 'backend TEXT'],
    ['model', 'model TEXT'],
    ['owner_user_id', 'owner_user_id TEXT'],
  ];
  for (const [name, ddl] of additions) {
    if (!have.has(name)) database.exec(`ALTER TABLE mission_duration_samples ADD COLUMN ${ddl}`);
  }
  database.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_mission_duration_mission
       ON mission_duration_samples(mission_id)`,
  );
  database.exec(
    `CREATE INDEX IF NOT EXISTS idx_mission_duration_type_size_ended
       ON mission_duration_samples(task_type, size_class, ended_at DESC)`,
  );
  database.exec(
    `CREATE INDEX IF NOT EXISTS idx_mission_duration_type_ended
       ON mission_duration_samples(task_type, ended_at DESC)`,
  );
}

ensureMissionDurationSchema(db);

const latestTurn = db.prepare(
  `SELECT backend, used_model, requested_model FROM turn_usage
    WHERE mission_id = ? ORDER BY event_id DESC LIMIT 1`,
);

const selectByMission = db.prepare(
  `SELECT * FROM mission_duration_samples WHERE mission_id = ?`,
);

const insertSample = db.prepare(
  `INSERT OR IGNORE INTO mission_duration_samples (
      id, mission_id, task_type, backend, model, size_class,
      duration_ms, ended_at, owner_user_id
    ) VALUES (
      @id, @mission_id, @task_type, @backend, @model, @size_class,
      @duration_ms, @ended_at, @owner_user_id
    )`,
);

const selectRecentByTypeSize = db.prepare(
  `SELECT duration_ms FROM mission_duration_samples
    WHERE task_type = ? AND size_class = ?
    ORDER BY ended_at DESC, id DESC LIMIT ?`,
);

const selectRecentByType = db.prepare(
  `SELECT duration_ms FROM mission_duration_samples
    WHERE task_type = ?
    ORDER BY ended_at DESC, id DESC LIMIT ?`,
);

const selectPlanPackage = db.prepare(
  `SELECT text, acceptance FROM project_todo
    WHERE promoted_task_id = ? AND plan_id IS NOT NULL LIMIT 1`,
);

function textOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '') return null;
  return value;
}

/** Map a character count onto S / M / L. */
export function sizeClassFromLength(chars: number): SizeClass {
  const n = Number.isFinite(chars) ? Math.max(0, Math.floor(chars)) : 0;
  if (n <= SIZE_S_MAX_CHARS) return 'S';
  if (n <= SIZE_M_MAX_CHARS) return 'M';
  return 'L';
}

/**
 * Size of a mission: plan-package text (+ acceptance) when the task was
 * promoted from a plan, otherwise the mission brief's character length.
 */
export function sizeClassForMission(mission: MissionRow, taskId: string | null): SizeClass {
  if (taskId) {
    const pack = selectPlanPackage.get(taskId) as { text: string; acceptance: string | null } | undefined;
    if (pack) {
      const acceptance = typeof pack.acceptance === 'string' ? pack.acceptance : '';
      return sizeClassFromLength(pack.text.length + acceptance.length);
    }
  }
  return sizeClassFromLength(mission.mission.length);
}

/**
 * True when this mission must never enter the duration ledger or receive a
 * forecast: the General's conversation, or a wake-loop tick.
 */
export function isForecastExcluded(mission: MissionRow): boolean {
  if (mission.source_channel === 'wake') return true;
  if (generalStore.isGeneralMission(mission.id)) return true;
  return false;
}

/** Ordinary median of a non-empty list (mean of the two central values when even). */
export function medianDuration(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (left === undefined || right === undefined) return null;
  return (left + right) / 2;
}

/**
 * Parse a duration (ms) from a General estimate line or brief.
 * Accepts forms such as `ca. 45 Min`, `about 1.5 hours`, `Estimate: 20m`,
 * and the General's estimate label with minutes or hours. Steps alone are
 * not a duration.
 */
export function parseGeneralEstimateMs(text: string): number | null {
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  // The General's estimate label uses a German spelling; written with an escape
  // so the source stays ASCII for the english-* guards.
  const estimateLabel = 'Einsch\u00e4tzung';
  const labelRe = new RegExp(`^\\s*(${estimateLabel}|Estimate|ETA)\\s*[:：]`, 'i');
  const labelWordRe = new RegExp(`\\b(${estimateLabel}|Estimate|ETA)\\b`, 'i');
  const estimateLines = lines.filter((line) => labelRe.test(line) || labelWordRe.test(line));
  const haystacks = estimateLines.length > 0 ? estimateLines : [text];
  for (const hay of haystacks) {
    const match = hay.match(
      /(?:ca\.?|about|approx\.?|~)?\s*(\d+(?:[.,]\d+)?)\s*(min(?:ute)?s?|Min(?:uten)?\.?|m\b|h(?:ours?|r)?|Stunden?|Std\.?)/i,
    );
    if (!match) continue;
    const raw = match[1]!.replace(',', '.');
    const amount = Number(raw);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const unit = match[2]!.toLowerCase();
    if (unit.startsWith('h') || unit.startsWith('st')) {
      return Math.round(amount * 3_600_000);
    }
    return Math.round(amount * 60_000);
  }
  return null;
}

type TurnHint = {
  backend: string | null;
  used_model: string | null;
  requested_model: string | null;
};

function featuresOf(mission: MissionRow): {
  taskType: string;
  backend: string | null;
  model: string | null;
  sizeClass: SizeClass;
} {
  const task = mission.task_id ? dbApi.getTask(mission.task_id) : null;
  const turn = latestTurn.get(mission.id) as TurnHint | undefined;
  const taskType = (task?.type as TaskType | undefined) ?? 'chore';
  return {
    taskType,
    backend: textOrNull(turn?.backend)
      ?? textOrNull(mission.backend_override)
      ?? textOrNull(task?.backend_override),
    model: textOrNull(turn?.used_model)
      ?? textOrNull(mission.model_override)
      ?? textOrNull(task?.model_override)
      ?? textOrNull(turn?.requested_model),
    sizeClass: sizeClassForMission(mission, mission.task_id),
  };
}

/**
 * Record a successful worker mission's duration. NULL when excluded, not
 * completed, missing end/start, or already stored. A second call returns the
 * stored row.
 */
export function recordMissionDuration(missionId: string, now = Date.now()): MissionDurationSample | null {
  const already = selectByMission.get(missionId) as MissionDurationSample | undefined;
  if (already) return already;

  const mission = dbApi.getMission(missionId);
  if (!mission) return null;
  if (isForecastExcluded(mission)) return null;
  if (mission.status !== 'completed') return null;

  const endedAt = typeof mission.ended_at === 'number' && Number.isFinite(mission.ended_at)
    ? mission.ended_at
    : now;
  const durationMs = endedAt - mission.started_at;
  if (!Number.isFinite(durationMs) || durationMs < 0) return null;

  const feat = featuresOf(mission);
  const row: MissionDurationSample = {
    id: randomUUID(),
    mission_id: mission.id,
    task_type: feat.taskType,
    backend: feat.backend,
    model: feat.model,
    size_class: feat.sizeClass,
    duration_ms: Math.round(durationMs),
    ended_at: endedAt,
    owner_user_id: mission.owner_user_id,
  };
  insertSample.run(row);
  return (selectByMission.get(missionId) as MissionDurationSample | undefined) ?? null;
}

/** Side record: never fails the mission-complete path. */
export function recordMissionDurationSafely(missionId: string): void {
  try {
    recordMissionDuration(missionId);
  } catch (err) {
    console.error(`[mission-forecast] could not record duration for ${missionId}: ${(err as Error).message}`);
  }
}

function historyDurationMs(taskType: string, sizeClass: SizeClass): number | null {
  const typedSized = (selectRecentByTypeSize.all(taskType, sizeClass, HISTORY_WINDOW) as { duration_ms: number }[])
    .map((r) => r.duration_ms)
    .filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0);
  if (typedSized.length >= MIN_HISTORY_SAMPLES) return medianDuration(typedSized);

  const typed = (selectRecentByType.all(taskType, HISTORY_WINDOW) as { duration_ms: number }[])
    .map((r) => r.duration_ms)
    .filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0);
  if (typed.length >= MIN_HISTORY_SAMPLES) return medianDuration(typed);
  return null;
}

/**
 * Forecast for a running worker mission. History (≥3 samples) beats a General
 * estimate; with neither, returns null. Excluded missions always return null.
 */
export function forecastMissionEnd(mission: MissionRow, now = Date.now()): MissionForecast | null {
  if (mission.status !== 'running') return null;
  if (isForecastExcluded(mission)) return null;

  const feat = featuresOf(mission);
  const fromHistory = historyDurationMs(feat.taskType, feat.sizeClass);
  if (fromHistory != null && Number.isFinite(fromHistory) && fromHistory >= 0) {
    return {
      estimated_end_at: mission.started_at + Math.round(fromHistory),
      estimate_source: 'history',
      duration_ms: Math.round(fromHistory),
    };
  }

  const task = mission.task_id ? dbApi.getTask(mission.task_id) : null;
  const brief = [mission.mission, task?.description ?? '', task?.title ?? ''].join('\n');
  const fromGeneral = parseGeneralEstimateMs(brief);
  if (fromGeneral != null) {
    return {
      estimated_end_at: mission.started_at + fromGeneral,
      estimate_source: 'general',
      duration_ms: fromGeneral,
    };
  }
  return null;
}

/** Fields the Jobs card / mission list attach when a forecast exists. */
export function forecastFields(mission: MissionRow, now = Date.now()): {
  estimated_end_at?: number;
  estimate_source?: EstimateSource;
} {
  const forecast = forecastMissionEnd(mission, now);
  if (!forecast) return {};
  return {
    estimated_end_at: forecast.estimated_end_at,
    estimate_source: forecast.estimate_source,
  };
}

/** Records every successful worker mission end. */
export function watchMissionDurations(): () => void {
  const onEvent = (ev: BusEvent): void => {
    if (ev.kind === 'mission_complete' && ev.status === 'completed') {
      recordMissionDurationSafely(ev.missionId);
    }
  };
  bus.on('event', onEvent);
  return () => { bus.off('event', onEvent); };
}
