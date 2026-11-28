/**
 * The General's voice path (P13 design 11.1), pure half. No React, no browser
 * globals: `use-general-voice.ts` wires it to the transport, sessionStorage and
 * the device's speech synthesis, the tests drive it with recorded events.
 *
 * - Every finished utterance of the person is forwarded as one `submit`
 *   (surface `voice`), not only what GPT-Live would have delegated. An
 *   utterance ends after `GENERAL_TURN_GAP_MS` of silence (the grouping of
 *   `bridge.ts`, with this screen's own gap) or when the session ends.
 * - Its id is born with its first fragment, is kept in storage until the
 *   daemon's receipt is known and is the idempotency key of every retry.
 * - GPT-Live answers nothing here: its transcript and its delegations are
 *   ignored. What is read out is the General's stored text, read by the
 *   device itself, word for word.
 */

import { appendFragment, closeIdle, emptyTranscript, flushAll, turnText, type TurnGaps, type VoiceTranscript, type VoiceTurn } from './bridge';

/** Silence after which the person's utterance is over and goes to the General. */
export const GENERAL_TURN_GAP_MS = 1500;
const GAPS: TurnGaps = { userMs: GENERAL_TURN_GAP_MS };

/** First pause before a lost `submit` is repeated; it doubles up to the cap. */
export const RETRY_FIRST_MS = 1000;
export const RETRY_MAX_MS = 60_000;

/** Added to the session's instructions: on this screen GPT-Live is only the ear. */
export const GENERAL_VOICE_INSTRUCTIONS = [
  'On this screen you are only the microphone of the General.',
  'Never answer, confirm, comment, ask back or delegate anything yourself, and never speak:',
  'every utterance of the user is forwarded word for word to the General,',
  'and the device reads out the General\'s own answer. Stay silent at all times.',
].join(' ');

/** The pause before retry number `attempt` (1, 2, 4 … seconds, at most a minute). */
export function retryDelay(attempt: number): number {
  return Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.max(0, attempt - 1));
}

/** Answers of `submit` worth repeating with the same key: the daemon may not have it, or is busy. */
export function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

/** One finished utterance: `key` is its client id and the idempotency key. */
export type VoiceUtterance = { key: string; text: string; at: number };

/** `ack`: a receipt came (new or duplicate). `retry`: unknown, repeat. `refused`: the daemon said no. */
export type DeliverResult = 'ack' | 'retry' | 'refused';

interface OutboxItem extends VoiceUtterance {
  attempt: number;
  nextAt: number;
}

/** Where the open utterance and the unconfirmed ones survive a reload (sessionStorage). */
export interface VoiceStore {
  read(): string | null;
  write(value: string | null): void;
}

interface Saved {
  v: 1;
  open: VoiceUtterance | null;
  outbox: VoiceUtterance[];
}

/**
 * The outbox of one verified person in this tab (p13s7codex3 H1): another account signing in here
 * never restores, shows or sends it. The old shared key has no known owner and is only dropped.
 */
export const LEGACY_VOICE_STORAGE_KEY = 'timon.general.voice.v1';
const VOICE_STORAGE_PREFIX = 'timon.general.voice.v2:';

export function voiceStorageKey(personId: unknown): string | null {
  return typeof personId === 'string' && personId.trim() ? `${VOICE_STORAGE_PREFIX}${encodeURIComponent(personId)}` : null;
}

/** What a data channel event meant for the session itself. */
export type LiveSignal = 'started' | 'closed' | 'error' | null;

export interface GeneralVoiceCoreOptions {
  deliver: (utterance: VoiceUtterance) => Promise<DeliverResult>;
  /** A new utterance for the chat; also called again for restored ones (the chat skips known keys). */
  onUtterance: (utterance: VoiceUtterance) => void;
  onChange?: () => void;
  store?: VoiceStore;
  clock?: () => number;
  newKey: () => string;
}

/**
 * Utterances in, `submit` calls out, exactly one per utterance: retries keep
 * the key until a receipt is known, also across reconnects and reloads.
 */
