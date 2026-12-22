/**
 * The General's view in the app (`/general`, P13 design 11.2 and 2.3): the pure part.
 *
 * Shapes mirror the daemon's General routes (`orchestrator/src/plugins-bundled/general/
 * {routes,plan-routes,stream}.ts`); the two packages share no code. Everything here is free
 * of React and of fetch, so the tests read it directly.
 */

import { isSilentPayload } from './silent-answer';
import { isRetryableStatus } from './gpt-live/general-voice';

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
  /** The person the daemon verified for this request: the owner of everything below. */
  personId?: string;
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
/** The stream's first frame: whose stream it is (p13s7codex4 H2). */
export const GENERAL_HELLO_KIND = 'general_hello';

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
  private loaded = false;
  /** The id a resumed stream replays after; events above it apply even below the new state's cursor. */
  private floor: number | null = null;
  /** One per connection: a state read for an older one must not release a newer one's buffer (p13s7codex3 M3). */
  private gen = 0;
  /** The snapshot running for this connection: a second request shares it instead of reading again. */
  private running: { gen: number; done: Promise<boolean> } | null = null;

  /**
   * A new connection: buffer until the state that goes with it is read. With `resume`, and once a
   * state was applied, the stream is to be opened with `after` = the returned id, so events written
   * while the connection was down come back (the state holds open turns only). A `general_reset`
   * (pruned events) resyncs without it: the new state is the starting point.
   */
  resync(resume = false): number | null {
    this.buffering = true;
    this.buffer = [];
    this.floor = resume && this.loaded ? this.applied : null;
    this.gen += 1;
    return this.floor;
  }

  /** The current connection; `stateLoaded` for another one changes nothing. */
  get generation(): number {
    return this.gen;
  }

  /** The snapshot already running for the current connection, if any (`loadSnapshot` only). */
  snapshotRunning(): Promise<boolean> | null {
    return this.running?.gen === this.gen ? this.running.done : null;
  }

  /** Registers (or, with null, clears) the snapshot of connection `gen` (`loadSnapshot` only). */
  setSnapshotRunning(gen: number, done: Promise<boolean> | null): void {
    if (done) this.running = { gen, done };
    else if (this.running?.gen === gen) this.running = null;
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

  /**
   * The state of `cursor` is on screen: the buffered events after it, in order, once each.
   * Only the first state of a connection moves the cursor: a later one (Retry, a second read)
   * may be newer than frames still on their way, and jumping to it would drop them (p13s7codex3 M3).
   * `gen`: the connection the state was read for; a stale one changes nothing.
   */
  stateLoaded(cursor: number, gen: number = this.gen): GeneralStreamEvent[] {
    if (gen !== this.gen || !this.buffering) return [];
    this.buffering = false;
    this.loaded = true;
    this.applied = this.floor ?? Math.max(0, cursor);
    this.floor = null;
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

/**
 * Reads the state and, only when it came, applies the buffered events (p13s7codex1 M3): the one
 * path for the first read, every reconnect and the retry button, so the stream never stays buffered
 * behind a state that was read some other way. One read per connection at a time: a request while
 * one runs shares it (p13s7codex3 M3). False when the state did not come, the page went away or a
 * newer connection started meanwhile.
 */
export function loadSnapshot(
  sync: GeneralStreamSync,
  load: () => Promise<number | null>,
  apply: (event: GeneralStreamEvent) => void,
  stopped: () => boolean = () => false,
): Promise<boolean> {
  const running = sync.snapshotRunning();
  if (running) return running;
  const gen = sync.generation;
  let settled = false;
  const done = (async (): Promise<boolean> => {
    try {
      const cursor = await load();
      if (stopped() || cursor === null || gen !== sync.generation) return false;
      for (const event of sync.stateLoaded(cursor, gen)) apply(event);
      return true;
    } finally {
      settled = true;
      sync.setSnapshotRunning(gen, null);
    }
  })();
  if (!settled) sync.setSnapshotRunning(gen, done);
  return done;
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
  // The quiet ending is no answer: its turn's result repeats the word.
  const quiet = rows.filter((e) => e.type === 'assistant' && isSilentPayload(e.payload)).map((e) => assistantText(e.payload).trim());
  if (typeof resultText === 'string' && resultText.trim() && !quiet.includes(resultText.trim())) return resultText.trim();
  const until = result?.id ?? Number.POSITIVE_INFINITY;
  for (const e of [...rows].reverse()) {
    if (e.id > until || e.type !== 'assistant' || isSilentPayload(e.payload)) continue;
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

/**
 * The chat history of this browser, one key per verified person (p13s7codex1 H1): another account
 * signing in on the same profile never sees it. The person comes from the daemon's state answer;
 * before it came, nothing is read or written.
 */
export const LEGACY_CHAT_STORAGE_KEY = 'timon.general.chat.v1';
const CHAT_STORAGE_PREFIX = 'timon.general.chat.v2:';

export function chatStorageKey(personId: unknown): string | null {
  return typeof personId === 'string' && personId.trim() ? `${CHAT_STORAGE_PREFIX}${encodeURIComponent(personId)}` : null;
}

export function personOfState(state: GeneralState | { personId?: unknown } | null | undefined): string | null {
  return typeof state?.personId === 'string' && state.personId.trim() ? state.personId : null;
}

/** The surfaces a chat entry is sent with; `voice` for spoken ones. */
export type ChatSurface = GeneralSurface | 'voice';
const CHAT_SURFACES: ReadonlySet<string> = new Set(['desktop', 'mobile', 'voice']);

/** One message of this device and what became of it, as stored. */
export interface StoredChatEntry {
  key: string;
  text: string;
  at: number;
  turn: GeneralTurn | null;
  answer: string | null;
  /** The answer could not be read here: the full conversation has it. */
  answerMissing: boolean;
  sending: boolean;
  sendError: string | null;
  /** Spoken, not typed: sent with surface `voice`, its answer is read aloud. */
  voice?: boolean;
  /** No receipt yet; the same key goes out again by itself. */
  retrying?: boolean;
  /** The surface of the first try, reused by every retry: the daemon's fingerprint holds it. */
  surface?: ChatSurface;
  /** Restored without a receipt or an error: whether it arrived is unknown, a retry is offered. */
  unconfirmed?: boolean;
}

/** The surface to send an entry with: the stored one, else voice or the current screen's. */
export function entrySurface(entry: Pick<StoredChatEntry, 'surface' | 'voice'>, current: GeneralSurface): ChatSurface {
  if (typeof entry.surface === 'string' && CHAT_SURFACES.has(entry.surface)) return entry.surface;
  return entry.voice ? 'voice' : current;
}

/**
 * The stored entries of one key. Nothing is in flight after a reload: an entry without a receipt
 * and without an error is `unconfirmed` (p13s7codex1 M6) and offers a retry with its own key.
 */
export function restoreChatEntries(raw: string | null): StoredChatEntry[] {
  if (!raw) return [];
  let list: unknown;
  try { list = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.flatMap((row) => {
    const e = asRecord(row);
    if (!e || typeof e.key !== 'string' || typeof e.text !== 'string') return [];
    const turn = e.turn == null ? null : parseTurn(e.turn);
    const sendError = typeof e.sendError === 'string' && e.sendError ? e.sendError : null;
    const surface = typeof e.surface === 'string' && CHAT_SURFACES.has(e.surface) ? e.surface as ChatSurface : undefined;
    return [{
      key: e.key,
      text: e.text,
      at: typeof e.at === 'number' ? e.at : 0,
      turn,
      answer: typeof e.answer === 'string' ? e.answer : null,
      answerMissing: e.answerMissing === true,
      sending: false,
      sendError,
      ...(e.voice === true ? { voice: true } : {}),
      retrying: false,
      ...(surface ? { surface } : {}),
      unconfirmed: turn === null && sendError === null,
    }];
  });
}

/**
 * Mirror of the daemon's `EXECUTABLE_APPROVAL` (orchestrator/src/general-approve.ts): until S6
 * switches it on, a decision in `on` is refused with `general_not_executable` (p13s7codex1 M7).
 */
export const EXECUTABLE_APPROVAL_AVAILABLE = false;

/** What the approval card can do in a mode: record a shadow decision, nothing yet, or unknown. */
export function decideAvailability(mode: GeneralMode | null | undefined): 'shadow' | 'executable' | 'not_executable' | 'unknown' {
  if (mode === 'shadow') return 'shadow';
  if (mode === 'on') return EXECUTABLE_APPROVAL_AVAILABLE ? 'executable' : 'not_executable';
  return 'unknown';
}

/**
 * What one `submit` answer means. A receipt is only a body with a turn: a 2xx whose body was cut
 * off (`readJson` null) is unknown, so the voice outbox repeats it with the same key and a typed
 * message is shown unconfirmed with its retry (p13s7codex2 M4). `auto`: the voice outbox.
 */
export type SubmitOutcome =
  | { kind: 'ack'; turn: GeneralTurn }
  | { kind: 'retry' }
  | { kind: 'unconfirmed' }
  | { kind: 'refused' }
  /** Another account is signed in now (p13s7codex3 H2): the page reloads; nothing is dropped. */
  | { kind: 'person_changed' }
  /** Signed out (401): the page goes to the login; a spoken entry stays in its outbox (p13s7codex4 M5). */
  | { kind: 'signed_out' };

/** The daemon's answer to a write or stream for a person who is no longer the signed-in one. */
export function isPersonChanged(status: number, body: unknown): boolean {
  return status === 409 && asRecord(body)?.code === 'general_person_changed';
}

/** `expected`: the person the page sent for; a receipt naming another one is a switch, not an ack. */
export function submitOutcome(res: { ok: boolean; status: number }, body: unknown, auto: boolean, expected?: string | null): SubmitOutcome {
  if (isPersonChanged(res.status, body)) return { kind: 'person_changed' };
  if (res.status === 401) return { kind: 'signed_out' };
  if (!res.ok) return auto && isRetryableStatus(res.status) ? { kind: 'retry' } : { kind: 'refused' };
  const named = asRecord(body)?.personId;
  if (expected && typeof named === 'string' && named !== expected) return { kind: 'person_changed' };
  const turn = parseTurn(asRecord(body)?.turn);
  if (turn) return { kind: 'ack', turn };
  return auto ? { kind: 'retry' } : { kind: 'unconfirmed' };
}

/**
 * What the caller of `submit` hears for an outcome that leaves the page (another person, signed out):
 * the voice outbox keeps the utterance under its person and repeats it after the next sign-in
 * (p13s7codex4 M5); a typed message is refused.
 */
export function deliverResultOf(outcome: SubmitOutcome, auto: boolean): 'ack' | 'retry' | 'refused' {
  switch (outcome.kind) {
    case 'ack': return 'ack';
    case 'retry': case 'unconfirmed': return 'retry';
    case 'person_changed': case 'signed_out': return auto ? 'retry' : 'refused';
    case 'refused': return 'refused';
  }
}

/** A General read of the app for the person the page shows (p13s7codex4 M4): the daemon answers 409 for another one. */
export function generalApiUrl(path: string, personId: string | null): string {
  const base = `/api/ui/general/${path}`;
  return personId ? `${base}?person=${encodeURIComponent(personId)}` : base;
}

/** The `?person=` of an app route's request, to forward to the daemon ('' when absent or malformed). */
export function personQuery(requestUrl: string): string {
  const person = new URL(requestUrl, 'http://local').searchParams.get('person');
  return person !== null && person !== '' && person.length <= 200 ? `?person=${encodeURIComponent(person)}` : '';
}

/** How the page leaves: a plain reload (another person or not a person any more), or the login (signed out). */
export type PageLeave = 'reload' | 'login';

/**
 * The person a `/general` page shows, for its whole life (p13s7codex4, a hard cut): the first verified
 * person is adopted; any answer naming another one, a 409 `general_person_changed`, a 401 or "not a
 * person" after a person was shown makes the page leave (reload or login) instead of resetting in
 * place, so nothing of one person (draft, buffered events, answers in flight) reaches another's view.
 */
export class PagePerson {
  private started: string | null = null;
  private left = false;

  constructor(private readonly leave: (how: PageLeave) => void) {}

  get person(): string | null {
    return this.started;
  }

  get leaving(): boolean {
    return this.left;
  }

  /** Leaves the page now (once): another person, or signed out. */
  leaveNow(how: PageLeave): false {
    if (!this.left) {
      this.left = true;
      this.leave(how);
    }
    return false;
  }

  /** A person named by the daemon (an answer's `personId`, the stream hello): true when it is this page's. */
  named(personId: unknown): boolean {
    if (this.left) return false;
    const id = typeof personId === 'string' && personId.trim() ? personId : null;
    if (id === null) return false;
    if (this.started === null) { this.started = id; return true; }
    return id === this.started || this.leaveNow('reload');
  }

  /** The stream's first frame. */
  hello(payload: unknown): boolean {
    return this.named(asRecord(payload)?.personId);
  }

  /**
   * One General answer: true when the caller may go on with it, a success of this page's person or
   * an ordinary error (shown as such). False when it is to be dropped; the page may be leaving.
   */
  accept(status: number, body: unknown): boolean {
    if (this.left) return false;
    if (status === 401) return this.leaveNow('login');
    if (isPersonChanged(status, body)) return this.leaveNow('reload');
    if (status === 403 && asRecord(body)?.code === 'general_not_person') return this.started === null ? true : this.leaveNow('reload');
    if (status < 200 || status >= 300) return true;
    return this.named(asRecord(body)?.personId);
  }
}

/** The stream of one person: the daemon refuses it once another one is signed in (p13s7codex3 H2). */
export function generalStreamUrl(after: number | null, personId: string): string {
  const query = [...(after === null ? [] : [`after=${after}`]), `person=${encodeURIComponent(personId)}`];
  return `/api/ui/general/stream?${query.join('&')}`;
}
