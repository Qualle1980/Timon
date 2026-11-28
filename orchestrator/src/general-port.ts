/**
 * P13 S2-1 — `GeneralPort.submit` and the turn queue (design Kap. 2 steps 1-7 and 9, 2.2).
 *
 * One General instance per person. Every input (a person's message, or a system receipt the
 * S2a turn boundary queued instead of delivering) waits as a durable receipt in `general_turns`;
 * exactly one turn per General is in work (`inflight_turn_id`), the next one is delivered only
 * after the end result of the running one (`turn_complete` carrying its `generalTurnId`).
 * The HTTP routes, the stream and the person/owner check of the request live in S2-2; this module
 * takes the already resolved identity and never reads it from a body.
 */
import { createHash, randomUUID } from 'node:crypto';
import { bus, type BusEvent } from './bus.js';
import { dbApi, generalStore } from './db.js';
import { loadConfig, rebaseAtBoundary, respawnWithResume, sendToAgent, spawnAgent, steerMission, turnRetryPending } from './agent.js';
import { defaultBackendName } from './backends/index.js';
import { attachmentsRefusal } from './backends/capabilities.js';
import { durableTurnEnd, onSystemReceiptQueued, receiptOf, type GeneralTurnKey } from './general-turn.js';
import { composeChatTurn, discardChatAttachments, persistChatAttachments, type SkippedAttachment } from './chat-attachments.js';
import { resolveReplyTo } from './reply-to.js';
import { mainAgentName } from './main-agent.js';
import { runAttendedByPerson } from './mission-autonomy.js';
import { settingStr } from './settings.js';
import type { UserEventOrigin } from './user-origin.js';
import type { GeneralAttachment, GeneralInstance, TurnReceiptRow } from './general/store.js';
import { reduceTurn } from './general/turn-state.js';
import type { GeneralMode, Surface, TurnMode, TurnState } from './general/types.js';

export const GENERAL_SETTING = 'TIMON_GENERAL';
const MAX_TEXT = 20_000;
const MAX_KEY = 200;
/** Files in one turn, as in the chat composer. */
const MAX_FILES = 20;
const TERMINAL: ReadonlySet<TurnState> = new Set<TurnState>(['answered', 'cancelled', 'failed', 'merged', 'uncertain']);

/** `TIMON_GENERAL`: anything but `shadow`/`on` reads `off` (design 7, default off). */
export function generalMode(): GeneralMode {
  const v = settingStr(GENERAL_SETTING).trim().toLowerCase();
  return v === 'on' || v === 'shadow' ? v : 'off';
}

/** Who submits, resolved by the route from the auth chain (2.3) — never from the body. */
export interface SubmitActor {
  readonly person: boolean;
  readonly userId: string;
}

export interface SubmitInput {
  readonly actor: SubmitActor;
  readonly surface: Surface;
  readonly text: string;
  readonly idempotencyKey: string;
  readonly replyTo?: number | null;
  /** `steer`: redirect the turn in work (Kap. 2 step 5); without one it waits like a message. */
  readonly mode?: TurnMode;
  /** Files as the chat sends them (`{name, data: base64, mime}`): stored before the receipt, never in it. */
  readonly attachments?: readonly unknown[];
}

export type SubmitResult =
  | { ok: true; generalId: string; missionId: string | null; turnId: string; state: TurnState; duplicate: boolean; skipped?: SkippedAttachment[] }
  | { ok: false; code: 'general_off' | 'not_person' | 'input_invalid' | 'no_main_seat' | 'fingerprint_conflict' | 'busy' | 'attachments_unsupported'; message: string };

function fingerprintOf(input: SubmitInput): string {
  // `mode` and files only when present: a plain message keeps the fingerprint it had before S2-2b.
  const files = (input.attachments ?? []).map((a) => {
    const f = (a ?? {}) as { name?: unknown; mime?: unknown; data?: unknown };
    return createHash('sha256').update(JSON.stringify([f.name ?? null, f.mime ?? null, f.data ?? null])).digest('hex');
  });
  const stable = JSON.stringify({
    text: input.text, replyTo: input.replyTo ?? null, surface: input.surface, ...(input.mode === 'steer' ? { mode: 'steer' } : {}),
    ...(files.length > 0 ? { files } : {}),
  });
  return createHash('sha256').update(stable).digest('hex');
}