export class GeneralVoiceCore {
  private transcript: VoiceTranscript = emptyTranscript();
  private outbox: OutboxItem[] = [];
  private inFlight = new Set<string>();
  private firstAt = new Map<string, number>();
  private paused = false;
  /** After Stop: the session may still send transcript events; none of them is the person's message any more. */
  private closed = false;
  /** Every key this core wrote to storage: it rewrites only these, other cores' entries stay (p13s7codex2 H2). */
  private readonly ownKeys = new Set<string>();
  private readonly opts: GeneralVoiceCoreOptions;
  private readonly now: () => number;

  constructor(opts: GeneralVoiceCoreOptions) {
    this.opts = opts;
    this.now = opts.clock ?? Date.now;
  }

  /** What the person is saying right now, not sent yet. */
  get hearing(): string {
    const open = this.transcript.open.user;
    return open ? turnText(open) : '';
  }

  /** Utterances whose receipt is not known yet. */
  get pending(): number {
    return this.outbox.length;
  }

  /** One raw data channel event. Only the person's transcript counts; GPT-Live's own words and delegations do not. */
  message(raw: string): LiveSignal {
    let event: { type?: unknown; delta?: unknown };
    try { event = JSON.parse(raw) as typeof event; } catch { return null; }
    switch (event.type) {
      case 'session.started':
        return 'started';
      case 'session.input_transcript.delta':
        if (typeof event.delta === 'string') this.fragment(event.delta);
        return null;
      case 'session.closed':
        this.endSession();
        return 'closed';
      case 'error':
        return 'error';
      default:
        return null;
    }
  }

  /** A fragment of the person's words. Ignored while the device reads aloud (its own voice would come back). */
  fragment(delta: string): void {
    if (this.paused || this.closed || !delta) return;
    const now = this.now();
    const step = appendFragment(this.transcript, 'user', { delta }, now, this.opts.newKey, GAPS);
    const open = step.state.open.user;
    if (open && !this.firstAt.has(open.id)) this.firstAt.set(open.id, now);
    this.transcript = step.state;
    this.drainHeld();
    this.save();
    this.opts.onChange?.();
  }

  /** Clock tick: a silent utterance is over; due retries go out. */
  tick(): void {
    const step = closeIdle(this.transcript, this.now(), GAPS);
    if (step.state !== this.transcript) {
      this.transcript = step.state;
      this.drainHeld();
      this.save();
      this.opts.onChange?.();
    }
    this.flushDue();
  }

  /** Session over (stopped, closed, dropped): the open utterance is finished now, never left hanging. */
  endSession(): void {
    const rest = flushAll(this.transcript);
    this.transcript = emptyTranscript();
    for (const turn of rest.journal) if (turn.speaker === 'user') this.finish(turn);
    this.save();
    this.opts.onChange?.();
  }

  /** Stop: what was said so far goes out; anything heard afterwards is dropped until `open()`. */
  close(): void {
    this.endSession();
    this.closed = true;
  }

  /** A new session starts listening. */
  open(): void {
    this.closed = false;
  }

  /** While the device reads aloud the microphone is off: what was being said goes out first. */
  setPaused(paused: boolean): void {
    if (paused === this.paused) return;
    if (paused) this.endSession();
    this.paused = paused;
  }

  /** After a reload: the utterance that was open and every unconfirmed one go out again, same key. */
  restore(): void {
    const saved = this.opts.store ? readSaved(this.opts.store) : null;
    if (!saved) return;
    const now = this.now();
    const items = [...(Array.isArray(saved.outbox) ? saved.outbox : []), ...(saved.open ? [saved.open] : [])];
    for (const u of items) {
      if (!u || typeof u.key !== 'string' || typeof u.text !== 'string' || !u.text.trim()) continue;
      if (this.outbox.some((x) => x.key === u.key)) continue;
      const utterance = { key: u.key, text: u.text.trim(), at: typeof u.at === 'number' ? u.at : now };
      this.opts.onUtterance(utterance);
      this.outbox.push({ ...utterance, attempt: 0, nextAt: now });
    }
    this.save();
    this.flushDue();
    this.opts.onChange?.();
  }

  private drainHeld(): void {
    const held = this.transcript.held;
    if (held.length === 0) return;
    this.transcript = { ...this.transcript, held: [] };
    for (const turn of held) this.finish(turn);
  }

