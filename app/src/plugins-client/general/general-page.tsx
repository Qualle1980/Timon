'use client';

/**
 * `/general`: the General's own slim view (P13 design 11.2). Only the signed-in owner gets
 * anything from the daemon; everyone else sees why not. The page talks to the General,
 * follows its own stream (state on open and after every reconnect, design 2.3, no push),
 * lists the plans with their progress and shows one plan with its approval card.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Compass, Mic, RefreshCw, Send, Square, VolumeX } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { t } from '@/lib/i18n';
import { formatRelativeTime } from '@/lib/intl';
import { apiErrorMessage } from '@/lib/api-error';
import { settingsPath } from '@/lib/settings-path';
import { machineLocalStorage } from '@/lib/machines/machine-storage';
import {
  GENERAL_HELLO_KIND, GENERAL_RESET_KIND, GENERAL_STREAM_KINDS, GeneralStreamSync, LEGACY_CHAT_STORAGE_KEY, PagePerson,
  answerFromEvents, canDecide, chatStorageKey, decideAvailability, decideView, deliverResultOf, entrySurface,
  evidenceOriginKey, evidenceSummary, generalApiUrl, generalGate, generalStreamUrl, isTerminalTurn, loadSnapshot,
  newIdemKey, parseStreamFrame, parseTurn, planStateKey, progressText, restoreChatEntries, shadowDecisionViews,
  submitOutcome, surfaceFor, type PageLeave,
  type DecideView, type GeneralGate, type GeneralState, type GeneralStreamEvent, type GeneralSurface,
  type GeneralTurn, type PlanDetail, type PlanSummary, type StoredChatEntry, type TurnState,
} from '@/lib/general-view';
import { parseBrief, type DeliverResult, type GeneralBrief, type VoiceUtterance } from '@/lib/gpt-live/general-voice';
import { useGeneralVoice } from '@/lib/gpt-live/use-general-voice';
import { useVoiceProvider } from '@/lib/gpt-live/status';

const KEEP_ENTRIES = 40;
const TURN_POLL_MS = 4000;
/** While the tab is visible the state is read this often: a second line behind the stream's own check. */
const PERSON_CHECK_MS = 30_000;

/** Another person or signed out: the page starts over, nothing of the shown person stays (p13s7codex4). */
function leavePage(how: PageLeave): void {
  if (how === 'login') window.location.replace('/login?reason=expired');
  else window.location.reload();
}

/** One message of this device and what became of it. */
type ChatEntry = StoredChatEntry;

const TURN_STATE_KEY: Readonly<Record<TurnState, string>> = {
  reserved: 'generalPage.turn.reserved',
  linked: 'generalPage.turn.reserved',
  delivered: 'generalPage.turn.delivered',
  answered: 'generalPage.turn.answered',
  cancelled: 'generalPage.turn.cancelled',
  failed: 'generalPage.turn.failed',
  merged: 'generalPage.turn.merged',
  uncertain: 'generalPage.turn.uncertain',
};

/** The history of one verified person on this browser (p13s7codex1 H1); the old shared key is dropped. */
function readEntries(personId: string): ChatEntry[] {
  try {
    const storage = machineLocalStorage();
    if (!storage) return [];
    storage.removeItem(LEGACY_CHAT_STORAGE_KEY);
    const key = chatStorageKey(personId);
    return key ? restoreChatEntries(storage.getItem(key)) : [];
  } catch {
    return [];
  }
}

function writeEntries(personId: string, entries: ChatEntry[]): void {
  const key = chatStorageKey(personId);
  if (!key) return;
  try {
    machineLocalStorage()?.setItem(key, JSON.stringify(entries.slice(-KEEP_ENTRIES)));
  } catch {
    // Storage blocked or full: the chat still works for this visit.
  }
}

function currentSurface(): GeneralSurface {
  if (typeof window === 'undefined') return 'desktop';
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
    && !window.matchMedia('(pointer: fine)').matches;
  return surfaceFor(window.innerWidth, coarse);
}

/** Tailwind's `lg`: from here the chat and the plans are side by side. */
const WIDE_QUERY = '(min-width: 1024px)';

function useWideLayout(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(WIDE_QUERY);
    const sync = (): void => setWide(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return wide;
}

async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => null);
}

const percent = (n: number): string => `${n} %`;

