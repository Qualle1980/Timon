/**
 * Pure detectors S1–S6 over inbox rows + stored detector state.
 * No model call, no network. Statements prepared once per connection.
 */
import type Database from 'better-sqlite3';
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
  getOpenIncident,
  noteCoverageOnly,
  noteQuietOpportunity,
  noteRecovered,
  noteViolation,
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
  };
  stateByTx.set(tx, s);
  return s;
}

function loadState<T>(tx: DetectorTx, signal: string, owner: string, group: string, fallback: T): T {
  const row = stateStmts(tx).get.get(signal, owner, group) as { state: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.state) as T;
  } catch {
    return fallback;
  }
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
};

/** Inclusive window [eventAt - W, eventAt]. */
function pruneWindow<T extends { at: number }>(items: T[], eventAt: number, windowMs: number): T[] {
  const lo = eventAt - windowMs;
  return items.filter((x) => x.at >= lo && x.at <= eventAt);
}

function runKeyOf(data: Record<string, unknown>): string | null {
  const runId = str(data.runId);
  const runVersion = num(data.runVersion);
  if (!runId || runVersion === null) return null;
  return `${runId}|${runVersion}`;
}

/** Persist S6 attachment from the counting wake set (mixed → no run). */
function publishS6FromWakes(
  tx: DetectorTx,
  owner: string,
  incidentId: string,
  wakes: S2Wake[],
): void {
  const byRun: Record<string, number[]> = {};
  for (const w of wakes) {
    if (!w.runKey) continue;
    const list = byRun[w.runKey] ?? [];
    list.push(0);
    byRun[w.runKey] = list;
  }
  const keys = Object.keys(byRun);
  const mixed = keys.length > 1 || (keys.length === 1 && wakes.some((w) => w.runKey === null));
  // Spec: attach only if ALL counting evidence belongs to that run+version.
  const allSame = keys.length === 1 && wakes.every((w) => w.runKey === keys[0]);
  saveState(tx, 'S6', owner, incidentId, {
    byRun: allSame ? byRun : {},
    mixed: !allSame || mixed,
  } satisfies S6State);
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
  if (!cause || !agent) {
    noteCoverageOnly(tx, 'S2', row.owner_user_id, row.event_at);
    return;
  }
  const group = `${agent}|${cause}`;
  const owner = row.owner_user_id;

  if (row.kind === 'outcome' && bool(data.progressForCause)) {
    // Progress of this cause resets the wake streak and closes an open loop.
    saveState(tx, 'S2', owner, group, { wakes: [] } satisfies S2State);
    noteRecovered(tx, 'S2', owner, group, row.event_at);
    return;
  }

  if (row.kind !== 'wake') {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    return;
  }

  // backlog / retry / error do not count toward the loop.
  if (wakeClass !== 'delivered') {
    noteCoverageOnly(tx, 'S2', owner, row.event_at);
    return;
  }

  const deliveryId = str(data.deliveryId) ?? row.logical_key;
  const st = loadState<S2State>(tx, 'S2', owner, group, { wakes: [] });
  // Distinct deliveries only (replay of same id ignored).
  if (!st.wakes.some((w) => w.id === deliveryId)) {
    st.wakes.push({ id: deliveryId, at: row.event_at, runKey: runKeyOf(data) });
  }
  st.wakes = pruneWindow(st.wakes, row.event_at, opts.s2WindowMs);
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
      eventAt: row.event_at, observationComplete: true,
    });
  }
}

// —— S3 state: consecutive failed_terminal streak per agent ———————————

