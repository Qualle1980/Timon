/**
 * The General's view in the app (`/general`, P13 design 11.2 and 2.3): the pure part.
 *
 * Shapes mirror the daemon's General routes (`orchestrator/src/plugins-bundled/general/
 * {routes,plan-routes,stream}.ts`); the two packages share no code. Everything here is free
 * of React and of fetch, so the tests read it directly.
 */

export type GeneralSurface = 'desktop' | 'mobile';
export type GeneralMode = 'off' | 'shadow' | 'on';

export type TurnState = 'reserved' | 'linked' | 'delivered' | 'answered' | 'cancelled' | 'failed' | 'merged' | 'uncertain';

/** `turnView` of the daemon: one receipt of a message to the General. */
export interface GeneralTurn {
  id: string;
  state: TurnState;
  surface: string;
  missionId: string | null;
  userEventId: number | null;
  answerEventId: number | null;
  outcome: string | null;
  error: string | null;
  mergedInto: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface GeneralState {
  mode: GeneralMode;
  cursor: number;
  instance: { id: string; conversationMissionId: string | null; inflightTurnId: string | null; createdAt: number } | null;
  openTurns: GeneralTurn[];
}

export const PLAN_STATES = ['draft', 'researched', 'approved', 'running', 'verified', 'done', 'blocked', 'failed'] as const;
export type PlanState = (typeof PLAN_STATES)[number];

export interface PlanSummary {
  id: string;
  goal: string;
  state: PlanState;
  version: number;
  evidenceSetId: string | null;
  percent: number | null;
  blockedReason: string | null;
  followsPlanId: string | null;
  updatedAt: number | null;
  steps: number;
}

export interface PlanStep {
  id: string;
  title: string;
  kind: 'code' | 'research' | 'doc' | 'chore';
  repo: string | null;
  targetBranch: string | null;
  paths: string[];
  agentName: string | null;
  acceptance: string;
  dependsOn: string[];
  taskId: string | null;
}

export type EvidenceOrigin = 'daemon_search' | 'daemon_check' | 'daemon_failed' | 'model';

export interface PlanEvidence {
  id: string;
  planVersion: number;
  kind: string;
  subject: string;
  origin: EvidenceOrigin;
  current: boolean;
  headSha: string | null;
  payload: unknown;
  createdAt: number;
}

export interface PlanTransition {
  seq: number;
  planVersion: number;
  fromState: PlanState | null;
  toState: PlanState;
  actorKind: string;
  reason: string | null;
  at: number;
}

export interface PlanDetail {
  plan: Omit<PlanSummary, 'steps'> & { steps: PlanStep[]; scope: unknown };
  transitions: PlanTransition[];
  evidence: PlanEvidence[];
  shadowDecisions: Array<Record<string, unknown>>;
  decision: { planVersion: number; decision: 'approve' | 'reject'; at: number } | null;
}

/** One stream frame: `{ kind, id, payload }`, `id` being the person's event cursor. */
export interface GeneralStreamEvent {
  kind: string;
  id: number;
  payload: unknown;
}

/** Event names the daemon writes today, plus those the design announces (2.3); each needs its own listener. */
export const GENERAL_STREAM_KINDS = ['general_turn', 'general_progress', 'general_brief', 'general_attention'] as const;
export const GENERAL_RESET_KIND = 'general_reset';

const TERMINAL: ReadonlySet<TurnState> = new Set(['answered', 'cancelled', 'failed', 'merged', 'uncertain']);

export function isTerminalTurn(state: TurnState): boolean {
  return TERMINAL.has(state);
}

/** Progress as shown in the list: 25/50/75/100 as a percent, a dash when the plan has none yet. */
export function progressText(percent: number | null | undefined, format: (n: number) => string = (n) => `${n} %`): string {
  return typeof percent === 'number' && Number.isFinite(percent) ? format(percent) : '—';
}

/** The label key of an evidence origin; anything unknown reads as the model's word (unchecked). */
export const EVIDENCE_ORIGIN_KEY: Readonly<Record<EvidenceOrigin, string>> = {
  daemon_search: 'generalPage.origin.daemonSearch',
  daemon_check: 'generalPage.origin.daemonCheck',
  daemon_failed: 'generalPage.origin.daemonFailed',
  model: 'generalPage.origin.model',
};

export function evidenceOriginKey(origin: unknown): string {
  return typeof origin === 'string' && origin in EVIDENCE_ORIGIN_KEY
    ? EVIDENCE_ORIGIN_KEY[origin as EvidenceOrigin]
    : EVIDENCE_ORIGIN_KEY.model;
}

export const PLAN_STATE_KEY: Readonly<Record<PlanState, string>> = {
  draft: 'generalPage.planState.draft',
  researched: 'generalPage.planState.researched',
  approved: 'generalPage.planState.approved',
  running: 'generalPage.planState.running',
  verified: 'generalPage.planState.verified',
  done: 'generalPage.planState.done',
  blocked: 'generalPage.planState.blocked',
  failed: 'generalPage.planState.failed',
};

export function planStateKey(state: unknown): string {
  return typeof state === 'string' && state in PLAN_STATE_KEY ? PLAN_STATE_KEY[state as PlanState] : 'generalPage.planState.unknown';
}

/** The approval card shows only for a researched version nobody decided yet. */
export function canDecide(detail: Pick<PlanDetail, 'plan' | 'decision'>): boolean {
  return detail.plan.state === 'researched' && !!detail.plan.evidenceSetId
    && (detail.decision === null || detail.decision.planVersion !== detail.plan.version);
}

/** What one task of an approval would be, as the shadow lists it. */
export interface WouldCreateItem {
  stepId: string;
  agentName: string;
  title: string;
  project: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** `wouldCreate` of a decide answer or the `would_create` column of a shadow row (JSON text). */
export function wouldCreateItems(raw: unknown): WouldCreateItem[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const out: WouldCreateItem[] = [];
  for (const entry of list) {
    const draft = asRecord(entry);
    if (!draft) continue;
    const body = asRecord(draft.body) ?? {};
    const stepId = str(draft.stepId) ?? '';
    out.push({
      stepId,
      agentName: str(draft.agentName) ?? str(body.agent_name) ?? '',
      title: str(body.title) ?? stepId,
      project: str(body.project),
    });
  }
  return out;
}

export interface ShadowDecisionView {
  id: string;
  planVersion: number;
  decision: 'approve' | 'reject';
  at: number;
  wouldCreate: WouldCreateItem[];
}

/** A raw `general_shadow_decisions` row, newest first in the view. */
export function shadowDecisionViews(rows: unknown): ShadowDecisionView[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    const r = asRecord(row);
    if (!r) return [];
    return [{
      id: str(r.id) ?? '',
      planVersion: typeof r.plan_version === 'number' ? r.plan_version : 0,
      decision: r.decision === 'reject' ? 'reject' as const : 'approve' as const,
      at: typeof r.at === 'number' ? r.at : 0,
      wouldCreate: wouldCreateItems(r.would_create),
    }];
  }).sort((a, b) => b.at - a.at);
}

