/**
 * The place board (slot bar): who holds the General's place and the three worker places,
 * and in what state, for the app's bar and its cockpit card.
 *
 * Two readings of the same four markers, G, W1, W2, W3:
 *  - `slots` (Windows with the worker fence): each marker is a fence slot (`wg`, `w1`..`w3`).
 *    A slot is taken for as long as the CLI process bound to it lives, a turn or not, which
 *    is why a finished General kept `wg` and refused the next conversation (05/12/2026).
 *  - `count` (no fence: macOS, Linux, Windows without it): nothing is bound to a slot. G is
 *    the main agent's live conversation, W1..Wn are the worker missions that take one of the
 *    person's worker places (`liveWorkerPlaceCount`), in start order. A place past the
 *    person's ceiling (`TIMON_MAX_WORKER_PLACES`) shows as unavailable.
 *
 * Pure: the caller (`agent.ts`, `placeBoard`) hands every fact in, so the rules run the same
 * on every system. Also the General's auto-release rule (`generalReleaseDue`), for the same
 * reason.
 */

export type PlaceId = 'g' | 'w1' | 'w2' | 'w3';
export type PlaceState = 'free' | 'working' | 'idle' | 'locked';

/** Why a place is unavailable: its broker refuses launches, its slot failed, or it is not set up / allowed. */
export type PlaceLockCause = 'locked' | 'failed' | 'not_configured' | 'over_limit';

/** A live mission as the board reads it. */
export type PlaceLive = {
  readonly missionId: string;
  readonly agent: string;
  /** The fence slot its process is bound to (`wg`, `w1`..), null when unfenced. */
  readonly slot: string | null;
  readonly turnActive: boolean;
  /** Start of the current turn, or end of the last one. */
  readonly turnSince: number;
  readonly lastActivityAt: number;
  readonly startedAt: number;
  /** The person's conversation with the main agent, or a P13 General mission. */
  readonly general: boolean;
  /** Takes a worker place (a task, a helper, a woken worker) — `count` mode only. */
  readonly worker: boolean;
  /** Silent mid-turn past `TIMON_STALL_NOTICE_MS` (`mission-stall.ts`): its last sign of life; else null. */
  readonly stalledSince: number | null;
  readonly title: string | null;
  readonly project: string | null;
  /** The General still has work out (a live child, an open task, a question to the person). */
  readonly waitingOnWork: boolean;
  /** The viewer may read this mission: otherwise the place says taken, without naming it. */
  readonly visible: boolean;
};

/** One fence slot as the fence reports it (`WindowsAccountFence.slotOverview`). */
export type PlaceSlot = {
  readonly id: string;
  /** In the manifest and in use by the daemon (the configured worker slots, the General's own). */
  readonly inUse: boolean;
  /** The allocator's phase, null when it never saw the slot. */
  readonly phase: 'free' | 'busy' | 'draining' | 'failed' | null;
  /** The broker's or the daemon's reason for refusing launches; null when ready or unknown. */
  readonly locked: string | null;
};

export type PlaceMission = {
  readonly id: string;
  readonly agent: string;
  readonly title: string | null;
  readonly project: string | null;
  readonly startedAt: number;
  readonly lastActivityAt: number;
  /** End of its last turn while idle; null while a turn runs. */
  readonly idleSince: number | null;
  readonly waitingOnWork: boolean;
  /** A worker silent mid-turn: since its last sign of life; null otherwise. */
  readonly stalledSince: number | null;
};

export type Place = {
  readonly id: PlaceId;
  readonly kind: 'general' | 'worker';
  readonly state: PlaceState;
  /** When the current state began, as far as it is known. */
  readonly since: number | null;
  readonly lock: { readonly cause: PlaceLockCause; readonly reason: string | null } | null;
  /** The mission holding it; null when free, locked, or held by a mission the viewer may not see. */
  readonly mission: PlaceMission | null;
  /** Taken by a mission the viewer may not read (another person's). */
  readonly hidden: boolean;
};