const fail = (code: Extract<SubmitResult, { ok: false }>['code'], message: string): SubmitResult => ({ ok: false, code, message });

/** Steps 1-5: switch, person, instance, durable receipt with the full input; then the queue runs. */
export async function submit(input: SubmitInput): Promise<SubmitResult> {
  if (generalMode() === 'off') return fail('general_off', 'the General is switched off');
  if (!input.actor.person || !input.actor.userId) return fail('not_person', 'only the signed-in person may write to the General');
  if (typeof input.text !== 'string' || input.text.trim().length === 0 || input.text.length > MAX_TEXT) {
    return fail('input_invalid', `text must be 1..${MAX_TEXT} characters`);
  }
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0 || input.idempotencyKey.length > MAX_KEY) {
    return fail('input_invalid', 'idempotencyKey required');
  }
  if (input.mode !== undefined && input.mode !== 'message' && input.mode !== 'steer') {
    return fail('input_invalid', 'mode must be message or steer');
  }
  if (input.attachments !== undefined && (!Array.isArray(input.attachments) || input.attachments.length > MAX_FILES)) {
    return fail('input_invalid', `attachments must be a list of at most ${MAX_FILES} files`);
  }
  const owner = input.actor.userId;
  let instance = generalStore.getInstanceByOwner(owner);
  if (!instance) {
    const agentName = mainAgentName();
    if (!agentName) return fail('no_main_seat', 'no main agent is set up yet');
    instance = generalStore.ensureInstance({ id: randomUUID(), ownerUserId: owner, agentName, now: Date.now() }).instance;
  }
  if (input.replyTo != null) {
    // Only a message of this General's conversation can be replied to (as in the chat route).
    const conv = instance.conversationMissionId;
    const reply = conv ? resolveReplyTo(conv, { event_id: input.replyTo }) : null;
    if (!reply || !reply.ok) return fail('input_invalid', 'the message replied to is not part of this conversation');
  }
  const skipped: SkippedAttachment[] = [];
  let files: GeneralAttachment[] = [];
  if (input.attachments && input.attachments.length > 0) {
    const refusal = attachmentsRefusal(backendOf(instance), input.attachments);
    if (refusal) return fail('attachments_unsupported', refusal);
    // The files go to the conversation's own folder (the only one its agent may read): its id is
    // fixed now when the mission does not exist yet; the first delivery spawns with that id.
    const missionId = generalStore.reserveConversation(instance.id, randomUUID());
    if (!missionId) return fail('busy', 'the conversation could not be prepared, try again');
    try {
      files = persistChatAttachments(missionId, input.attachments, skipped);
    } catch (err) {
      return fail('busy', `the files could not be stored: ${(err as Error).message}`);
    }
  }
  const r = generalStore.reserveTurn({
    id: randomUUID(), generalId: instance.id, ownerUserId: owner, kind: 'person', idemKey: input.idempotencyKey,
    fingerprint: fingerprintOf(input), surface: input.surface, mode: input.mode === 'steer' ? 'steer' : null, inputText: input.text,
    inputAttachments: files, replyTo: input.replyTo == null ? null : String(input.replyTo), now: Date.now(),
  });
  // A retry (or a refused write) owns no files: the stored receipt keeps the ones of its first try.
  if (r.kind !== 'reserved') discardChatAttachments(files);
  if (r.kind === 'conflict') return fail('busy', 'the receipt could not be stored, try again');
  if (r.kind === 'duplicate') {
    if (!r.sameFingerprint) return fail('fingerprint_conflict', 'this idempotencyKey was used for a different input');
    return { ok: true, generalId: instance.id, missionId: r.turn.missionId, turnId: r.turn.id, state: r.turn.state, duplicate: true };
  }
  await (input.mode === 'steer' ? steerTurn(instance.id, r.turn.id) : pump(instance.id));
  const now = generalStore.getTurn(r.turn.id)!;
  return {
    ok: true, generalId: instance.id, missionId: now.missionId, turnId: now.id, state: now.state, duplicate: false,
    ...(skipped.length > 0 ? { skipped } : {}),
  };
}

