/**
 * Pure detectors S1–S6 over inbox rows + stored detector state.
 * No model call, no network. Statements prepared once per connection.
 */
import {
  S2_WAKE_THRESHOLD,
  S2_WINDOW_MS,
  S3_FAILURE_THRESHOLD,
  S4_TOKENS_PER_AGENT_HOUR,
  S5_REFUSAL_THRESHOLD,
  S5_WINDOW_MS,
  type OutcomeKind,
  type WakeClass,
} from './constants.js';
import type { Detector, DetectorStatement, DetectorTx, InboxRow } from './evaluator.js';
import {
  inboxCursorSeq,
  listOpenIncidentsBySignalPaged,
  listOpenS1ForWorkKey,
  markLateIfClosed,
  noteCoverageOnly,
  noteQuietOpportunity,
  noteRecovered,
  noteViolation,
  takeQuietAgeBatch,
  type OpenIncident,
} from './incidents.js';

export type DetectorOptions = {
  s2Threshold?: number;
  s2WindowMs?: number;
  s3Threshold?: number;
  s4TokenLimit?: number;
  s5Threshold?: number;
  s5WindowMs?: number;
};

type StateStmts = {
  get: DetectorStatement;
  upsert: DetectorStatement;
  listGroups: DetectorStatement;
};

const stateByTx = new WeakMap<object, StateStmts>();

function stateStmts(tx: DetectorTx): StateStmts {
  let s = stateByTx.get(tx);
  if (s) return s;
  s = {
    get: tx.prepare(
      `SELECT state FROM supervision_detector_state
        WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
    ),
    upsert: tx.prepare(
      `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
    ),
    listGroups: tx.prepare(
      `SELECT group_key AS g FROM supervision_detector_state
        WHERE signal = ? AND owner_user_id = ?`,
    ),
  };
  stateByTx.set(tx, s);
  return s;
}

/**
 * Read detector state, filling any field the fallback names that the stored
 * JSON lacks (upgrade path for older shapes). Malformed JSON or a non-object
 * resets that key to the fallback; never throws. Nested array/object fields
 * are normalized element-by-element by the caller after load.
 */
function loadState<T extends Record<string, unknown>>(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
  fallback: T,
): T {
  const row = stateStmts(tx).get.get(signal, owner, group) as { state: string } | undefined;
  if (!row) return { ...fallback };
  try {
    const parsed = JSON.parse(row.state) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...fallback };
    const out = { ...fallback };
    for (const key of Object.keys(fallback) as Array<keyof T>) {
      if (Object.prototype.hasOwnProperty.call(parsed, key)) {
        const v = (parsed as Record<string, unknown>)[key as string];
        // Wrong runtime type for an array/object field → keep the default.
        const sample = fallback[key];
        if (Array.isArray(sample) && !Array.isArray(v)) continue;
        if (sample !== null && typeof sample === 'object' && !Array.isArray(sample)
          && (v === null || typeof v !== 'object' || Array.isArray(v))) continue;
        out[key] = v as T[keyof T];
      }
    }
    return out;
  } catch {
    return { ...fallback };
  }
}

/** Drop invalid wake entries; never throw on malformed nested state. */
function sanitizeS2Wakes(raw: unknown): S2Wake[] {
  if (!Array.isArray(raw)) return [];
  const out: S2Wake[] = [];
  for (const w of raw) {
    if (!w || typeof w !== 'object' || Array.isArray(w)) continue;
    const rec = w as Record<string, unknown>;
    const at = num(rec.at);
    const id = str(rec.id);
    if (at === null || !id) continue;
    const rk = rec.runKey;
    out.push({ id, at, runKey: typeof rk === 'string' && rk.length > 0 ? rk : null });
  }
  return out;
}

/** Drop invalid S5 key entries. */
function sanitizeS5Keys(raw: unknown): Array<{ key: string; at: number; runKey?: string | null }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ key: string; at: number; runKey?: string | null }> = [];
  for (const k of raw) {
    if (!k || typeof k !== 'object' || Array.isArray(k)) continue;
    const rec = k as Record<string, unknown>;
    const at = num(rec.at);
    const key = str(rec.key);
    if (at === null || !key) continue;
    const rk = rec.runKey;
    out.push({
      key, at,
      runKey: typeof rk === 'string' && rk.length > 0 ? rk : null,
    });
  }
  return out;
}