export type PlaceBoard = {
  readonly mode: 'slots' | 'count';
  readonly computedAt: number;
  /** `TIMON_REAP_GENERAL_IDLE_MS`: an idle General with no work out gives its slot back after it; 0 = never. */
  readonly generalIdleLimitMs: number;
  readonly places: readonly Place[];
  /**
   * What the machine allows now (plan 4.6): `dockerWindow` while Docker Desktop runs and starts go
   * one worker at a time (`docker-window.ts`), `freeRamMb` for the low-memory hint. Absent in pure derivations.
   */
  readonly machine?: { readonly dockerWindow: boolean; readonly freeRamMb: number };
};

export type PlaceBoardInput = {
  readonly now: number;
  /** The fence's slots; null without the Windows worker fence. */
  readonly slots: readonly PlaceSlot[] | null;
  /** The General's own slot id when one is configured (`host.isolation.windows.generalSlot`). */
  readonly generalSlot: string | null;
  readonly live: readonly PlaceLive[];
  /** The person's ceiling on worker places (`workerPlaces()`, 1..3). */
  readonly workerPlaces: number;
  readonly generalIdleLimitMs: number;
};

const WORKER_IDS = ['w1', 'w2', 'w3'] as const;

function missionOf(l: PlaceLive): PlaceMission {
  return {
    // "Running for" is the turn's age while one runs: `startedAt` is the chat's first start.
    id: l.missionId, agent: l.agent, title: l.title, project: l.project, startedAt: l.turnActive ? l.turnSince : l.startedAt,
    lastActivityAt: l.lastActivityAt, idleSince: l.turnActive ? null : l.turnSince, waitingOnWork: l.waitingOnWork,
    stalledSince: l.stalledSince,
  };
}

/** A place held by `l`: working inside a turn, idle between turns. */
function held(id: PlaceId, kind: Place['kind'], l: PlaceLive): Place {
  return {
    id, kind, state: l.turnActive ? 'working' : 'idle', since: l.turnSince, lock: null,
    mission: l.visible ? missionOf(l) : null, hidden: !l.visible,
  };
}

const free = (id: PlaceId, kind: Place['kind']): Place => ({ id, kind, state: 'free', since: null, lock: null, mission: null, hidden: false });
const locked = (id: PlaceId, kind: Place['kind'], cause: PlaceLockCause, reason: string | null, since: number | null = null): Place => ({
  id, kind, state: 'locked', since, lock: { cause, reason }, mission: null, hidden: false,
});

/** The live mission to show for a place several could claim: one inside a turn first, then the latest. */
function pick(candidates: readonly PlaceLive[]): PlaceLive | null {
  let best: PlaceLive | null = null;
  for (const l of candidates) {
    if (!best || (l.turnActive && !best.turnActive) || (l.turnActive === best.turnActive && l.turnSince > best.turnSince)) best = l;
  }
  return best;
}

/** A fence slot's place: locked first (nothing runs there), then its live mission, then the allocator's word. */
function slotPlace(id: PlaceId, kind: Place['kind'], slot: PlaceSlot | undefined, live: readonly PlaceLive[]): Place {
  if (!slot || !slot.inUse) return locked(id, kind, 'not_configured', null);
  const holder = pick(live.filter((l) => l.slot === slot.id));
  if (holder) return held(id, kind, holder);
  if (slot.locked) return locked(id, kind, 'locked', slot.locked);
  if (slot.phase === 'failed') return locked(id, kind, 'failed', null);
  // Taken by a launch no live mission names yet (starting), or a job the broker has not confirmed empty.
  if (slot.phase === 'busy' || slot.phase === 'draining') return { ...free(id, kind), state: 'idle' };
  return free(id, kind);
}