/** The backend the conversation runs on (its override, else the General agent's), as the send route reads it. */
function backendOf(instance: GeneralInstance): string {
  const mission = instance.conversationMissionId ? dbApi.getMission(instance.conversationMissionId) : undefined;
  const agent = instance.agentName ?? mainAgentName();
  return mission?.backend_override
    ?? (() => { try { return agent ? loadConfig(agent).backend : undefined; } catch { return undefined; } })()
    ?? defaultBackendName();
}

/** The receipt of one of the person's turns (a client asking after a lost answer); foreign = null. */
export function turnOf(ownerUserId: string, turnId: string): TurnReceiptRow | null {
  const t = generalStore.getTurn(turnId);
  return t && t.ownerUserId === ownerUserId ? t : null;
}

// --- the queue: one turn in work per General ---

/**
 * Pumps and steers run one after another per General: two submits never deliver two turns, and
 * the end of a turn a steer stops is handled only after the steer recorded its own receipt.
 */
const pumps = new Map<string, Promise<void>>();

function serial(generalId: string, work: () => Promise<void>): Promise<void> {
  const prev = pumps.get(generalId) ?? Promise.resolve();
  const next = prev.then(work).catch((err: unknown) => {
    console.warn(`[general] queue of ${generalId.slice(0, 8)}: ${(err as Error).message}`);
  });
  pumps.set(generalId, next);
  void next.finally(() => { if (pumps.get(generalId) === next) pumps.delete(generalId); });
  return next;
}

export function pump(generalId: string): Promise<void> {
  return serial(generalId, () => pumpOnce(generalId));
}

/** A person's steer (Kap. 2 step 5): redirects the turn in work, in the queue's order. */
export function steerTurn(generalId: string, turnId: string): Promise<void> {
  return serial(generalId, () => steerOnce(generalId, turnId));
}

/**
 * `steerMission` with the steer's own key. Native: the receipt is `merged` into the running turn
 * (one answer for both). Stopped and restarted (ACP cancel, one-shot restart): the steer is the turn
 * in work now. Queued behind a live stdin: it waits, first in line. A lost acknowledgement of a
 * native send is `uncertain` and never sent again. No turn to redirect: it waits like a message.
 */
async function steerOnce(generalId: string, turnId: string): Promise<void> {
  const instance = generalStore.getInstance(generalId);
  const b = generalStore.getTurn(turnId);
  if (!instance || !b || b.state !== 'reserved') return pumpOnce(generalId);
  const a = instance.inflightTurnId ? generalStore.getTurn(instance.inflightTurnId) : null;
  // Only a turn that reached its agent can be redirected.
  if (!a || a.state !== 'delivered' || !a.missionId) return pumpOnce(generalId);
  try {
    const { text, presentation } = turnText(a.missionId, b);
    const steer = () => steerMission(a.missionId!, text, originOf(b), undefined, presentation, keyOf(b));
    // A person's steer is attended like their message (P16a-2): the HTTP submit has returned.
    const r = b.kind === 'person'
      ? await runAttendedByPerson(a.missionId, steer, { userId: b.ownerUserId })
      : await steer();
    const now = generalStore.getTurn(turnId)!;
    const aNow = generalStore.getTurn(a.id)!;
    if (r.general === 'uncertain' && now.state === 'reserved') {
      settle(now, 'reserved', { state: 'uncertain', error: 'the steer was sent, its acknowledgement was lost' });
    } else if (now.state === 'delivered' || (now.state === 'linked' && TERMINAL.has(aNow.state))) {
      generalStore.setInflightTurn(generalId, now.id);
    }
    // Linked while A still runs (its cancel was not acknowledged in time): B waits for A's end.
  } catch (err) {
    const cur = generalStore.getTurn(turnId);
    if (cur && !TERMINAL.has(cur.state)) {
      const sent = cur.steerMethod === 'native' || cur.launchStartedAt !== null || cur.userEventId !== null;
      settle(cur, cur.state, { state: sent ? 'uncertain' : 'failed', error: `steer failed: ${(err as Error).message}` });
    }
    if (generalStore.getInstance(generalId)?.inflightTurnId === turnId) generalStore.setInflightTurn(generalId, null);
  }
  await pumpOnce(generalId);
}