type S3State = {
  streak: number;
  lastWorkKey: string | null;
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
  const st = loadState<S3State>(tx, 'S3', owner, group, { streak: 0, lastWorkKey: null });

  if (outcome === 'completed') {
    st.streak = 0;
    st.lastWorkKey = workKey;
    saveState(tx, 'S3', owner, group, st);
    noteRecovered(tx, 'S3', owner, group, row.event_at);
    return;
  }

  // Only failed_terminal counts; others are coverage only.
  if (outcome !== 'failed_terminal') {
    // Same logical work already counted: ignore duplicate.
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
  saveState(tx, 'S3', owner, group, st);

  if (st.streak >= opts.s3Threshold) {
    noteViolation(tx, 'S3', owner, group, row.event_at, {
      startSeq: row.seq,
      arrivedAt: row.arrived_at,
    });
  } else {
    noteCoverageOnly(tx, 'S3', owner, row.event_at);
  }
}

// —— S4 state: tokens per agent per hour bucket ——————————————————————

type S4Hour = {
  tokens: number;
  /** Known attempts (token fields present). */
  known: number;
  /** Attempts with null token fields → partial coverage. */
  unknown: number;
  attemptKeys: string[];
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
  const tokensIn = num(data.tokensIn);
  const tokensOut = num(data.tokensOut);
  const known = tokensIn !== null || tokensOut !== null;
  const tokens = (tokensIn ?? 0) + (tokensOut ?? 0);
  const bucket = str(data.hourBucket) ?? hourBucket(row.event_at);

  const st = loadState<S4State>(tx, 'S4', owner, group, { hours: {} });
  const hour = st.hours[bucket] ?? { tokens: 0, known: 0, unknown: 0, attemptKeys: [] };
  // Each attempt once; a replacement value for the same attempt updates the sum.
  const prevIdx = hour.attemptKeys.indexOf(attemptKey);
  if (prevIdx >= 0) {
    // Replacement: we cannot recover the old token delta from state alone when
    // only the latest value is stored — store per-attempt totals.
  }
  type S4HourFull = S4Hour & { byAttempt?: Record<string, number> };
  const full = hour as S4HourFull;
  if (!full.byAttempt) full.byAttempt = {};
  const prev = full.byAttempt[attemptKey] ?? 0;
  if (known) {
    full.byAttempt[attemptKey] = tokens;
    full.tokens = full.tokens - prev + tokens;
    if (prevIdx < 0) {
      full.known += 1;
      full.attemptKeys.push(attemptKey);
    }
  } else if (prevIdx < 0) {
    full.unknown += 1;
    full.attemptKeys.push(attemptKey);
    full.byAttempt[attemptKey] = 0;
  }
  st.hours[bucket] = full;
  saveState(tx, 'S4', owner, group, st);

  const coverageComplete = full.unknown === 0;
  // Partial = lower bound: may open an incident, must not resolve as "no problem".
  if (full.tokens >= opts.s4TokenLimit) {
    noteViolation(tx, 'S4', owner, group, row.event_at, {
      startSeq: row.seq,
      arrivedAt: row.arrived_at,
    });
  } else {
    noteCoverageOnly(tx, 'S4', owner, row.event_at);
    noteQuietOpportunity(tx, {
      signal: 'S4', owner, group, windowMs: 3_600_000,
      eventAt: row.event_at,
      observationComplete: coverageComplete,
    });
  }
}

// —— S5 state: distinct refusal keys in window per agent+code —————————

type S5State = {
  keys: Array<{ key: string; at: number }>;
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
  const st = loadState<S5State>(tx, 'S5', owner, group, { keys: [] });
  if (!st.keys.some((k) => k.key === requestKey)) {
    st.keys.push({ key: requestKey, at: row.event_at });
  }
  st.keys = pruneWindow(st.keys, row.event_at, opts.s5WindowMs);
  saveState(tx, 'S5', owner, group, st);

  if (st.keys.length >= opts.s5Threshold) {
    noteViolation(tx, 'S5', owner, group, row.event_at, {
      startSeq: row.seq,
      arrivedAt: row.arrived_at,
    });
  } else {
    noteCoverageOnly(tx, 'S5', owner, row.event_at);
    noteQuietOpportunity(tx, {
      signal: 'S5', owner, group, windowMs: opts.s5WindowMs,
      eventAt: row.event_at, observationComplete: true,
    });
  }
}

// —— S1 journal: brake transitions (crash-loop ceiling / verification cap) —

type S1State = { seen: string[] };

function applyS1(
  row: InboxRow,
  tx: DetectorTx,
  data: Record<string, unknown>,
): void {
  if (row.kind !== 'outcome') {
    noteCoverageOnly(tx, 'S1', row.owner_user_id, row.event_at);
    return;
  }
  const brake = str(data.brake);
  if (!brake) {
    noteCoverageOnly(tx, 'S1', row.owner_user_id, row.event_at);
    return;
  }
  const workKey = str(data.workKey) ?? row.logical_key;
  const owner = row.owner_user_id;
  const group = workKey;
  const st = loadState<S1State>(tx, 'S1', owner, group, { seen: [] });
  if (st.seen.includes(brake + ':' + workKey)) {
    noteCoverageOnly(tx, 'S1', owner, row.event_at);
    return;
  }
  st.seen.push(brake + ':' + workKey);
  saveState(tx, 'S1', owner, group, st);
  // Journal only — journal_only=1 so GA-1-C skips the card.
  noteViolation(tx, 'S1', owner, group, row.event_at, {
    startSeq: row.seq,
    arrivedAt: row.arrived_at,
    journalOnly: true,
  });
}

// —— S6: attach run id only when ALL counting evidence shares run+version ——

type S6State = {
  /** runId|version → evidence seqs that counted toward an open incident. */
  byRun: Record<string, number[]>;
  mixed: boolean;
};

/**
 * After S1–S5 create/update an incident, S6 records which run the counting
 * evidence belongs to. If evidence spans two runs, the incident stays without
 * a run attachment (mixed → no run).
 */
function applyS6Attach(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
  row: InboxRow,
  data: Record<string, unknown>,
): void {
  const runId = str(data.runId);
  const runVersion = num(data.runVersion);
  const open = getOpenIncident(tx, signal, owner, group);
  if (!open) return;

  const s6Group = open.id;
  const st = loadState<S6State>(tx, 'S6', owner, s6Group, { byRun: {}, mixed: false });
  if (!runId || runVersion === null) {
    // Evidence without a run: cannot attach.
    st.mixed = Object.keys(st.byRun).length > 0 ? true : st.mixed;
    saveState(tx, 'S6', owner, s6Group, st);
    // Clear any prior attachment.
    tx.prepare(
      `UPDATE supervision_incidents SET resolved_reason = CASE
         WHEN resolved_reason IS NULL OR resolved_reason = 'recovered' OR resolved_reason = 'quiet'
         THEN resolved_reason
         ELSE resolved_reason END
       WHERE id = ?`,
    ).run(open.id);
    return;
  }
  const key = `${runId}|${runVersion}`;
  const list = st.byRun[key] ?? [];
  if (!list.includes(row.seq)) list.push(row.seq);
  st.byRun[key] = list;
  const keys = Object.keys(st.byRun);
  st.mixed = keys.length > 1;
  saveState(tx, 'S6', owner, s6Group, st);

  // Persist attachment hint on the incident via detector state only; GA-1-C reads S6 state.
  // No schema column for run_id yet — store under detector state key S6/owner/incidentId.
  void signal;
  void group;
}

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

/**
 * Composite detector: applies S1–S5, then S6 attachment when an incident is open.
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
      // S6 for S2 is published from the wake window at open time (publishS6FromWakes).
      // Other signals: attach only when every counting row so far shares one run.
      const agent = str(data.agent);
      if (!agent) return;
      for (const signal of ['S3', 'S4', 'S5', 'S1'] as const) {
        let group: string | null = null;
        if (signal === 'S3' || signal === 'S4') group = agent;
        else if (signal === 'S5') {
          const code = str(data.code);
          if (code) group = `${agent}|${code}`;
        } else if (signal === 'S1') {
          if (str(data.brake)) group = str(data.workKey) ?? row.logical_key;
        }
        if (!group) continue;
        const open = getOpenIncident(tx, signal, row.owner_user_id, group);
        if (open) applyS6Attach(tx, signal, row.owner_user_id, group, row, data);
      }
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