/** Error codes of `POST /plans/:id/decide` after which the shown version is no longer the one to decide. */
const RELOAD_CODES: ReadonlySet<string> = new Set(['general_plan_changed', 'general_already_decided', 'general_evidence_stale', 'general_plan_not_found']);

export type DecideView =
  | { kind: 'shadow'; decision: 'approve' | 'reject'; wouldCreate: WouldCreateItem[] }
  | { kind: 'recorded'; outcome: string }
  | { kind: 'refused'; code: string | null; reload: boolean };

/** How the app reads a decide answer: status plus parsed body. */
export function decideView(status: number, body: unknown, decision: 'approve' | 'reject'): DecideView {
  const b = asRecord(body);
  if (status >= 200 && status < 300 && b && b.ok === true) {
    if (b.outcome === 'shadow_record') return { kind: 'shadow', decision, wouldCreate: wouldCreateItems(b.wouldCreate) };
    return { kind: 'recorded', outcome: typeof b.outcome === 'string' ? b.outcome : 'recorded' };
  }
  const code = b && typeof b.code === 'string' ? b.code : null;
  return { kind: 'refused', code, reload: code !== null && RELOAD_CODES.has(code) };
}

/** Which whole-page state an error answer of any General route stands for. */
export type GeneralGate = 'off' | 'not_person' | null;

export function generalGate(status: number, body: unknown): GeneralGate {
  const code = asRecord(body)?.code;
  if (status === 404 && code === 'general_off') return 'off';
  if (status === 403 && code === 'general_not_person') return 'not_person';
  return null;
}

/** The surface a message is sent from: a phone-sized or touch-only screen is `mobile`. */
export function surfaceFor(width: number, coarsePointer: boolean): GeneralSurface {
  return width < 768 || coarsePointer ? 'mobile' : 'desktop';
}

/** A fresh key for one message or one decision; generated once and reused for every retry. */
export function newIdemKey(prefix: string, random: () => string = defaultRandom): string {
  return `${prefix}-${random()}`;
}