export function GeneralPage() {
  const [state, setState] = useState<GeneralState | null>(null);
  const [gate, setGate] = useState<GeneralGate>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  // The person this page shows, for its whole life: any other one reloads it (p13s7codex4, hard cut).
  const [page] = useState(() => new PagePerson(leavePage));
  // Whose history `entries` is: set once, from the first answer the daemon verified.
  const [owner, setOwner] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanSummary[] | null>(null);
  const [plansError, setPlansError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<PlanDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [tab, setTab] = useState<'chat' | 'plans'>('chat');
  const [openTurns, setOpenTurns] = useState<GeneralTurn[]>([]);
  const answerAsked = useRef(new Set<string>());
  const readBriefRef = useRef<(brief: GeneralBrief) => void>(() => undefined);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;
  const plansTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Stored after each change, under the key of the person it belongs to.
  useEffect(() => { if (owner) writeEntries(owner, entries); }, [owner, entries]);

  /** The first verified person: their history, stream and voice start; it never changes afterwards. */
  const ownerSet = useRef(false);
  const takeOwner = useCallback(() => {
    const personId = page.person;
    if (!personId || ownerSet.current) return;
    ownerSet.current = true;
    setOwner(personId);
    setEntries(readEntries(personId));
  }, [page]);

  const patchEntry = useCallback((key: string, patch: Partial<ChatEntry>) => {
    setEntries((list) => list.map((e) => (e.key === key ? { ...e, ...patch } : e)));
  }, []);

  /** A turn's newer view, from the stream, a poll or the state. */
  const applyTurn = useCallback((turn: GeneralTurn) => {
    setEntries((list) => {
      let changed = false;
      const next = list.map((e) => {
        if (e.turn?.id !== turn.id || e.turn.updatedAt > turn.updatedAt) return e;
        changed = true;
        return { ...e, turn };
      });
      return changed ? next : list;
    });
    setOpenTurns((list) => {
      const rest = list.filter((x) => x.id !== turn.id);
      return isTerminalTurn(turn.state) ? rest : [...rest, turn];
    });
  }, []);

  const loadPlans = useCallback(async () => {
    try {
      // Asked and answered for the page's person: an answer naming another one reloads the page (p13s7codex4 M4).
      const res = await fetch(generalApiUrl('plans', page.person), { cache: 'no-store' });
      const body = await readJson(res);
      if (!page.accept(res.status, body)) return;
      if (!res.ok) {
        const g = generalGate(res.status, body);
        if (g) setGate(g);
        setPlansError(apiErrorMessage(body, { status: res.status }));
        return;
      }
      setPlans(Array.isArray((body as { plans?: unknown })?.plans) ? (body as { plans: PlanSummary[] }).plans : []);
      setPlansError(null);
    } catch {
      if (!page.leaving) setPlansError(t('generalPage.unreachable'));
    }
  }, [page]);

  const loadPlan = useCallback(async (id: string) => {
    try {
      const res = await fetch(generalApiUrl(`plans/${encodeURIComponent(id)}`, page.person), { cache: 'no-store' });
      const body = await readJson(res);
      if (!page.accept(res.status, body) || selectedRef.current !== id) return;
      if (!res.ok) {
        const g = generalGate(res.status, body);
        if (g) setGate(g);
        setDetailError(apiErrorMessage(body, { status: res.status }));
        return;
      }
      setDetail(body as PlanDetail);
      setDetailError(null);
    } catch {
      if (selectedRef.current === id && !page.leaving) setDetailError(t('generalPage.unreachable'));
    }
  }, [page]);

  const stateSeq = useRef(0);
  /**
   * The full state; its cursor, or null when it could not be read. A state of another person, a 401
   * or a 409 leaves the page before anything is applied, so a snapshot never releases buffered
   * events into another person's view (p13s7codex4 M3). Only the newest read counts.
   * `refresh`: also reload the plans (the periodic person check does not).
   */
  const loadState = useCallback(async (refresh = true): Promise<number | null> => {
    const seq = ++stateSeq.current;
    try {
      const res = await fetch(generalApiUrl('state', page.person), { cache: 'no-store' });
      const body = await readJson(res);
      if (!page.accept(res.status, body) || seq !== stateSeq.current) return null;
      if (!res.ok) {
        setGate(generalGate(res.status, body));
        setLoadError(apiErrorMessage(body, { status: res.status }));
        return null;
      }
      const next = body as GeneralState;
      takeOwner();
      setGate(null);
      setLoadError(null);
      setState(next);
      if (!refresh) return typeof next.cursor === 'number' ? next.cursor : 0;
      const open = (Array.isArray(next.openTurns) ? next.openTurns : []).map(parseTurn).filter((x): x is GeneralTurn => x !== null);
      setOpenTurns(open);
      for (const turn of open) applyTurn(turn);
      void loadPlans();
      if (selectedRef.current) void loadPlan(selectedRef.current);
      return typeof next.cursor === 'number' ? next.cursor : 0;
    } catch {
      if (seq === stateSeq.current && !page.leaving) setLoadError(t('generalPage.unreachable'));
      return null;
    }
  }, [page, takeOwner, applyTurn, loadPlan, loadPlans]);

  const refreshPlansSoon = useCallback(() => {
    if (plansTimer.current) clearTimeout(plansTimer.current);
    plansTimer.current = setTimeout(() => {
      void loadPlans();
      if (selectedRef.current) void loadPlan(selectedRef.current);
    }, 600);
  }, [loadPlan, loadPlans]);

  const onEvent = useCallback((event: GeneralStreamEvent) => {
    if (event.kind === 'general_brief') {
      const brief = parseBrief(event.payload);
      if (brief) readBriefRef.current(brief);
    }
    if (event.kind === 'general_turn') {
      const turn = parseTurn(event.payload);
      if (turn) applyTurn(turn);
      // An answer may come with a new or changed plan.
      if (turn && isTerminalTurn(turn.state)) refreshPlansSoon();
      return;
    }
    refreshPlansSoon();
  }, [applyTurn, refreshPlansSoon]);

  // The stream of the page's person; its hello naming another one reloads the page (p13s7codex4 H2).
  const onHello = useCallback((payload: unknown) => page.hello(payload), [page]);
  const retryState = useGeneralStream(gate === null, owner, loadState, onEvent, onHello, setLive);

  // No person yet (first visit): the state is read without a stream until one is named.
  useEffect(() => {
    if (gate === null && !owner) void loadState();
  }, [gate, owner, loadState]);

  // Back to this tab, and every half minute while it is visible: another account may have signed in
  // elsewhere, or this one signed out (a second line behind the daemon's own check of the stream).
  useEffect(() => {
    const visible = (): boolean => document.visibilityState === 'visible';
    const onVisible = (): void => { if (visible()) void loadState(); };
    const timer = setInterval(() => { if (visible()) void loadState(false); }, PERSON_CHECK_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [loadState]);

  // Waiting for an answer: the stream normally brings it, a slow poll covers a missed frame.
  const pending = entries.filter((e) => e.turn && !isTerminalTurn(e.turn.state)).map((e) => e.turn!.id).join(',');
  useEffect(() => {
    if (!pending || gate) return;
    const ids = pending.split(',');
    const timer = setInterval(() => {
      for (const id of ids) {
        void fetch(generalApiUrl(`turns/${encodeURIComponent(id)}`, page.person), { cache: 'no-store' })
          .then(async (res) => {
            const body = await readJson(res);
            // Another person's answer never applies: the page leaves instead (p13s7codex4 M3).
            return page.accept(res.status, body) && res.ok ? parseTurn((body as { turn?: unknown })?.turn) : null;
          })
          .then((turn) => { if (turn) applyTurn(turn); })
          .catch(() => undefined);
      }
    }, TURN_POLL_MS);
    return () => clearInterval(timer);
  }, [pending, gate, applyTurn, page]);

  // An answered turn: read its text once from the conversation.
  useEffect(() => {
    for (const e of entries) {
      const turn = e.turn;
      if (!turn || turn.state !== 'answered' || e.answer !== null || e.answerMissing || !turn.missionId) continue;
      if (answerAsked.current.has(turn.id)) continue;
      answerAsked.current.add(turn.id);
      if (page.leaving) return;
      const after = turn.userEventId !== null ? `?after=${turn.userEventId}` : '?tail=50';
      // Bound to the page's person: a tab of the previous account never reads under the new
      // session, and nothing applies or is spoken once the page leaves (p13s7codex5 M3).
      const person = page.person ? `&person=${encodeURIComponent(page.person)}` : '';
      void fetch(`/api/ui/missions/${encodeURIComponent(turn.missionId)}${after}${person}`, { cache: 'no-store' })
        .then(async (res) => {
          const body = await readJson(res);
          // A 401 or another person leaves the page; `undefined` drops the result.
          if (!res.ok) return page.accept(res.status, body) ? null : undefined;
          return answerFromEvents((body as { events?: unknown })?.events, turn.userEventId, turn.answerEventId);
        })
        .catch(() => null)
        .then((text) => {
          if (text === undefined || page.leaving) return;
          patchEntry(e.key, text ? { answer: text } : { answerMissing: true });
        });
    }
  }, [entries, patchEntry, page]);

  /**
   * The one `submit` path, typed or spoken: the entry's key is the idempotency key of every try.
   * `auto` (the voice outbox): an unknown outcome stays "sending" and is repeated by the caller.
   */
  const submit = useCallback(async (
    entry: Pick<ChatEntry, 'key' | 'text' | 'voice' | 'surface'>, auto = false, person: string | null = page.person,
  ): Promise<DeliverResult> => {
    // Sent for the page's person; the daemon refuses it once another one is signed in (p13s7codex3 H2),
    // so a tab of the previous account never writes under the new session.
    if (!person || page.leaving) return auto ? 'retry' : 'refused';
    // The first try's surface goes out again with every retry: the daemon fingerprints it (p13s7codex1 M6).
    const surface = entrySurface(entry, currentSurface());
    patchEntry(entry.key, { sending: true, sendError: null, unconfirmed: false, surface });
    try {
      const res = await fetch('/api/ui/general/submit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ surface, text: entry.text, idempotencyKey: entry.key, expectedPersonId: person }),
      });
      const body = await readJson(res);
      const outcome = submitOutcome(res, body, auto, person);
      if (outcome.kind === 'person_changed' || outcome.kind === 'signed_out') {
        // The page leaves (reload or login); a spoken entry stays in its person's outbox (p13s7codex4 M5).
        page.leaveNow(outcome.kind === 'signed_out' ? 'login' : 'reload');
        return deliverResultOf(outcome, auto);
      }
      if (outcome.kind === 'retry') {
        patchEntry(entry.key, { sending: true, retrying: true });
        return 'retry';
      }
      if (outcome.kind === 'unconfirmed') {
        // Accepted or not, no receipt reached us: the entry offers a retry with its own key.
        patchEntry(entry.key, { sending: false, retrying: false, unconfirmed: true });
        return 'retry';
      }
      if (outcome.kind === 'refused') {
        if (!page.accept(res.status, body)) return 'refused';
        const g = generalGate(res.status, body);
        if (g) setGate(g);
        patchEntry(entry.key, { sending: false, retrying: false, sendError: apiErrorMessage(body, { status: res.status }) });
        return 'refused';
      }
      const { turn } = outcome;
      patchEntry(entry.key, { sending: false, retrying: false, turn });
      setOpenTurns((list) => list.filter((x) => x.id !== turn.id));
      return 'ack';
    } catch {
      if (auto) {
        patchEntry(entry.key, { sending: true, retrying: true });
        return 'retry';
      }
      patchEntry(entry.key, { sending: false, sendError: t('generalPage.unreachable') });
      return 'refused';
    }
  }, [patchEntry, page]);

  const send = useCallback((text: string) => {
    const entry: ChatEntry = {
      key: newIdemKey('general'), text, at: Date.now(), turn: null, answer: null, answerMissing: false, sending: true, sendError: null,
      surface: currentSurface(),
    };
    setEntries((list) => [...list, entry]);
    void submit(entry);
  }, [submit]);

  /** A spoken utterance enters the chat once, by its key (a restored one may come again). */
  const addUtterance = useCallback((u: VoiceUtterance) => {
    setEntries((list) => {
      if (list.some((e) => e.key === u.key)) return list;
      return [...list, {
        key: u.key, text: u.text, at: u.at, turn: null, answer: null, answerMissing: false, sending: true, sendError: null, voice: true,
        surface: 'voice' as const,
      }];
    });
  }, []);

  // The chat (and its Stop button) is hidden on a narrow screen showing the plans: the voice ends with it.
  const wide = useWideLayout();
  // Gemini Live unless GPT-Live is selected and usable; an unusable Gemini reports its own error on start.
  const voiceProvider = useVoiceProvider();
  const voice = useGeneralVoice({
    deliver: (u, person) => submit({ key: u.key, text: u.text, voice: true }, true, person),
    onUtterance: addUtterance,
    enabled: gate === null && (tab === 'chat' || wide),
    personId: owner,
    provider: voiceProvider ?? 'gemini',
  });
  readBriefRef.current = voice.readBrief;
  const voiceActive = voice.state !== 'idle';

  // Starting to talk: what is already answered on screen is not read out again.
  useEffect(() => {
    if (!voiceActive) return;
    voice.skipAnswers(entries.filter((e) => e.answer !== null || e.answerMissing || (e.turn && isTerminalTurn(e.turn.state))).map((e) => e.key));
    // Only on the switch itself (entries left out on purpose): later answers are the ones to read.
  }, [voiceActive]);

  // The answer of each spoken turn, read as stored; a turn without one says so briefly.
  const { readAnswer } = voice;
  useEffect(() => {
    if (!voiceActive) return;
    for (const e of entries) {
      if (!e.voice || !e.turn) continue;
      if (e.answer) readAnswer(e.key, e.answer);
      else if (e.turn.state === 'answered' && e.answerMissing) readAnswer(e.key, t('generalPage.voice.answerInApp'));
      else if (e.turn.state === 'failed' || e.turn.state === 'cancelled' || e.turn.state === 'uncertain') {
        readAnswer(e.key, t('generalPage.voice.notAnswered'));
      }
    }
  }, [entries, voiceActive, readAnswer]);

  const openPlan = useCallback((id: string | null) => {
    setSelected(id);
    setDetail(null);
    setDetailError(null);
    selectedRef.current = id;
    if (id) void loadPlan(id);
  }, [loadPlan]);

  // Messages of another device still being worked on (this device's own are in the chat).
  const sendingHere = entries.some((e) => e.sending);
  const foreignOpen = sendingHere ? 0 : openTurns.filter((x) => !entries.some((e) => e.turn?.id === x.id)).length;

  if (gate === 'off') return <OffNotice onRetry={() => setGate(null)} />;
  if (gate === 'not_person') return <Notice title={t('generalPage.notPerson.title')} body={t('generalPage.notPerson.body')} />;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5">
        <h1 className="mr-1 flex items-center gap-1.5 text-sm font-semibold">
          <Compass className="size-4" aria-hidden />
          {t('generalPage.heading')}
        </h1>
        {state?.mode === 'shadow' && (
          <Badge variant="secondary" className="text-[10px]" title={t('generalPage.shadowHint')}>{t('generalPage.mode.shadow')}</Badge>
        )}
        {state?.mode === 'on' && <Badge variant="outline" className="text-[10px]">{t('generalPage.mode.on')}</Badge>}
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground" aria-live="polite">
          <span className={cn('size-1.5 rounded-full', live ? 'bg-emerald-500' : 'bg-muted-foreground/50')} />
          {live ? t('generalPage.live') : t('generalPage.connecting')}
        </span>
        <div className="ml-auto inline-flex gap-0.5 rounded-md border border-border bg-muted/30 p-0.5 lg:hidden">
          {(['chat', 'plans'] as const).map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={cn(
                'rounded px-3 py-1 text-[12px] font-medium transition-colors',
                tab === id ? 'bg-background shadow-sm' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {id === 'chat' ? t('generalPage.tab.chat') : t('generalPage.tab.plans')}
            </button>
          ))}
        </div>
      </div>

      {loadError && (
        <div className="mx-4 mb-2 flex flex-wrap items-center gap-2 rounded-md bg-destructive/10 px-3 py-2 text-[13px] text-destructive">
          <span>{loadError}</span>
          <Button size="sm" variant="outline" onClick={retryState}>{t('generalPage.retry')}</Button>
        </div>
      )}

      <div className="grid min-h-0 flex-1 grid-rows-1 gap-3 px-3 pb-3 lg:grid-cols-2">
        <section className={cn('min-h-0 flex-col rounded-lg bg-card shadow-sm', tab === 'chat' ? 'flex' : 'hidden lg:flex')}>
          <ChatPane
            entries={entries}
            foreignOpen={foreignOpen}
            conversationId={state?.instance?.conversationMissionId ?? null}
            disabled={!state}
            onSend={send}
            onRetry={(entry) => void submit(entry)}
            onResend={(entry) => send(entry.text)}
            voice={voice}
          />
        </section>
        <section className={cn('min-h-0 flex-col rounded-lg bg-card shadow-sm', tab === 'plans' ? 'flex' : 'hidden lg:flex')}>
          {selected ? (
            <PlanView
              key={selected}
              detail={detail}
              error={detailError}
              mode={state?.mode ?? null}
              onBack={() => openPlan(null)}
              onReload={() => { void loadPlan(selected); void loadPlans(); }}
              personId={owner}
              accept={(status, body) => page.accept(status, body)}
            />
          ) : (
            <PlanList plans={plans} error={plansError} onOpen={openPlan} onRefresh={() => void loadPlans()} />
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * The person's General stream: on every (re)connect it buffers, reads the state, then applies
 * the buffered events above the state's cursor. A lost connection reconnects with a growing
 * pause, and at once when the page becomes visible or the device comes back online. It is opened
 * for `person` only: the daemon refuses it, and ends an open one, once someone else is signed in
 * (p13s7codex3 H2, p13s7codex4 H2); its hello names the person.
 */
function useGeneralStream(
  enabled: boolean,
  person: string | null,
  loadState: () => Promise<number | null>,
  onEvent: (event: GeneralStreamEvent) => void,
  onHello: (payload: unknown) => boolean,
  setLive: (live: boolean) => void,
): () => void {
  const handlers = useRef({ loadState, onEvent, onHello, setLive });
  handlers.current = { loadState, onEvent, onHello, setLive };
  const fallback = useCallback(() => { void handlers.current.loadState(); }, []);
  const retryRef = useRef<() => void>(fallback);

  useEffect(() => {
    if (!enabled || !person || typeof window === 'undefined') return;
    const sync = new GeneralStreamSync();
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
    let pause = 3000;
    let snapshotPause = 3000;
    let stopped = false;

    /** The state, then the buffered events: also what the retry button runs (p13s7codex1 M3). */
    const resync = async (): Promise<void> => {
      if (snapshotTimer) { clearTimeout(snapshotTimer); snapshotTimer = null; }
      const ok = await loadSnapshot(sync, () => handlers.current.loadState(), (e) => handlers.current.onEvent(e), () => stopped);
      if (ok) { snapshotPause = 3000; return; }
      // The stream is open but its state did not come: the buffer waits for the next try.
      if (!stopped && source && sync.isBuffering) {
        snapshotTimer = setTimeout(() => void resync(), snapshotPause);
        snapshotPause = Math.min(snapshotPause * 2, 30_000);
      }
    };

    const connect = (): void => {
      if (stopped || source) return;
      if (timer) { clearTimeout(timer); timer = null; }
      // After the first state, a reconnect asks for what was written meanwhile (p13s7codex1 M4).
      const after = sync.resync(true);
      if (typeof EventSource === 'undefined') { void resync(); return; }
      const es = new EventSource(generalStreamUrl(after, person));
      source = es;
      const onFrame = (message: MessageEvent<string>): void => {
        const event = parseStreamFrame(message.data);
        if (!event) return;
        for (const ready of sync.push(event)) handlers.current.onEvent(ready);
      };
      for (const kind of GENERAL_STREAM_KINDS) es.addEventListener(kind, onFrame as EventListener);
      es.addEventListener(GENERAL_RESET_KIND, () => { sync.resync(false); void resync(); });
      // Whose stream this is: another person's stream is closed at once, the page leaves (p13s7codex4 H2).
      es.addEventListener(GENERAL_HELLO_KIND, ((message: MessageEvent<string>) => {
        let payload: unknown = null;
        try { payload = JSON.parse(message.data); } catch { payload = null; }
        if (handlers.current.onHello(payload)) return;
        stopped = true;
        es.close();
        if (source === es) source = null;
        handlers.current.setLive(false);
      }) as EventListener);
      es.onopen = () => {
        pause = 3000;
        handlers.current.setLive(true);
        void resync();
      };
      es.onerror = () => {
        es.close();
        if (source === es) source = null;
        if (snapshotTimer) { clearTimeout(snapshotTimer); snapshotTimer = null; }
        handlers.current.setLive(false);
        if (stopped) return;
        // The state tells why (switched off, signed out) or simply refreshes the view.
        void handlers.current.loadState();
        timer = setTimeout(connect, pause);
        pause = Math.min(pause * 2, 30_000);
      };
    };

    const wake = (): void => {
      if (document.visibilityState === 'visible' && !source) connect();
    };
    retryRef.current = () => {
      if (stopped) return;
      if (source || typeof EventSource === 'undefined') void resync();
      else connect();
    };
    connect();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      stopped = true;
      retryRef.current = fallback;
      if (timer) clearTimeout(timer);
      if (snapshotTimer) clearTimeout(snapshotTimer);
      source?.close();
      source = null;
      handlers.current.setLive(false);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [enabled, person, fallback]);

  return useCallback(() => retryRef.current(), []);
}

function Notice({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-0 items-start justify-center bg-background p-4 sm:items-center">
      <div className="w-full max-w-md rounded-lg bg-card p-5 shadow-sm">
        <h1 className="mb-2 flex items-center gap-2 text-[15px] font-semibold">
          <Compass className="size-4" aria-hidden />
          {title}
        </h1>
        <p className="whitespace-pre-line text-[13px] leading-relaxed text-muted-foreground">{body}</p>
        {children}
      </div>
    </div>
  );
}

function OffNotice({ onRetry }: { onRetry: () => void }) {
  return (
    <Notice title={t('generalPage.off.title')} body={t('generalPage.off.body', { path: settingsPath('missions', 'permissions') })}>
      <ul className="mt-3 space-y-1 text-[13px] leading-relaxed">
        <li>{/* i18n-exempt: a value of TIMON_GENERAL, typed as shown */}<span className="font-medium">shadow</span> — {t('generalPage.off.shadow')}</li>
        <li>{/* i18n-exempt: a value of TIMON_GENERAL, typed as shown */}<span className="font-medium">on</span> — {t('generalPage.off.on')}</li>
      </ul>
      <Button className="mt-4" size="sm" variant="outline" onClick={onRetry}>
        <RefreshCw className="mr-1.5 size-3.5" aria-hidden />
        {t('generalPage.off.check')}
      </Button>
    </Notice>
  );
}

type GeneralVoice = ReturnType<typeof useGeneralVoice>;

function ChatPane({ entries, foreignOpen, conversationId, disabled, onSend, onRetry, onResend, voice }: {
  entries: ChatEntry[];
  foreignOpen: number;
  conversationId: string | null;
  disabled: boolean;
  onSend: (text: string) => void;
  onRetry: (entry: ChatEntry) => void;
  onResend: (entry: ChatEntry) => void;
  voice: GeneralVoice;
}) {
  const [draft, setDraft] = useState('');
  const end = useRef<HTMLDivElement | null>(null);
  const last = entries[entries.length - 1];
  const lastSignature = last ? `${last.key}:${last.turn?.state ?? ''}:${last.answer ? 1 : 0}` : '';
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [lastSignature]);

  const submit = (): void => {
    const text = draft.trim();
    if (!text || disabled) return;
    onSend(text);
    setDraft('');
  };

  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-3">
        <h2 className="text-[13px] font-semibold">{t('generalPage.chat.title')}</h2>
        {conversationId && (
          <Link href={`/missions?selected=${encodeURIComponent(conversationId)}`} className="ml-auto text-[11px] text-muted-foreground underline underline-offset-2 hover:text-foreground">
            {t('generalPage.chat.fullConversation')}
          </Link>
        )}
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {entries.length === 0 && <p className="text-[13px] text-muted-foreground">{t('generalPage.chat.empty')}</p>}
        {entries.map((entry) => (
          <ChatItem key={entry.key} entry={entry} conversationId={conversationId} onRetry={onRetry} onResend={onResend} />
        ))}
        {foreignOpen > 0 && (
          <p className="text-[12px] text-muted-foreground">{t('generalPage.chat.foreignOpen', { count: foreignOpen })}</p>
        )}
        <div ref={end} />
      </div>
      <VoicePanel voice={voice} />
      <form
        className="flex items-end gap-2 p-3"
        onSubmit={(e) => { e.preventDefault(); submit(); }}
      >
        <Textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // On a phone Enter is a new line; elsewhere Enter sends and Shift+Enter breaks the line.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && currentSurface() === 'desktop') {
              e.preventDefault();
              submit();
            }
          }}
          rows={2}
          placeholder={t('generalPage.chat.placeholder')}
          aria-label={t('generalPage.chat.placeholder')}
          className="min-h-[44px] flex-1 resize-none text-[14px]"
        />
        <Button type="submit" size="icon" className="h-11 w-11 shrink-0" disabled={disabled || !draft.trim()} aria-label={t('generalPage.chat.send')} title={t('generalPage.chat.send')}>
          <Send className="size-4" aria-hidden />
        </Button>
        <Button
          type="button"
          size="icon"
          variant={voice.state === 'idle' ? 'outline' : 'destructive'}
          className="h-11 w-11 shrink-0 rounded-full"
          disabled={(disabled && voice.state === 'idle') || voice.state === 'closing'}
          aria-pressed={voice.state !== 'idle'}
          aria-label={voice.state === 'idle' ? t('generalPage.voice.start') : t('generalPage.voice.stop')}
          title={voice.state === 'idle' ? t('generalPage.voice.start') : t('generalPage.voice.stop')}
          onClick={() => (voice.state === 'idle' ? void voice.start() : voice.stop())}
        >
          {voice.state === 'idle' ? <Mic className="size-5" aria-hidden /> : <Square className="size-4" aria-hidden />}
        </Button>
      </form>
    </>
  );
}

/**
 * The talking state above the composer, for one-handed use: what the microphone does, the
 * words heard so far, what the device is reading and a large stop for the reading. Approval
 * is never spoken: the hint points to the button in the plan.
 */
function VoicePanel({ voice }: { voice: GeneralVoice }) {
  const active = voice.state !== 'idle';
  const shown = voice.reading ?? (!voice.canRead ? voice.last : null);
  if (!active && !voice.error && !(shown && !voice.canRead)) return null;
  const status = voice.state === 'connecting' ? t('generalPage.voice.connecting')
    : voice.state === 'closing' ? t('generalPage.voice.closing')
      : voice.reading ? t('generalPage.voice.micPaused')
        : t('generalPage.voice.listening');
  return (
    <div className="mx-3 space-y-2 rounded-lg bg-muted/50 px-3 py-2.5 text-[13px]" aria-live="polite">
      {voice.error && <p className="text-destructive">{voice.error}</p>}
      {active && (
        <p className="flex items-center gap-2 font-medium">
          <span className={cn('size-2 shrink-0 rounded-full', voice.reading ? 'bg-muted-foreground/60' : 'animate-pulse bg-red-500')} aria-hidden />
          {status}
        </p>
      )}
      {active && voice.hearing && <p className="italic text-muted-foreground">{voice.hearing}</p>}
      {active && voice.pending > 0 && !voice.hearing && (
        <p className="text-[12px] text-muted-foreground">{t('generalPage.voice.pending', { count: voice.pending })}</p>
      )}
      {shown && (
        <div className="space-y-1">
          {!voice.canRead && <p className="text-[12px] text-muted-foreground">{t('generalPage.voice.cannotRead')}</p>}
          <p className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed">{voice.spokenText(shown)}</p>
        </div>
      )}
      {voice.reading && (
        <Button type="button" variant="secondary" className="h-11 w-full" onClick={voice.stopReading}>
          <VolumeX className="mr-2 size-4" aria-hidden />
          {t('generalPage.voice.stopReading')}
        </Button>
      )}
      {active && <p className="text-[11px] text-muted-foreground">{t('generalPage.voice.approvalHint')}</p>}
    </div>
  );
}

function ChatItem({ entry, conversationId, onRetry, onResend }: {
  entry: ChatEntry;
  conversationId: string | null;
  onRetry: (entry: ChatEntry) => void;
  onResend: (entry: ChatEntry) => void;
}) {
  const turn = entry.turn;
  const missionId = turn?.missionId ?? conversationId;
  const ended = turn && (turn.state === 'failed' || turn.state === 'cancelled' || turn.state === 'uncertain');
  return (
    <div className="space-y-1.5">
      <div className="ml-auto max-w-[85%] rounded-lg bg-primary/10 px-3 py-2 text-[14px] leading-relaxed">
        <p className="whitespace-pre-wrap break-words">{entry.text}</p>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 text-[11px] text-muted-foreground">
        {entry.voice && <Mic className="size-3" aria-label={t('generalPage.voice.spoken')} />}
        <span>{formatRelativeTime(entry.at)}</span>
        <span aria-live="polite">
          {entry.sending && entry.retrying ? t('generalPage.voice.retrying')
            : entry.sending ? t('generalPage.turn.sending')
            : entry.sendError || entry.unconfirmed ? null
              : turn ? t(TURN_STATE_KEY[turn.state] ?? 'generalPage.turn.reserved')
                : t('generalPage.turn.sending')}
        </span>
        {turn && !isTerminalTurn(turn.state) && <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />}
      </div>
      {entry.sendError && !entry.sending && (
        <div className="ml-auto flex max-w-[85%] flex-wrap items-center justify-end gap-2 text-[12px] text-destructive">
          <span>{entry.sendError}</span>
          <Button size="sm" variant="outline" onClick={() => onRetry(entry)}>{t('generalPage.retry')}</Button>
        </div>
      )}
      {entry.unconfirmed && !entry.sending && !entry.sendError && (
        <div className="ml-auto flex max-w-[85%] flex-wrap items-center justify-end gap-2 text-[12px] text-muted-foreground">
          <span>{t('generalPage.chat.unconfirmed')}</span>
          <Button size="sm" variant="outline" onClick={() => onRetry(entry)}>{t('generalPage.retry')}</Button>
        </div>
      )}
      {ended && (
        <div className="ml-auto flex max-w-[85%] flex-wrap items-center justify-end gap-2 text-[12px] text-muted-foreground">
          {turn.error && <span className="break-words">{turn.error}</span>}
          <Button size="sm" variant="outline" onClick={() => onResend(entry)}>{t('generalPage.chat.resend')}</Button>
        </div>
      )}
      {entry.answer && (
        <div className="mr-auto max-w-[90%] rounded-lg bg-muted/60 px-3 py-2 text-[14px] leading-relaxed">
          <p className="whitespace-pre-wrap break-words">{entry.answer}</p>
        </div>
      )}
      {turn?.state === 'answered' && !entry.answer && entry.answerMissing && missionId && (
        <Link href={`/missions?selected=${encodeURIComponent(missionId)}`} className="block text-[12px] text-muted-foreground underline underline-offset-2 hover:text-foreground">
          {t('generalPage.chat.answerInConversation')}
        </Link>
      )}
    </div>
  );
}

function PlanList({ plans, error, onOpen, onRefresh }: {
  plans: PlanSummary[] | null;
  error: string | null;
  onOpen: (id: string) => void;
  onRefresh: () => void;
}) {
  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-3">
        <h2 className="text-[13px] font-semibold">{t('generalPage.plans.title')}</h2>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onRefresh} aria-label={t('generalPage.refresh')} title={t('generalPage.refresh')}>
          <RefreshCw className="size-3.5" aria-hidden />
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3">
        {error && <p className="text-[13px] text-destructive">{error}</p>}
        {!error && plans === null && <p className="text-[13px] text-muted-foreground">{t('generalPage.loading')}</p>}
        {plans?.length === 0 && <p className="text-[13px] text-muted-foreground">{t('generalPage.plans.empty')}</p>}
        {plans?.map((plan) => (
          <button
            key={plan.id}
            type="button"
            onClick={() => onOpen(plan.id)}
            className="block w-full rounded-md bg-background px-3 py-2.5 text-left shadow-sm transition-colors hover:bg-muted/50"
          >
            <div className="flex items-start gap-2">
              <span className="flex-1 text-[14px] font-medium leading-snug">{plan.goal}</span>
              <span className="text-[13px] font-semibold tabular-nums" title={t('generalPage.plans.progress')}>{progressText(plan.percent, percent)}</span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <PlanStateBadge state={plan.state} />
              <span>{t('generalPage.plans.steps', { count: plan.steps })}</span>
              {plan.updatedAt !== null && <span>{formatRelativeTime(plan.updatedAt)}</span>}
            </div>
            <ProgressBar percent={plan.percent} />
          </button>
        ))}
      </div>
    </>
  );
}