async function pumpOnce(generalId: string): Promise<void> {
  const instance = generalStore.getInstance(generalId);
  if (!instance) return;
  if (instance.inflightTurnId) {
    const cur = generalStore.getTurn(instance.inflightTurnId);
    if (cur && !TERMINAL.has(cur.state)) {
      // Linked but not delivered (the backend said turn_in_flight), or claimed and never linked
      // (a crash between the two writes): try the delivery again.
      if (cur.state === 'linked' || cur.state === 'reserved') await deliver(instance.id, cur);
      return;
    }
    // P14 S2: the boundary between the turn that settled and the next receipt.
    if (cur?.missionId) await boundary(generalId, cur);
    generalStore.setInflightTurn(generalId, null);
  }
  // A waiting steer goes first: it was meant for the turn that just ended, not after the others.
  // `linked` too: a steer whose stopped turn had not ended yet waits linked for its delivery.
  const waiting = generalStore.listInbox(generalId).filter((t) => t.state === 'reserved' || t.state === 'linked');
  const next = waiting.find((t) => t.mode === 'steer') ?? waiting[0];
  if (!next) return;
  generalStore.setInflightTurn(generalId, next.id);
  await deliver(generalId, next);
}

/** P14 S2: a rebase at this boundary when it is due (`rebaseAtBoundary`); never blocks the queue. */
async function boundary(generalId: string, ended: TurnReceiptRow): Promise<void> {
  try {
    await rebaseAtBoundary(ended.missionId!, generalId, {
      kind: ended.kind, state: ended.state, answerEventId: ended.answerEventId,
      fromMs: ended.launchStartedAt ?? ended.createdAt, toMs: ended.updatedAt,
    });
  } catch (err) {
    console.warn(`[general] rebase of ${ended.missionId!.slice(0, 8)} skipped: ${(err as Error).message}`);
  }
}

const keyOf = (t: TurnReceiptRow): GeneralTurnKey => ({ turnId: t.id, surface: t.surface, kind: t.kind });

/**
 * A system receipt is the daemon's text, never a bubble of the person. It keeps the sender it
 * was queued with (a worker request's ids), so the delivery is recorded against that request.
 */
function originOf(t: TurnReceiptRow): UserEventOrigin | null {
  if (t.kind !== 'system') return null;
  if (t.inputOrigin) {
    try { return JSON.parse(t.inputOrigin) as UserEventOrigin; } catch { /* stored by us: fall back */ }
  }
  return { kind: 'system', from: 'timon' };
}