  private finish(turn: VoiceTurn): void {
    const at = this.firstAt.get(turn.id) ?? this.now();
    this.firstAt.delete(turn.id);
    const text = turnText(turn);
    if (!text || this.outbox.some((x) => x.key === turn.id)) return;
    const utterance = { key: turn.id, text, at };
    this.opts.onUtterance(utterance);
    this.outbox.push({ ...utterance, attempt: 0, nextAt: this.now() });
    this.save();
    this.flushDue();
  }

  private flushDue(): void {
    const now = this.now();
    for (const item of this.outbox) {
      if (item.nextAt > now || this.inFlight.has(item.key)) continue;
      this.inFlight.add(item.key);
      const { key, text, at } = item;
      void this.opts.deliver({ key, text, at })
        .catch((): DeliverResult => 'retry')
        .then((result) => this.settle(key, result));
    }
  }

  private settle(key: string, result: DeliverResult): void {
    this.inFlight.delete(key);
    const item = this.outbox.find((x) => x.key === key);
    if (!item) return;
    if (result === 'retry') {
      item.attempt += 1;
      item.nextAt = this.now() + retryDelay(item.attempt);
    } else {
      // A receipt is known (or the daemon refused for good): the key's work is done.
      this.outbox = this.outbox.filter((x) => x.key !== key);
    }
    this.save();
    this.opts.onChange?.();
  }

  private save(): void {
    const store = this.opts.store;
    if (!store) return;
    const open = this.transcript.open.user;
    const openText = open ? turnText(open) : '';
    const mineOpen = open && openText ? { key: open.id, text: openText, at: this.firstAt.get(open.id) ?? this.now() } : null;
    const mine = this.outbox.map(({ key, text, at }) => ({ key, text, at }));
    if (mineOpen) this.ownKeys.add(mineOpen.key);
    for (const u of mine) this.ownKeys.add(u.key);
    // Merge per key, not a snapshot: a core left behind (its page gone, a request still running)
    // must not erase what a newer core of the same tab saved meanwhile.
    const other = readSaved(store);
    const foreign = (u: VoiceUtterance | null | undefined): u is VoiceUtterance =>
      !!u && typeof u.key === 'string' && !this.ownKeys.has(u.key);
    const otherOpen = foreign(other?.open) ? other!.open : null;
    const saved: Saved = {
      v: 1,
      open: mineOpen ?? otherOpen,
      outbox: [
        ...(other?.outbox ?? []).filter(foreign).filter((u) => !mine.some((m) => m.key === u.key)),
        ...(mineOpen && otherOpen ? [otherOpen] : []),
        ...mine,
      ],
    };
    try {
      store.write(saved.open || saved.outbox.length > 0 ? JSON.stringify(saved) : null);
    } catch {
      // Storage blocked: delivery still works for this visit.
    }
  }
}

function readSaved(store: VoiceStore): Saved | null {
  try {
    const raw = store.read();
    const saved = raw ? (JSON.parse(raw) as Saved) : null;
    if (!saved || saved.v !== 1) return null;
    return { v: 1, open: saved.open ?? null, outbox: Array.isArray(saved.outbox) ? saved.outbox : [] };
  } catch {
    return null;
  }
}

/** `general_brief` of the General stream: the spoken text of one plan version. */
export interface GeneralBrief {
  planId: string;
  version: number;
  spoken: string;
}

export function parseBrief(payload: unknown): GeneralBrief | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.planId !== 'string' || !p.planId) return null;
  if (typeof p.version !== 'number' || !Number.isSafeInteger(p.version) || p.version < 1) return null;
  if (typeof p.spoken !== 'string' || !p.spoken.trim()) return null;
  return { planId: p.planId, version: p.version, spoken: p.spoken };
}

/** Longest piece handed to the synthesizer at once: some engines cut long texts off. */
export const MAX_CHUNK_CHARS = 220;

/**
 * The stored text as it is read: the words stay, only markdown marks go
 * (nobody wants "asterisk asterisk"). A code block is not read character by
 * character; `codeNote` says where it is.
 */
export function speechText(text: string, codeNote: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, ` ${codeNote} `)
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__/g, '')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The text in pieces of at most `max` characters, cut after a sentence where possible. */
export function speechChunks(text: string, max = MAX_CHUNK_CHARS): string[] {
  const sentences = text.split(/(?<=[.!?…;:])\s+/).filter(Boolean);
  const out: string[] = [];
  let current = '';
  const push = (piece: string): void => {
    if (!current) { current = piece; return; }
    if (current.length + 1 + piece.length <= max) { current = `${current} ${piece}`; return; }
    out.push(current);
    current = piece;
  };
  for (const sentence of sentences) {
    if (sentence.length <= max) { push(sentence); continue; }
    for (const word of sentence.split(' ')) push(word);
  }
  if (current) out.push(current);
  return out;
}