function defaultRandom(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Stream and state together without a gap (design 2.3): on every (re)connect the client
 * buffers what the stream sends, reads the state (with its `cursor`), then applies the
 * buffered events above the cursor. Afterwards an event applies once, by id.
 */
export class GeneralStreamSync {
  private buffering = true;
  private buffer: GeneralStreamEvent[] = [];
  private applied = 0;

  /** A new connection: buffer until the state that goes with it is read. */
  resync(): void {
    this.buffering = true;
    this.buffer = [];
  }

  /** The events to apply now for one frame (none while buffering or when already applied). */
  push(event: GeneralStreamEvent): GeneralStreamEvent[] {
    if (this.buffering) {
      this.buffer.push(event);
      return [];
    }
    if (event.id <= this.applied) return [];
    this.applied = event.id;
    return [event];
  }

  /** The state of `cursor` is on screen: the buffered events after it, in order, once each. */
  stateLoaded(cursor: number): GeneralStreamEvent[] {
    this.buffering = false;
    this.applied = Math.max(0, cursor);
    const out: GeneralStreamEvent[] = [];
    for (const event of [...this.buffer].sort((a, b) => a.id - b.id)) {
      if (event.id <= this.applied) continue;
      this.applied = event.id;
      out.push(event);
    }
    this.buffer = [];
    return out;
  }

  get cursor(): number {
    return this.applied;
  }

  get isBuffering(): boolean {
    return this.buffering;
  }
}

/** A stream frame's data, or null when it is not one. */
export function parseStreamFrame(data: string): GeneralStreamEvent | null {
  try {
    const raw = asRecord(JSON.parse(data));
    if (!raw || typeof raw.kind !== 'string' || typeof raw.id !== 'number' || !Number.isSafeInteger(raw.id)) return null;
    return { kind: raw.kind, id: raw.id, payload: raw.payload };
  } catch {
    return null;
  }
}

/** A turn view from a stream payload or a route answer, or null. */
export function parseTurn(raw: unknown): GeneralTurn | null {
  const r = asRecord(raw);
  if (!r || typeof r.id !== 'string' || typeof r.state !== 'string') return null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    id: r.id,
    state: r.state as TurnState,
    surface: typeof r.surface === 'string' ? r.surface : '',
    missionId: str(r.missionId),
    userEventId: num(r.userEventId),
    answerEventId: num(r.answerEventId),
    outcome: str(r.outcome),
    error: str(r.error),
    mergedInto: str(r.mergedInto),
    createdAt: num(r.createdAt) ?? 0,
    updatedAt: num(r.updatedAt) ?? 0,
  };
}

interface MissionEvent {
  id: number;
  type: string;
  payload: unknown;
}

function assistantText(payload: unknown): string {
  const p = asRecord(payload);
  const message = asRecord(p?.message);
  const content = message?.content;
  if (Array.isArray(content)) {
    return content
      .map((block) => asRecord(block))
      .filter((block): block is Record<string, unknown> => !!block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('\n');
  }
  if (typeof content === 'string') return content;
  return typeof p?.text === 'string' ? p.text : '';
}

/**
 * The General's answer to one turn, from the conversation's events after the person's message:
 * the turn's `result` text, else the last assistant text before it. Null when there is none.
 */
export function answerFromEvents(events: unknown, userEventId: number | null, answerEventId: number | null): string | null {
  if (!Array.isArray(events)) return null;
  const rows = events
    .map((e) => asRecord(e))
    .filter((e): e is Record<string, unknown> => !!e && typeof e.id === 'number' && typeof e.type === 'string')
    .map((e) => ({ id: e.id as number, type: e.type as string, payload: e.payload }) satisfies MissionEvent)
    .filter((e) => (userEventId === null || e.id > userEventId) && (answerEventId === null || e.id <= answerEventId))
    .sort((a, b) => a.id - b.id);
  const result = answerEventId === null
    ? rows.find((e) => e.type === 'result')
    : rows.find((e) => e.id === answerEventId);
  const resultText = asRecord(result?.payload)?.result;
  if (typeof resultText === 'string' && resultText.trim()) return resultText.trim();
  const until = result?.id ?? Number.POSITIVE_INFINITY;
  for (const e of [...rows].reverse()) {
    if (e.id > until || e.type !== 'assistant') continue;
    const text = assistantText(e.payload).trim();
    if (text) return text;
  }
  return null;
}

/** A short, readable line of an evidence payload; the full payload stays behind a toggle. */
export function evidenceSummary(payload: unknown, max = 240): string | null {
  const p = asRecord(payload);
  if (!p) return typeof payload === 'string' && payload.trim() ? clip(payload.trim(), max) : null;
  for (const key of ['summary', 'title', 'text', 'note', 'query', 'license', 'url']) {
    const v = p[key];
    if (typeof v === 'string' && v.trim()) return clip(v.trim(), max);
  }
  return null;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