export function derivePlaceBoard(input: PlaceBoardInput): PlaceBoard {
  const places: Place[] = [];
  const base = { computedAt: input.now, generalIdleLimitMs: input.generalIdleLimitMs };
  if (input.slots) {
    const byId = new Map(input.slots.map((s) => [s.id, s] as const));
    const general = input.generalSlot ? byId.get(input.generalSlot) : undefined;
    // Without a slot of its own, the General runs like any conversation: shown by its live session.
    places.push(general
      ? slotPlace('g', 'general', general, input.live)
      : generalByCount(input.live));
    for (const id of WORKER_IDS) places.push(slotPlace(id, 'worker', byId.get(id), input.live));
    return { mode: 'slots', ...base, places };
  }
  places.push(generalByCount(input.live));
  const workers = input.live.filter((l) => l.worker && l.turnActive && !l.general)
    .slice().sort((a, b) => a.startedAt - b.startedAt);
  const allowed = Math.max(0, Math.min(WORKER_IDS.length, input.workerPlaces));
  WORKER_IDS.forEach((id, i) => {
    const l = workers[i];
    if (l) places.push(held(id, 'worker', l));
    else if (i >= allowed) places.push(locked(id, 'worker', 'over_limit', null));
    else places.push(free(id, 'worker'));
  });
  return { mode: 'count', ...base, places };
}

function generalByCount(live: readonly PlaceLive[]): Place {
  const holder = pick(live.filter((l) => l.general));
  return holder ? held('g', 'general', holder) : free('g', 'general');
}

/** What the General's auto-release reads of one live General session. */
export type GeneralReleaseInput = {
  /** Its process holds the General's own fence slot (`wg`): the only place this rule frees. */
  readonly holdsGeneralSlot: boolean;
  readonly turnActive: boolean;
  /** Anything else in flight: a follow-up owed, a queued turn, a stop or a backend switch under way. */
  readonly busy: boolean;
  /** Since its last sign of life (`lastActivityAt`). */
  readonly idleMs: number;
  /** `TIMON_REAP_GENERAL_IDLE_MS`; 0 or less never releases. */
  readonly limitMs: number;
  /** Live child missions it started (any depth). */
  readonly liveChildren: number;
  /** Queued or running tasks it created, of its series, or of its plans. */
  readonly openTasks: number;
  /** A permission card or a question to the person is open on it. */
  readonly pendingQuestion: boolean;
  /** Sub-agents of its own CLI still running (`mission-helpers.ts`), background ones included. */
  readonly helpers: number;
  /** `TIMON_REAP_BG_MS`: how long running helpers hold the slot past the idle limit, as a ceiling for a lost notice. */
  readonly helperCeilingMs: number;
};

/**
 * The maintainer's rule (05/12/2026): the General's slot is given back only once the General has had
 * no turn for the limit AND none of its work is still out. Workers running, even for an hour,
 * keep it: it is waiting on them, and their report wakes it in the same process.
 * The maintainer 14/12/2026: the General builds through its own sub-agents in the background, as Claude Code
 * does. Stopping its process would kill them, so a running helper holds the slot too, up to a ceiling.
 */
export function generalReleaseDue(i: GeneralReleaseInput): boolean {
  if (!i.holdsGeneralSlot || i.limitMs <= 0) return false;
  if (i.turnActive || i.busy) return false;
  if (i.idleMs < i.limitMs) return false;
  if (i.helpers > 0 && i.idleMs < i.helperCeilingMs) return false;
  return i.liveChildren === 0 && i.openTasks === 0 && !i.pendingQuestion;
}

/**
 * Whether end-of-workday should keep waiting on a live General conversation.
 * Same busy signals as `generalReleaseDue` / the reaper: a turn, the busy flag
 * (queued follow-up, queued turn, switch, stop), a pending permission, or a
 * running helper. An idle open conversation is not waited for; nothing is stopped.
 */
export function generalWorkdayWaitNeeded(
  i: Pick<GeneralReleaseInput, 'turnActive' | 'busy' | 'pendingQuestion' | 'helpers'>,
): boolean {
  return i.turnActive || i.busy || i.pendingQuestion || i.helpers > 0;
}