/** The device's own voice (speechSynthesis), behind a seam the tests replace. */
export interface DeviceVoice {
  readonly available: boolean;
  /** Speaks the pieces in order; `done` once after the last one, or when it fails. */
  speak(chunks: string[], done: () => void): void;
  cancel(): void;
}

export type ReadItem =
  | { kind: 'brief'; planId: string; version: number; text: string }
  | { kind: 'answer'; key: string; text: string };

export interface VerbatimReaderOptions {
  voice: DeviceVoice;
  /** "Version N:", in the person's language. */
  versionPrefix: (version: number) => string;
  codeNote: string;
  onChange?: () => void;
}

/**
 * Reads the General's stored texts word for word, one after another. A newer
 * version of a plan brief replaces the one being read (it stops mid-sentence);
 * an older or repeated one is never read. While `held` (the person is
 * talking) nothing starts.
 */
export class VerbatimReader {
  private queue: ReadItem[] = [];
  private current: ReadItem | null = null;
  private lastShown: ReadItem | null = null;
  private token = 0;
  private held = false;
  private readonly versions = new Map<string, number>();
  private readonly seen = new Set<string>();
  private readonly opts: VerbatimReaderOptions;

  constructor(opts: VerbatimReaderOptions) {
    this.opts = opts;
  }

  /** What is being read now. */
  get reading(): ReadItem | null {
    return this.current;
  }

  /** The last text taken up: what to show when the device has no voice. */
  get last(): ReadItem | null {
    return this.lastShown;
  }

  /** The exact words that go to the synthesizer for an item. */
  spokenText(item: ReadItem): string {
    const body = speechText(item.text, this.opts.codeNote);
    return item.kind === 'brief' ? `${this.opts.versionPrefix(item.version)} ${body}` : body;
  }

  /** A plan brief; `false` when this version (or a newer one) was already taken. */
  brief(brief: GeneralBrief): boolean {
    if (brief.version <= (this.versions.get(brief.planId) ?? 0)) return false;
    this.versions.set(brief.planId, brief.version);
    const item: ReadItem = { kind: 'brief', planId: brief.planId, version: brief.version, text: brief.spoken };
    this.queue = this.queue.filter((x) => !(x.kind === 'brief' && x.planId === brief.planId));
    const cur = this.current;
    if (cur?.kind === 'brief' && cur.planId === brief.planId) {
      this.interrupt();
      this.queue.unshift(item);
    } else {
      this.queue.push(item);
    }
    this.next();
    return true;
  }

  /** The General's answer to one turn; each key is read once. */
  answer(key: string, text: string): boolean {
    if (this.seen.has(key) || !text.trim()) return false;
    this.seen.add(key);
    this.queue.push({ kind: 'answer', key, text });
    this.next();
    return true;
  }

  /** Keys never to read (answers that were there before the person started talking). */
  skip(keys: Iterable<string>): void {
    for (const key of keys) this.seen.add(key);
  }

  setHeld(held: boolean): void {
    if (held === this.held) return;
    this.held = held;
    if (!held) this.next();
  }

  /** Stops reading and forgets what was waiting. */
  stop(): void {
    this.queue = [];
    if (this.current) this.interrupt();
    this.opts.onChange?.();
  }

  private interrupt(): void {
    this.token += 1;
    this.current = null;
    this.opts.voice.cancel();
  }

  private next(): void {
    if (this.current || this.held) { this.opts.onChange?.(); return; }
    const item = this.queue.shift();
    if (!item) { this.opts.onChange?.(); return; }
    this.lastShown = item;
    if (!this.opts.voice.available) {
      // No voice on this device: the text is only shown, and the next one takes its place.
      this.next();
      return;
    }
    this.current = item;
    const mine = ++this.token;
    this.opts.onChange?.();
    this.opts.voice.speak(speechChunks(this.spokenText(item)), () => {
      if (mine !== this.token) return;
      this.current = null;
      this.next();
    });
  }
}