/** Steps 6-7: link before the start, spawn in process with the same id, or deliver to the live mission. */
async function deliver(generalId: string, turn: TurnReceiptRow): Promise<void> {
  if (turn.state === 'reserved' && turn.steerMethod === 'native') {
    // A native steer send began (a crash before its ack): it may hold in the backend, never resend.
    settle(turn, 'reserved', { state: 'uncertain', error: 'a native steer send began before a restart' });
    generalStore.setInflightTurn(generalId, null);
    queueMicrotask(() => { void pump(generalId); });
    return;
  }
  const instance = generalStore.getInstance(generalId)!;
  const now = Date.now();
  try {
    let missionId = turn.missionId ?? instance.conversationMissionId;
    const row = missionId ? dbApi.getMission(missionId) : undefined;
    // A person's queued turn must launch attended (P16a-2): the HTTP submit has already returned.
    const launch = async (): Promise<void> => {
      if (!row) {
        // Link without a mission row: spawn with the SAME id (never a second mission).
        missionId = missionId ?? randomUUID();
        generalStore.linkGeneralMission({ generalId, missionId, now });
        if (turn.state === 'reserved') settle(turn, 'reserved', { state: 'linked', missionId });
        const agentName = instance.agentName ?? mainAgentName();
        if (!agentName) throw new Error('no main agent');
        // The mission acts for the person who owns the General, never with system identity.
        // The first text is composed like every later one: its files (and a quote) reach the agent.
        const first = turnText(missionId, turn);
        await spawnAgent(agentName, first.text, { channel: 'general' }, {
          missionId, general: keyOf(turn), origin: originOf(turn) ?? undefined, ownerUserId: instance.ownerUserId,
          presentation: first.presentation,
          // A new General conversation starts its own session: the agent's latest one (the main seat's
          // chat, begun with Claude Code's full launch and the person's CLAUDE.md, or another backend's
          // or launch's) never carries on into it. Later turns resume this mission's own session.
          explicitResume: null,
        });
        return;
      }
      if (turn.state === 'reserved') settle(turn, 'reserved', { state: 'linked', missionId });
      const linked = generalStore.getTurn(turn.id)!;
      const { text, presentation } = turnText(missionId!, linked);
      // A message written in the thread continues it, session or not (as the chat route does).
      const how = { general: keyOf(linked), replayContext: true };
      const outcome = await sendToAgent(missionId!, text, undefined, originOf(linked), presentation, linked.inputText, how);
      if (outcome === 'no_live_process') {
        const resumed = await respawnWithResume(missionId!, text, undefined, originOf(linked), presentation, linked.inputText, how);
        // Refused before any launch: the text reached no backend, the next turn must not wait on it.
        if (!resumed) throw new Error('the conversation could not be resumed');
      }
      // 'turn_in_flight': the receipt stays linked; the next turn_complete of the mission retries.
    };
    if (turn.kind === 'person') {
      await runAttendedByPerson(missionId ?? null, launch, { userId: turn.ownerUserId });
    } else {
      await launch();
    }
  } catch (err) {
    const cur = generalStore.getTurn(turn.id);
    if (cur && !TERMINAL.has(cur.state)) {
      // The text may have reached a backend once the launch began: no automatic resend (2.2).
      const state: TurnState = cur.launchStartedAt !== null || cur.userEventId !== null ? 'uncertain' : 'failed';
      settle(cur, cur.state, { state, error: `delivery failed: ${(err as Error).message}` });
    }
    generalStore.setInflightTurn(generalId, null);
    queueMicrotask(() => { void pump(generalId); });
  }
}

/** The stored input as the agent reads it: with its files and the quoted message it replies to. */
function turnText(missionId: string, t: TurnReceiptRow): { text: string; presentation?: ReturnType<typeof composeChatTurn>['presentation'] } {
  const files = [...t.inputAttachments];
  if (t.replyTo === null && files.length === 0) return { text: t.inputText };
  let target = null;
  if (t.replyTo !== null) {
    const reply = resolveReplyTo(missionId, { event_id: Number(t.replyTo) });
    if (!reply.ok || !reply.target) throw new Error('the message replied to is gone');
    target = reply.target;
  }
  return composeChatTurn({ expanded: t.inputText }, files, undefined, undefined, target);
}

function settle(turn: TurnReceiptRow, expected: TurnState, patch: Parameters<typeof generalStore.updateTurn>[2]): void {
  const r = generalStore.updateTurn(turn.id, expected, patch, Date.now());
  if (r !== 'ok') throw new Error(`receipt ${turn.id} moved meanwhile (${r})`);
}

// --- step 9: the end result of a turn, then the next one ---