function ProgressBar({ percent }: { percent: number | null }) {
  const value = typeof percent === 'number' ? Math.max(0, Math.min(100, percent)) : 0;
  return (
    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={typeof percent === 'number' ? value : undefined}>
      <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${value}%` }} />
    </div>
  );
}

function PlanStateBadge({ state }: { state: string }) {
  const tone = state === 'researched' ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
    : state === 'done' || state === 'verified' ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
      : state === 'blocked' || state === 'failed' ? 'bg-destructive/15 text-destructive'
        : 'bg-muted text-muted-foreground';
  return <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', tone)}>{t(planStateKey(state))}</span>;
}

function PlanView({ detail, error, mode, onBack, onReload, personId, accept }: {
  detail: PlanDetail | null;
  personId: string | null;
  /** The page's check of an answer: false when it names another person or the page leaves. */
  accept: (status: number, body: unknown) => boolean;
  error: string | null;
  mode: GeneralState['mode'] | null;
  onBack: () => void;
  onReload: () => void;
}) {
  const shadows = useMemo(() => shadowDecisionViews(detail?.shadowDecisions), [detail]);
  // A refusal outlives the card: after a reload the version it was for may no longer show one.
  const [refusal, setRefusal] = useState<string | null>(null);
  const plan = detail?.plan;
  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-3">
        <Button size="sm" variant="ghost" onClick={onBack}>
          <ArrowLeft className="mr-1 size-3.5" aria-hidden />
          {t('generalPage.plans.back')}
        </Button>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={onReload} aria-label={t('generalPage.refresh')} title={t('generalPage.refresh')}>
          <RefreshCw className="size-3.5" aria-hidden />
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
        {error && <p className="text-[13px] text-destructive">{error}</p>}
        {!error && !detail && <p className="text-[13px] text-muted-foreground">{t('generalPage.loading')}</p>}
        {detail && plan && (
          <>
            <div>
              <h2 className="text-[15px] font-semibold leading-snug">{plan.goal}</h2>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <PlanStateBadge state={plan.state} />
                <span>{t('generalPage.plan.version', { version: plan.version })}</span>
                <span className="font-semibold tabular-nums text-foreground">{progressText(plan.percent, percent)}</span>
              </div>
              <ProgressBar percent={plan.percent} />
              {plan.blockedReason && <p className="mt-2 text-[13px] text-destructive">{plan.blockedReason}</p>}
            </div>

            {refusal && (
              <p className="rounded-md bg-destructive/10 px-3 py-2 text-[13px] text-destructive" role="alert">{refusal}</p>
            )}
            {canDecide(detail) && (
              <DecideCard
                key={`${plan.id}:${plan.version}`} detail={detail} mode={mode} onReload={onReload} onRefused={setRefusal}
                personId={personId} accept={accept}
              />
            )}
            {detail.decision && detail.decision.planVersion === plan.version && (
              <p className="rounded-md bg-muted/50 px-3 py-2 text-[13px]">
                {detail.decision.decision === 'approve' ? t('generalPage.plan.decidedApprove') : t('generalPage.plan.decidedReject')}
                {' · '}{formatRelativeTime(detail.decision.at)}
              </p>
            )}

            <PlanSection title={t('generalPage.plan.steps')}>
              {plan.steps.length === 0 && <p className="text-[13px] text-muted-foreground">{t('generalPage.plan.noSteps')}</p>}
              <ol className="space-y-2">
                {plan.steps.map((step, index) => (
                  <li key={step.id} className="rounded-md bg-background px-3 py-2 shadow-sm">
                    <div className="flex items-start gap-2">
                      <span className="text-[12px] font-semibold tabular-nums text-muted-foreground">{index + 1}.</span>
                      <span className="flex-1 text-[13px] font-medium leading-snug">{step.title}</span>
                      <Badge variant="outline" className="text-[10px]">{step.kind}</Badge>
                    </div>
                    <p className="mt-1 text-[12px] leading-relaxed">
                      <span className="font-medium">{t('generalPage.plan.acceptance')}</span> {step.acceptance}
                    </p>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-muted-foreground">
                      {step.repo && <span>{step.targetBranch ? `${step.repo} · ${step.targetBranch}` : step.repo}</span>}
                      {step.agentName && <span>{t('generalPage.plan.agent', { name: step.agentName })}</span>}
                      {step.dependsOn.length > 0 && <span>{t('generalPage.plan.dependsOn', { steps: step.dependsOn.join(', ') })}</span>}
                    </div>
                  </li>
                ))}
              </ol>
            </PlanSection>

            <PlanSection title={t('generalPage.plan.evidence')}>
              {detail.evidence.length === 0 && <p className="text-[13px] text-muted-foreground">{t('generalPage.plan.noEvidence')}</p>}
              <ul className="space-y-2">
                {detail.evidence.map((e) => {
                  const summary = evidenceSummary(e.payload);
                  return (
                    <li key={e.id} className="rounded-md bg-background px-3 py-2 shadow-sm">
                      <div className="flex flex-wrap items-center gap-2 text-[12px]">
                        <span className="font-medium">{e.kind}</span>
                        {e.subject && <span className="text-muted-foreground">{e.subject}</span>}
                        <OriginBadge origin={e.origin} />
                        {(!e.current || e.planVersion !== plan.version) && (
                          <span className="text-[10px] text-muted-foreground">{t('generalPage.plan.evidenceOlder', { version: e.planVersion })}</span>
                        )}
                      </div>
                      {summary && <p className="mt-1 text-[12px] leading-relaxed text-foreground/90">{summary}</p>}
                      {e.payload !== null && e.payload !== undefined && (
                        <details className="mt-1 text-[11px] text-muted-foreground">
                          <summary className="cursor-pointer">{t('generalPage.plan.evidenceRaw')}</summary>
                          <div className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 p-2 text-[11px]">
                            {JSON.stringify(e.payload, null, 2).slice(0, 4000)}
                          </div>
                        </details>
                      )}
                    </li>
                  );
                })}
              </ul>
            </PlanSection>

            {shadows.length > 0 && (
              <PlanSection title={t('generalPage.plan.shadowDecisions')}>
                <ul className="space-y-2">
                  {shadows.map((s) => (
                    <li key={s.id} className="rounded-md bg-background px-3 py-2 text-[12px] shadow-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">
                          {s.decision === 'approve' ? t('generalPage.plan.shadowApprove') : t('generalPage.plan.shadowReject')}
                        </span>
                        <span className="text-muted-foreground">{t('generalPage.plan.version', { version: s.planVersion })}</span>
                        <span className="text-muted-foreground">{formatRelativeTime(s.at)}</span>
                      </div>
                      <WouldCreateList items={s.wouldCreate} />
                    </li>
                  ))}
                </ul>
              </PlanSection>
            )}

            <PlanSection title={t('generalPage.plan.history')}>
              {detail.transitions.length === 0 && <p className="text-[13px] text-muted-foreground">{t('generalPage.plan.noHistory')}</p>}
              <ol className="space-y-1">
                {[...detail.transitions].reverse().map((tr) => (
                  <li key={tr.seq} className="flex flex-wrap items-center gap-x-2 text-[12px]">
                    <span>{tr.fromState ? `${t(planStateKey(tr.fromState))} → ${t(planStateKey(tr.toState))}` : t(planStateKey(tr.toState))}</span>
                    <span className="text-muted-foreground">{actorText(tr.actorKind)}</span>
                    {tr.reason && <span className="text-muted-foreground">· {tr.reason}</span>}
                    <span className="ml-auto text-[11px] text-muted-foreground">{formatRelativeTime(tr.at)}</span>
                  </li>
                ))}
              </ol>
            </PlanSection>
          </>
        )}
      </div>
    </>
  );
}

function actorText(kind: string): string {
  if (kind === 'person') return t('generalPage.actor.person');
  if (kind === 'general') return t('generalPage.actor.general');
  if (kind === 'daemon') return t('generalPage.actor.daemon');
  return kind;
}

function PlanSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

function OriginBadge({ origin }: { origin: string }) {
  const tone = origin === 'daemon_search' || origin === 'daemon_check' ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
    : origin === 'daemon_failed' ? 'bg-destructive/15 text-destructive'
      : 'bg-amber-500/15 text-amber-600 dark:text-amber-400';
  return <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-medium', tone)}>{t(evidenceOriginKey(origin))}</span>;
}

function WouldCreateList({ items }: { items: { stepId: string; agentName: string; title: string; project: string | null }[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-1 space-y-0.5">
      {items.map((item) => (
        <li key={item.stepId} className="text-[12px] leading-relaxed">
          {t('generalPage.plan.wouldCreate', { title: item.title, agent: item.agentName || '—' })}
          {item.project && <span className="text-muted-foreground"> · {item.project}</span>}
        </li>
      ))}
    </ul>
  );
}

/** The approval card of one researched version: the keys are made once per decision and kept for every retry. */
function DecideCard({ detail, mode, onReload, onRefused, personId, accept }: {
  detail: PlanDetail;
  /** The person this card was loaded for: the daemon refuses the decision once another one is signed in. */
  personId: string | null;
  accept: (status: number, body: unknown) => boolean;
  mode: GeneralState['mode'] | null;
  onReload: () => void;
  onRefused: (message: string | null) => void;
}) {
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const [result, setResult] = useState<DecideView | null>(null);
  const keys = useRef<Record<'approve' | 'reject', string | null>>({ approve: null, reject: null });
  const { plan } = detail;
  // In `on` the daemon refuses every decision until S6 (p13s7codex1 M7): the card says so, nothing to press.
  const availability = decideAvailability(mode);
  const canAct = availability === 'shadow' || availability === 'executable';

  const decide = async (decision: 'approve' | 'reject'): Promise<void> => {
    if (!plan.evidenceSetId || !personId) return;
    keys.current[decision] ??= newIdemKey(`decide-${decision}`);
    setBusy(decision);
    onRefused(null);
    try {
      const res = await fetch(`/api/ui/general/plans/${encodeURIComponent(plan.id)}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision, version: plan.version, evidenceSetId: plan.evidenceSetId, idemKey: keys.current[decision], expectedPersonId: personId,
        }),
      });
      const body = await readJson(res);
      // Another account is signed in now, or signed out: the page leaves, this card with it (p13s7codex4).
      if (!accept(res.status, body)) return;
      const view = decideView(res.status, body, decision);
      setResult(view);
      if (view.kind === 'refused') {
        const text = apiErrorMessage(body, { status: res.status });
        onRefused(view.reload ? `${text} ${t('generalPage.decide.reloaded')}` : text);
      }
      if (view.kind !== 'refused' || view.reload) onReload();
    } catch {
      setResult(null);
      onRefused(t('generalPage.unreachable'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="rounded-lg bg-amber-500/10 p-3">
      <h3 className="text-[14px] font-semibold">{t('generalPage.decide.title')}</h3>
      <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
        {availability === 'shadow' ? t('generalPage.decide.shadowIntro')
          : availability === 'not_executable' ? t('generalPage.decide.notExecutable')
            : t('generalPage.decide.intro')}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button size="sm" disabled={busy !== null || !canAct} onClick={() => void decide('approve')}>
          {busy === 'approve' ? t('generalPage.decide.sending') : t('generalPage.decide.approve')}
        </Button>
        <Button size="sm" variant="outline" disabled={busy !== null || !canAct} onClick={() => void decide('reject')}>
          {busy === 'reject' ? t('generalPage.decide.sending') : t('generalPage.decide.reject')}
        </Button>
      </div>
      {result?.kind === 'shadow' && (
        <div className="mt-3 rounded-md bg-background px-3 py-2 text-[13px] shadow-sm" role="status">
          <p className="font-medium">{t('generalPage.decide.shadowDone')}</p>
          {result.decision === 'approve' && result.wouldCreate.length === 0 && (
            <p className="mt-1 text-[12px] text-muted-foreground">{t('generalPage.decide.shadowNothing')}</p>
          )}
          <WouldCreateList items={result.wouldCreate} />
        </div>
      )}
      {result?.kind === 'recorded' && (
        <p className="mt-3 text-[13px]" role="status">{t('generalPage.decide.recorded')}</p>
      )}
    </div>
  );
}