/** Keep only string|null run keys; drop anything else. */
function sanitizeRunKeys(raw: unknown): Array<string | null> {
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => (typeof r === 'string' && r.length > 0 ? r : null));
}

/**
 * Old S3 shape had streak without countingRuns. Pad unknown entries so a later
 * known failure cannot invent attribution for the pre-migration failures.
 * (Chosen over resetting the streak: keeps the incident threshold honest.)
 * Only the padding is capped at the detector threshold, so a corrupt value
 * like 1e9 cannot allocate a huge array on the next outcome; recorded entries
 * of a valid streak past the threshold are kept (mixed-run evidence for S6).
 */
function migrateS3CountingRuns(st: S3State, threshold: number): void {
  if (!Array.isArray(st.countingRuns)) st.countingRuns = [];
  st.countingRuns = sanitizeRunKeys(st.countingRuns);
  const raw = typeof st.streak === 'number' && Number.isFinite(st.streak) ? Math.max(0, Math.floor(st.streak)) : 0;
  const cap = Number.isFinite(threshold) && threshold > 0 ? Math.floor(threshold) : 0;
  const known = st.countingRuns.length;
  const streak = raw <= known ? raw : Math.max(known, cap > 0 ? Math.min(raw, cap) : raw);
  st.streak = streak;
  if (st.lastWorkKey !== null && typeof st.lastWorkKey !== 'string') st.lastWorkKey = null;
  while (st.countingRuns.length < streak) st.countingRuns.push(null);
  if (st.countingRuns.length > streak) st.countingRuns = st.countingRuns.slice(0, streak);
}

/** Sanitize S4 hour map; drop invalid buckets/turns. */
function sanitizeS4Hours(raw: unknown): Record<string, S4Hour> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, S4Hour> = {};
  for (const [bucket, hour] of Object.entries(raw as Record<string, unknown>)) {
    if (!hour || typeof hour !== 'object' || Array.isArray(hour)) continue;
    const h = hour as Record<string, unknown>;
    const byTurnRaw = h.byTurn;
    const byTurn: Record<string, S4Turn> = {};
    if (byTurnRaw && typeof byTurnRaw === 'object' && !Array.isArray(byTurnRaw)) {
      for (const [tk, turn] of Object.entries(byTurnRaw as Record<string, unknown>)) {
        if (!turn || typeof turn !== 'object' || Array.isArray(turn)) continue;
        const t = turn as Record<string, unknown>;
        const tokens = num(t.tokens) ?? 0;
        const known = t.known === true;
        const attemptKey = str(t.attemptKey) ?? tk;
        const rk = t.runKey;
        byTurn[tk] = {
          tokens: known ? tokens : 0,
          known,
          attemptKey,
          runKey: typeof rk === 'string' && rk.length > 0 ? rk : null,
        };
      }
    }
    let tokens = 0;
    let known = 0;
    let unknown = 0;
    for (const t of Object.values(byTurn)) {
      tokens += t.tokens;
      if (t.known) known += 1;
      else unknown += 1;
    }
    out[bucket] = { tokens, known, unknown, byTurn };
  }
  return out;
}

function saveState(tx: DetectorTx, signal: string, owner: string, group: string, state: unknown): void {
  stateStmts(tx).upsert.run(signal, owner, group, JSON.stringify(state));
}