/** Writes the end of the turn a `turn_complete` names; returns the General to pump, if any. */
export function onTurnComplete(ev: Extract<BusEvent, { kind: 'turn_complete' }>): string | null {
  const generalId = generalStore.generalOfMission(ev.missionId);
  if (generalId === null) return null;
  if (!ev.generalTurnId) return generalId; // a turn_in_flight delivery may now go through
  const t = generalStore.getTurn(ev.generalTurnId);
  if (!t || TERMINAL.has(t.state)) return generalId;
  if (turnRetryPending(ev.missionId)) return null; // a Timon replay is not the end
  if (t.state === 'delivered') {
    const next = reduceTurn(receiptOf(t), { type: 'turn_complete', outcome: ev.outcome ?? null }).receipt;
    const answer = next.state === 'answered' && t.userEventId !== null ? durableTurnEnd(ev.missionId, t.userEventId)?.eventId ?? null : null;
    generalStore.updateTurn(t.id, 'delivered', {
      state: next.state, outcome: next.outcome, answerEventId: answer,
      error: next.state === 'failed' ? (ev.reason ?? next.error) : null,
    }, Date.now());
  } else if (t.state === 'linked') {
    // Ended before its user event was written: never answered here; the text may have arrived.
    const state: TurnState = t.launchStartedAt !== null ? 'uncertain' : 'failed';
    generalStore.updateTurn(t.id, t.state, { state, error: `turn ended before delivery (${ev.outcome ?? 'completed'})` }, Date.now());
  }
  return generalId;
}

/**
 * Restart (2.2): what a crash left in the inbox is settled from the receipt alone — reserved
 * waits for its turn, a linked row without launch resumes, anything that may have reached a
 * backend is never sent twice. A delivered turn whose result is in the events is answered.
 */
export function recoverGeneral(generalId: string): void {
  const instance = generalStore.getInstance(generalId);
  if (!instance) return;
  for (const t of generalStore.listInbox(generalId)) {
    // A reserved receipt waits, unless a native steer send began: it may have arrived (never resent).
    if (t.state === 'reserved' && t.steerMethod !== 'native') continue;
    if (t.state === 'delivered' && t.missionId && t.userEventId !== null) {
      const end = durableTurnEnd(t.missionId, t.userEventId);
      if (end) {
        generalStore.updateTurn(t.id, 'delivered', { state: end.state, outcome: end.outcome, answerEventId: end.state === 'answered' ? end.eventId : null }, Date.now());
        continue;
      }
    }
    const missionRow = !!t.missionId && !!dbApi.getMission(t.missionId);
    const r = reduceTurn({ ...receiptOf(t), missionRow }, { type: 'restart' });
    if (r.action === 'deliver' || r.action === 'resume') {
      // Text reached no backend: it is delivered again when it is its turn (it stays in work).
      generalStore.setInflightTurn(generalId, t.id);
      continue;
    }
    if (r.receipt.state !== t.state) {
      generalStore.updateTurn(t.id, t.state, { state: r.receipt.state, error: r.receipt.error }, Date.now());
    }
  }
  const cur = generalStore.getInstance(generalId)!.inflightTurnId;
  const t = cur ? generalStore.getTurn(cur) : null;
  if (t && TERMINAL.has(t.state)) generalStore.setInflightTurn(generalId, null);
}

let started = false;

/** Boot: settles every instance, then listens for turn ends. Idempotent. */
export function startGeneralQueue(): () => void {
  if (started) return () => {};
  started = true;
  for (const id of generalStore.listInstanceIds()) {
    recoverGeneral(id);
    void pump(id);
  }
  const on = (ev: BusEvent): void => {
    if (ev.kind !== 'turn_complete' && ev.kind !== 'mission_complete') return;
    const generalId = ev.kind === 'turn_complete' ? onTurnComplete(ev) : generalStore.generalOfMission(ev.missionId);
    if (generalId) void pump(generalId);
  };
  bus.on('event', on);
  onSystemReceiptQueued((generalId) => { void pump(generalId); });
  return () => { bus.off('event', on); onSystemReceiptQueued(null); started = false; };
}