function parseData(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function bool(v: unknown): boolean {
  return v === true;
}

// —— S2 state: recent delivered wake ids in the window ————————————————

type S2Wake = { id: string; at: number; runKey: string | null };
type S2State = {
  wakes: S2Wake[];
  /** Newest event time ever kept in this group (pruning anchor). */
  newestAt?: number;
};

/**
 * Inclusive window ending at `tip` (newest seen in state), never at an
 * arriving late row's time — a late row must not drop newer evidence.
 */
function pruneToTip<T extends { at: number }>(items: T[], tip: number, windowMs: number): T[] {
  const lo = tip - windowMs;
  return items.filter((x) => x.at >= lo && x.at <= tip);
}

function runKeyOf(data: Record<string, unknown>): string | null {
  const runId = str(data.runId);
  const runVersion = num(data.runVersion);
  if (!runId || runVersion === null) return null;
  return `${runId}|${runVersion}`;
}

/** Persist S6 attachment from the counting evidence set (mixed → no run). */
function publishS6FromRuns(
  tx: DetectorTx,
  owner: string,
  incidentId: string,
  runKeys: Array<string | null>,
): void {
  const byRun: Record<string, number[]> = {};
  for (const rk of runKeys) {
    if (!rk) continue;
    const list = byRun[rk] ?? [];
    list.push(0);
    byRun[rk] = list;
  }
  const keys = Object.keys(byRun);
  const allSame = keys.length === 1 && runKeys.every((r) => r === keys[0]);
  saveState(tx, 'S6', owner, incidentId, {
    byRun: allSame ? byRun : {},
    mixed: !allSame,
  } satisfies S6State);
}

function publishS6FromWakes(
  tx: DetectorTx,
  owner: string,
  incidentId: string,
  wakes: S2Wake[],
): void {
  publishS6FromRuns(tx, owner, incidentId, wakes.map((w) => w.runKey));
}

/** Cause suffix of an S2 group key `agent|cause`. */
function s2CauseOf(groupKey: string): string {
  const i = groupKey.indexOf('|');
  return i < 0 ? groupKey : groupKey.slice(i + 1);
}

/**
 * Progress on a cause resets wakes of that cause with event time <= progress
 * time for every agent of the same owner. `newestAt` never moves backwards.
 */
function resetS2CauseForOwner(
  tx: DetectorTx,
  owner: string,
  cause: string,
  eventAt: number,
): void {
  const groups = stateStmts(tx).listGroups.all('S2', owner) as Array<{ g: string }>;
  for (const { g } of groups) {
    if (s2CauseOf(g) !== cause) continue;
    const st = loadState<S2State>(tx, 'S2', owner, g, { wakes: [] });
    st.wakes = sanitizeS2Wakes(st.wakes);
    const kept = st.wakes.filter((w) => w.at > eventAt);
    const prevNewest = st.newestAt ?? st.wakes.reduce((m, w) => Math.max(m, w.at), 0);
    saveState(tx, 'S2', owner, g, {
      wakes: kept,
      newestAt: Math.max(prevNewest, eventAt),
    } satisfies S2State);
    if (kept.length === 0) {
      noteRecovered(tx, 'S2', owner, g, eventAt);
    }
  }
  // Recover open incidents for this cause when no newer-than-progress wakes remain.
  for (const inc of listOpenIncidentsBySignalPaged(tx, 'S2')) {
    if (inc.owner_user_id !== owner) continue;
    if (s2CauseOf(inc.group_key) !== cause) continue;
    const st = loadState<S2State>(tx, 'S2', owner, inc.group_key, { wakes: [] });
    st.wakes = sanitizeS2Wakes(st.wakes);
    if (st.wakes.length === 0) {
      noteRecovered(tx, 'S2', owner, inc.group_key, eventAt);
    }
  }
}

function applyS2(
  row: InboxRow,
  tx: DetectorTx,
  data: Record<string, unknown>,
  opts: Required<DetectorOptions>,
): void {
  const wakeClass = str(data.class) as WakeClass | null;
  const cause = str(data.causeKey);
  const agent = str(data.agent);
  const owner = row.owner_user_id;

  if (row.kind === 'outcome' && bool(data.progressForCause)) {
    if (!cause) {
      noteCoverageOnly(tx, 'S2', owner, row.event_at);
      return;
    }
    resetS2CauseForOwner(tx, owner, cause, row.event_at);
    return;
  }

  if (!cause || !agent) {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    return;
  }
  const group = `${agent}|${cause}`;

  if (row.kind !== 'wake') {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    return;
  }

  // backlog / retry / error do not count toward the loop.
  if (wakeClass !== 'delivered') {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    return;
  }

  if (markLateIfClosed(tx, 'S2', owner, group, row.event_at, row.arrived_at)) {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    return;
  }

  const deliveryId = str(data.deliveryId) ?? row.logical_key;
  const st = loadState<S2State>(tx, 'S2', owner, group, { wakes: [] });
  st.wakes = sanitizeS2Wakes(st.wakes);
  if (st.newestAt !== undefined && num(st.newestAt) === null) delete st.newestAt;
  const newest = st.newestAt ?? st.wakes.reduce((m, w) => Math.max(m, w.at), 0);

  // A late row older than the window relative to newest state is ignored: it
  // must never prune newer wakes already stored.
  if (newest > 0 && row.event_at < newest - opts.s2WindowMs) {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    return;
  }

  // Distinct deliveries only (replay of same id ignored).
  if (!st.wakes.some((w) => w.id === deliveryId)) {
    st.wakes.push({ id: deliveryId, at: row.event_at, runKey: runKeyOf(data) });
  }
  const tip = Math.max(newest, row.event_at);
  st.newestAt = tip;
  st.wakes = pruneToTip(st.wakes, tip, opts.s2WindowMs);
  saveState(tx, 'S2', owner, group, st);

  if (st.wakes.length >= opts.s2Threshold) {
    const id = noteViolation(tx, 'S2', owner, group, row.event_at, {
      startSeq: row.seq,
      arrivedAt: row.arrived_at,
    });
    if (id) publishS6FromWakes(tx, owner, id, st.wakes);
  } else {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    noteQuietOpportunity(tx, {
      signal: 'S2', owner, group, windowMs: opts.s2WindowMs,
      eventAt: row.event_at, observationComplete: true, currentSeq: row.seq,
    });
  }
}

// —— S3 state: consecutive failed_terminal streak per agent ———————————

type S3State = {
  streak: number;
  lastWorkKey: string | null;
  /** Run key of every counting failed_terminal in the current streak. */
  countingRuns: Array<string | null>;
};

function applyS3(
  row: InboxRow,
  tx: DetectorTx,
  data: Record<string, unknown>,
  opts: Required<DetectorOptions>,
): void {
  if (row.kind !== 'outcome') {
    noteCoverageOnly(tx, 'S3', row.owner_user_id, row.event_at);
    return;
  }
  const agent = str(data.agent);
  const outcome = str(data.outcome) as OutcomeKind | null;
  const workKey = str(data.workKey) ?? row.logical_key;
  if (!agent || !outcome) {
    noteCoverageOnly(tx, 'S3', row.owner_user_id, row.event_at);
    return;
  }
  const owner = row.owner_user_id;
  const group = agent;
  const st = loadState<S3State>(tx, 'S3', owner, group, {
    streak: 0, lastWorkKey: null, countingRuns: [],
  });
  migrateS3CountingRuns(st, opts.s3Threshold);

  if (outcome === 'completed') {
    st.streak = 0;
    st.lastWorkKey = workKey;
    st.countingRuns = [];
    saveState(tx, 'S3', owner, group, st);
    noteRecovered(tx, 'S3', owner, group, row.event_at);
    return;
  }

  // Only failed_terminal counts; others are coverage only (never touch S6).
  if (outcome !== 'failed_terminal') {
    saveState(tx, 'S3', owner, group, st);
    noteCoverageOnly(tx, 'S3', owner, row.event_at);
    return;
  }

  // Deduplicate per logical work.
  if (st.lastWorkKey === workKey) {
    noteCoverageOnly(tx, 'S3', owner, row.event_at);
    return;
  }
  st.streak += 1;
  st.lastWorkKey = workKey;
  st.countingRuns.push(runKeyOf(data));
  saveState(tx, 'S3', owner, group, st);

  if (st.streak >= opts.s3Threshold) {
    const id = noteViolation(tx, 'S3', owner, group, row.event_at, {
      startSeq: row.seq,
      arrivedAt: row.arrived_at,
    });
    // S6 from counting evidence only; non-counting rows never change this.
    if (id) publishS6FromRuns(tx, owner, id, st.countingRuns);
  } else {
    noteCoverageOnly(tx, 'S3', owner, row.event_at);
  }
}

// —— S4 state: tokens per agent per hour bucket (by turn end) ————————

type S4Turn = {
  tokens: number;
  known: boolean;
  attemptKey: string;
  runKey?: string | null;
};

type S4Hour = {
  tokens: number;
  known: number;
  unknown: number;
  /** Latest attempt state per logical turn. */
  byTurn: Record<string, S4Turn>;
};

type S4State = {
  hours: Record<string, S4Hour>;
};

function hourBucket(eventAt: number): string {
  const d = new Date(eventAt);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const h = String(d.getUTCHours()).padStart(2, '0');
  return `${y}-${m}-${day}T${h}`;
}

/** UTC ms at the start of an `YYYY-MM-DDTHH` bucket, or NaN if malformed. */
function hourBucketStartMs(bucket: string): number {
  return Date.parse(`${bucket}:00:00.000Z`);
}

/**
 * Drop hour buckets whose window has already ended. Only the current limit
 * window may keep an S4 incident "still over limit" on an idle tick.
 */
function pruneS4Hours(st: S4State, now: number, windowMs: number): void {
  for (const key of Object.keys(st.hours)) {
    const start = hourBucketStartMs(key);
    if (!Number.isFinite(start) || start + windowMs <= now) {
      delete st.hours[key];
    }
  }
}

function applyS4(
  row: InboxRow,
  tx: DetectorTx,
  data: Record<string, unknown>,
  opts: Required<DetectorOptions>,
): void {
  if (row.kind !== 'usage') {
    noteCoverageOnly(tx, 'S4', row.owner_user_id, row.event_at);
    return;
  }
  const agent = str(data.agent);
  if (!agent) {
    noteCoverageOnly(tx, 'S4', row.owner_user_id, row.event_at);
    return;
  }
  const owner = row.owner_user_id;
  const group = agent;
  const attemptKey = str(data.attemptKey) ?? row.logical_key;
  const turnKey = str(data.turnKey) ?? attemptKey;
  const tokensIn = num(data.tokensIn);
  const tokensOut = num(data.tokensOut);
  // Known only when BOTH token fields are present (partial otherwise).
  const known = tokensIn !== null && tokensOut !== null;
  const tokens = known ? tokensIn + tokensOut : 0;
  // Bucket by logical turn end, not each attempt's own timestamp.
  const turnEndAt = num(data.turnEndAt) ?? row.event_at;
  const bucket = str(data.hourBucket) ?? hourBucket(turnEndAt);

  const st = loadState<S4State>(tx, 'S4', owner, group, { hours: {} });
  st.hours = sanitizeS4Hours(st.hours);
  // Replacement is by logical turn across hour buckets: a later attempt with a
  // different turnEndAt must remove the prior attempt from its old hour.
  for (const [bKey, h] of Object.entries(st.hours)) {
    if (!h.byTurn) h.byTurn = {};
    const prev = h.byTurn[turnKey];
    if (!prev) continue;
    h.tokens -= prev.tokens;
    if (prev.known) h.known -= 1;
    else h.unknown -= 1;
    delete h.byTurn[turnKey];
    if (h.known === 0 && h.unknown === 0) delete st.hours[bKey];
    else st.hours[bKey] = h;
  }
  const hour = st.hours[bucket] ?? { tokens: 0, known: 0, unknown: 0, byTurn: {} };
  if (!hour.byTurn) hour.byTurn = {};
  const next: S4Turn = { tokens, known, attemptKey, runKey: runKeyOf(data) };
  hour.byTurn[turnKey] = next;
  hour.tokens += next.tokens;
  if (next.known) hour.known += 1;
  else hour.unknown += 1;

  st.hours[bucket] = hour;
  saveState(tx, 'S4', owner, group, st);

  const coverageComplete = hour.unknown === 0;
  // Partial = lower bound: may open an incident, must not resolve as "no problem".
  if (hour.tokens >= opts.s4TokenLimit) {
    const id = noteViolation(tx, 'S4', owner, group, row.event_at, {
      startSeq: row.seq,
      arrivedAt: row.arrived_at,
    });
    // S6 from counting (known) turns only; unknown usage contributes 0 tokens
    // and must not clear or change run attribution.
    if (id) {
      publishS6FromRuns(
        tx, owner, id,
        Object.values(hour.byTurn).filter((t) => t.known).map((t) => t.runKey ?? null),
      );
    }
  } else {
    noteCoverageOnly(tx, 'S4', owner, row.event_at);
    noteQuietOpportunity(tx, {
      signal: 'S4', owner, group, windowMs: 3_600_000,
      eventAt: row.event_at,
      observationComplete: coverageComplete,
      currentSeq: row.seq,
    });
  }
}

// —— S5 state: distinct refusal keys in window per agent+code —————————

type S5State = {
  keys: Array<{ key: string; at: number; runKey?: string | null }>;
  newestAt?: number;
  /** Run keys of counting refusals in the current window. */
  countingRuns?: Array<string | null>;
};

function applyS5(
  row: InboxRow,
  tx: DetectorTx,
  data: Record<string, unknown>,
  opts: Required<DetectorOptions>,
): void {
  if (row.kind !== 'refusal') {
    noteCoverageOnly(tx, 'S5', row.owner_user_id, row.event_at);
    return;
  }
  const agent = str(data.agent);
  const code = str(data.code);
  const requestKey = str(data.requestKey) ?? row.logical_key;
  if (!agent || !code) {
    noteCoverageOnly(tx, 'S5', row.owner_user_id, row.event_at);
    return;
  }
  const owner = row.owner_user_id;
  const group = `${agent}|${code}`;
  // Closed-window evidence is late even when it does not re-cross the threshold.
  if (markLateIfClosed(tx, 'S5', owner, group, row.event_at, row.arrived_at)) {
    noteCoverageOnly(tx, 'S5', owner, row.event_at);
    return;
  }
  const st = loadState<S5State>(tx, 'S5', owner, group, { keys: [], countingRuns: [] });
  st.keys = sanitizeS5Keys(st.keys);
  st.countingRuns = sanitizeRunKeys(st.countingRuns);
  if (st.newestAt !== undefined && num(st.newestAt) === null) delete st.newestAt;
  const newest = st.newestAt ?? st.keys.reduce((m, k) => Math.max(m, k.at), 0);
  if (newest > 0 && row.event_at < newest - opts.s5WindowMs) {
    noteCoverageOnly(tx, 'S5', owner, row.event_at);
    return;
  }
  const runKey = runKeyOf(data);
  if (!st.keys.some((k) => k.key === requestKey)) {
    st.keys.push({ key: requestKey, at: row.event_at, runKey });
    st.countingRuns.push(runKey);
  }
  const tip = Math.max(newest, row.event_at);
  st.newestAt = tip;
  st.keys = pruneToTip(st.keys, tip, opts.s5WindowMs);
  st.countingRuns = st.keys.map((k) => k.runKey ?? null);
  saveState(tx, 'S5', owner, group, st);

  if (st.keys.length >= opts.s5Threshold) {
    const id = noteViolation(tx, 'S5', owner, group, row.event_at, {
      startSeq: row.seq,
      arrivedAt: row.arrived_at,
    });
    if (id) publishS6FromRuns(tx, owner, id, st.countingRuns);
  } else {
    noteCoverageOnly(tx, 'S5', owner, row.event_at);
    noteQuietOpportunity(tx, {
      signal: 'S5', owner, group, windowMs: opts.s5WindowMs,
      eventAt: row.event_at, observationComplete: true, currentSeq: row.seq,
    });
  }
}

// —— S1 journal: brake transitions (crash-loop / verification / restart) —

type S1State = {
  seen: string[];
  /** Run key of the counting brake row (S6). */
  countingRuns?: Array<string | null>;
};

function resolveS1ForWorkKey(
  tx: DetectorTx,
  owner: string,
  workKey: string,
  eventAt: number,
): void {
  // Look up this work key directly — never through the capped quiet list.
  for (const inc of listOpenS1ForWorkKey(tx, owner, workKey)) {
    noteRecovered(tx, 'S1', owner, inc.group_key, eventAt);
  }
  noteCoverageOnly(tx, 'S1', owner, eventAt);
}

function applyS1(
  row: InboxRow,
  tx: DetectorTx,
  data: Record<string, unknown>,
): void {
  if (row.kind !== 'outcome') {
    noteCoverageOnly(tx, 'S1', row.owner_user_id, row.event_at);
    return;
  }
  const owner = row.owner_user_id;
  const workKey = str(data.workKey) ?? row.logical_key;
  const outcome = str(data.outcome) as OutcomeKind | null;
  const brake = str(data.brake);

  // A later completed / retry_recovered of the same work key closes open S1 episodes.
  if (!brake && (outcome === 'completed' || outcome === 'retry_recovered')) {
    resolveS1ForWorkKey(tx, owner, workKey, row.event_at);
    return;
  }

  if (!brake) {
    noteCoverageOnly(tx, 'S1', owner, row.event_at);
    return;
  }
  // Group key includes the brake so separate ceilings are separate episodes.
  const group = `${workKey}|${brake}`;
  const st = loadState<S1State>(tx, 'S1', owner, group, { seen: [], countingRuns: [] });
  st.seen = Array.isArray(st.seen)
    ? st.seen.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  st.countingRuns = sanitizeRunKeys(st.countingRuns);
  const seenKey = brake + ':' + workKey;
  if (st.seen.includes(seenKey)) {
    noteCoverageOnly(tx, 'S1', owner, row.event_at);
    return;
  }
  st.seen.push(seenKey);
  st.countingRuns.push(runKeyOf(data));
  saveState(tx, 'S1', owner, group, st);
  // Journal only — journal_only=1 so GA-1-C skips the card.
  const id = noteViolation(tx, 'S1', owner, group, row.event_at, {
    startSeq: row.seq,
    arrivedAt: row.arrived_at,
    journalOnly: true,
  });
  if (id) publishS6FromRuns(tx, owner, id, st.countingRuns);
}

// —— S6: attach run id only when ALL counting evidence shares run+version ——

type S6State = {
  /** runId|version → evidence markers that counted toward an open incident. */
  byRun: Record<string, number[]>;
  mixed: boolean;
};

function defaults(opts: DetectorOptions = {}): Required<DetectorOptions> {
  return {
    s2Threshold: opts.s2Threshold ?? S2_WAKE_THRESHOLD,
    s2WindowMs: opts.s2WindowMs ?? S2_WINDOW_MS,
    s3Threshold: opts.s3Threshold ?? S3_FAILURE_THRESHOLD,
    s4TokenLimit: opts.s4TokenLimit ?? S4_TOKENS_PER_AGENT_HOUR,
    s5Threshold: opts.s5Threshold ?? S5_REFUSAL_THRESHOLD,
    s5WindowMs: opts.s5WindowMs ?? S5_WINDOW_MS,
  };
}

function s4HourComplete(st: S4State): boolean {
  for (const h of Object.values(st.hours)) {
    if ((h.unknown ?? 0) > 0) return false;
  }
  return true;
}

/**
 * Age one open S2/S4/S5 incident: prune its window with `now`, then offer quiet.
 */
function ageOneQuietable(
  tx: DetectorTx,
  inc: OpenIncident,
  now: number,
  o: Required<DetectorOptions>,
  inboxCursor: number,
): void {
  const owner = inc.owner_user_id;
  const group = inc.group_key;
  if (inc.signal === 'S2') {
    const st = loadState<S2State>(tx, 'S2', owner, group, { wakes: [] });
    st.wakes = sanitizeS2Wakes(st.wakes);
    // Age with `now` for the threshold check, but do not advance newestAt past
    // real evidence — a synthetic tick clock must not make later events look late.
    const evidenceTip = st.newestAt ?? st.wakes.reduce((m, w) => Math.max(m, w.at), 0);
    st.wakes = pruneToTip(st.wakes, Math.max(evidenceTip, now), o.s2WindowMs);
    saveState(tx, 'S2', owner, group, st);
    if (st.wakes.length < o.s2Threshold) {
      noteQuietOpportunity(tx, {
        signal: 'S2', owner, group, windowMs: o.s2WindowMs,
        eventAt: now, observationComplete: true, currentSeq: inboxCursor,
      });
    }
    return;
  }
  if (inc.signal === 'S5') {
    const st = loadState<S5State>(tx, 'S5', owner, group, { keys: [], countingRuns: [] });
    st.keys = sanitizeS5Keys(st.keys);
    const evidenceTip = st.newestAt ?? st.keys.reduce((m, k) => Math.max(m, k.at), 0);
    st.keys = pruneToTip(st.keys, Math.max(evidenceTip, now), o.s5WindowMs);
    st.countingRuns = st.keys.map((k) => k.runKey ?? null);
    saveState(tx, 'S5', owner, group, st);
    if (st.keys.length < o.s5Threshold) {
      noteQuietOpportunity(tx, {
        signal: 'S5', owner, group, windowMs: o.s5WindowMs,
        eventAt: now, observationComplete: true, currentSeq: inboxCursor,
      });
    }
    return;
  }
  if (inc.signal === 'S4') {
    const st = loadState<S4State>(tx, 'S4', owner, group, { hours: {} });
    st.hours = sanitizeS4Hours(st.hours);
    const windowMs = 3_600_000;
    pruneS4Hours(st, now, windowMs);
    saveState(tx, 'S4', owner, group, st);
    // Only buckets still inside the limit window count as "still over".
    let over = false;
    for (const h of Object.values(st.hours)) {
      if (h.tokens >= o.s4TokenLimit) { over = true; break; }
    }
    if (!over) {
      noteQuietOpportunity(tx, {
        signal: 'S4', owner, group, windowMs,
        eventAt: now, observationComplete: s4HourComplete(st), currentSeq: inboxCursor,
      });
    }
  }
}

/**
 * Idle quiet tick: prune time windows with `now`, then offer quiet/resolve for
 * open S2/S4/S5 incidents. At most QUIET_TICK_LIMIT across those signals per
 * tick, continuing from a persisted round-robin cursor so a large backlog
 * neither starves later incidents nor rewrites every open row in one IMMEDIATE
 * transaction. S1/S3 recovery waits never enter this batch.
 */
function tickQuietOpen(
  tx: DetectorTx,
  now: number,
  o: Required<DetectorOptions>,
): void {
  const inboxCursor = inboxCursorSeq(tx);
  for (const inc of takeQuietAgeBatch(tx)) {
    ageOneQuietable(tx, inc, now, o, inboxCursor);
  }
}

/**
 * Composite detector: applies S1–S5; S6 attachment is published from counting
 * evidence only at violation time (never from a later non-counting row).
 */
export function createSupervisionDetector(opts: DetectorOptions = {}): Detector {
  const o = defaults(opts);
  return {
    apply(row: InboxRow, tx: DetectorTx): void {
      const data = parseData(row.data);
      applyS1(row, tx, data);
      applyS2(row, tx, data, o);
      applyS3(row, tx, data, o);
      applyS4(row, tx, data, o);
      applyS5(row, tx, data, o);
    },
    tickQuiet(tx: DetectorTx, now: number): void {
      tickQuietOpen(tx, now, o);
    },
  };
}

/** Read S6 attachment for an incident: single run+version or null if mixed/absent. */
export function s6RunAttachment(
  tx: DetectorTx,
  owner: string,
  incidentId: string,
): { runId: string; runVersion: number } | null {
  const st = loadState<S6State>(tx, 'S6', owner, incidentId, { byRun: {}, mixed: false });
  if (st.mixed) return null;
  const keys = Object.keys(st.byRun);
  if (keys.length !== 1) return null;
  const parts = keys[0]!.split('|');
  const runId = parts[0];
  const runVersion = Number(parts[1]);
  if (!runId || !Number.isFinite(runVersion)) return null;
  return { runId, runVersion };
}
