/**
 * The place board as the app reads it (`GET /api/ui/places`, daemon `places.ts`): the
 * General's place G and the worker places W1..W3, and what the slot bar and the cockpit
 * card say about each. Pure, so the labels and the General-slot offer are tested headless.
 *
 * The daemon reads the Windows fence's slots when it runs (`mode: 'slots'`), else the live
 * missions against the worker place ceiling (`mode: 'count'`, macOS, Linux, Windows without
 * the fence): the bar shows the same four markers either way.
 */

export type PlaceId = 'g' | 'w1' | 'w2' | 'w3';
export type PlaceState = 'free' | 'working' | 'idle' | 'locked';

export type PlaceMission = {
  id: string;
  agent: string;
  title: string | null;
  project: string | null;
  startedAt: number;
  lastActivityAt: number;
  idleSince: number | null;
  waitingOnWork: boolean;
  /** A worker silent mid-turn past the daemon's limit (`TIMON_STALL_NOTICE_MS`): its last sign
   *  of life. Absent from an older daemon, null when it is not stalled. */
  stalledSince?: number | null;
};

export type Place = {
  id: PlaceId;
  kind: 'general' | 'worker';
  state: PlaceState;
  since: number | null;
  lock: { cause: 'locked' | 'failed' | 'not_configured' | 'over_limit'; reason: string | null } | null;
  mission: PlaceMission | null;
  hidden: boolean;
};

export type PlaceBoard = {
  mode: 'slots' | 'count';
  computedAt: number;
  generalIdleLimitMs: number;
  places: Place[];
  /** What the machine allows now (plan 4.6); absent from an older daemon. */
  machine?: { dockerWindow: boolean; freeRamMb: number };
};

/** Below this much free memory the cockpit says so (plan 4.6). */
export const LOW_MEMORY_MB = 1536;

/** The machine's notes under the places: Docker's one-worker window, little free memory. */
export function machineNotes(board: PlaceBoard | null): Array<{ key: string; vars?: Record<string, string | number> }> {
  const m = board?.machine;
  if (!m) return [];
  const notes: Array<{ key: string; vars?: Record<string, string | number> }> = [];
  if (m.dockerWindow) notes.push({ key: 'cockpit.places.dockerWindow' });
  if (m.freeRamMb > 0 && m.freeRamMb < LOW_MEMORY_MB) {
    notes.push({ key: 'cockpit.places.lowMemory', vars: { gb: (m.freeRamMb / 1024).toFixed(1) } });
  }
  return notes;
}

const IDS: readonly PlaceId[] = ['g', 'w1', 'w2', 'w3'];
const STATES: readonly PlaceState[] = ['free', 'working', 'idle', 'locked'];

/** The machine block, checked: anything not in shape is dropped, the board stays. */
function parseMachine(raw: unknown): { dockerWindow: boolean; freeRamMb: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.dockerWindow !== 'boolean' || typeof m.freeRamMb !== 'number' || !Number.isFinite(m.freeRamMb)) return null;
  return { dockerWindow: m.dockerWindow, freeRamMb: m.freeRamMb };
}

/** The daemon's answer, checked: a field it does not send in the expected shape drops the board. */
export function parsePlaceBoard(raw: unknown): PlaceBoard | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  if ((b.mode !== 'slots' && b.mode !== 'count') || !Array.isArray(b.places)) return null;
  const places: Place[] = [];
  for (const p of b.places as unknown[]) {
    if (!p || typeof p !== 'object') return null;
    const r = p as Record<string, unknown>;
    if (!IDS.includes(r.id as PlaceId) || !STATES.includes(r.state as PlaceState)) return null;
    places.push(r as unknown as Place);
  }
  return {
    mode: b.mode,
    computedAt: typeof b.computedAt === 'number' ? b.computedAt : Date.now(),
    generalIdleLimitMs: typeof b.generalIdleLimitMs === 'number' ? b.generalIdleLimitMs : 0,
    places,
    ...(parseMachine(b.machine) ? { machine: parseMachine(b.machine)! } : {}),
  };
}

/** The marker's short name: G, W1, W2, W3. */
export function placeLabel(id: PlaceId): string {
  return id === 'g' ? 'G' : id.toUpperCase();
}

/** Whole minutes since `from`, never negative; `serverNow` is the daemon's clock. */
export function minutesSince(from: number | null, serverNow: number): number | null {
  if (from === null) return null;
  return Math.max(0, Math.floor((serverNow - from) / 60_000));
}

/** The i18n key and vars of a place's one-line state, as the marker's tooltip and the card row say it. */
export function placeStatus(place: Place, serverNow: number): { key: string; vars?: Record<string, string | number> } {
  switch (place.state) {
    case 'free':
      return { key: 'cockpit.places.state.free' };
    case 'working': {
      if (isStalled(place)) return { key: 'cockpit.places.state.silent', vars: { minutes: minutesSince(place.mission!.stalledSince!, serverNow) ?? 0 } };
      return { key: 'cockpit.places.state.working' };
    }
    case 'idle': {
      const minutes = minutesSince(place.mission?.idleSince ?? place.since, serverNow);
      if (place.mission?.waitingOnWork) return { key: 'cockpit.places.state.waiting', vars: { minutes: minutes ?? 0 } };
      return minutes === null ? { key: 'cockpit.places.state.taken' } : { key: 'cockpit.places.state.idle', vars: { minutes } };
    }
    case 'locked':
      // C1a (App-Test 8): a slot its broker locked says which and why, "W3 locked (<reason>)".
      if (place.lock?.cause === 'locked' && place.lock.reason) {
        return { key: 'cockpit.places.lock.lockedWith', vars: { place: placeLabel(place.id), reason: place.lock.reason } };
      }
      return { key: `cockpit.places.lock.${place.lock?.cause ?? 'locked'}` };
  }
}

/** A working place whose worker has been silent past the limit: shown in the warning colour.
 *  The daemon clears the mark with the worker's next sign of life. */
export function isStalled(place: Place): boolean {
  return place.state === 'working' && typeof place.mission?.stalledSince === 'number';
}

/** Ending a place's mission asks first while it works or waits on its workers: work would be cut. */
export function endNeedsConfirm(place: Place): boolean {
  return place.state === 'working' || !!place.mission?.waitingOnWork;
}

/** Whether the place can be ended from the bar: a mission the viewer may read holds it. */
export function canEnd(place: Place): boolean {
  return place.mission !== null && (place.state === 'working' || place.state === 'idle');
}

/**
 * What the chat offers when a message to the General was refused because its slot is taken:
 *  - `end_and_retry`: an older General session holds it and is idle with no work out; one
 *    click ends it and sends again.
 *  - `busy`: the holder is working, or waits on its workers: say so and offer to open it.
 *  - null: the slot is not held by another session the person can see (nothing to offer).
 */
export type GeneralSlotOffer =
  /** It works in another chat (`general_busy_elsewhere`): the person may stop it there and go on here. */
  | { kind: 'stop_and_retry'; holder: Pick<PlaceMission, 'id' | 'agent'>; title: string | null }
  | { kind: 'end_and_retry'; holder: PlaceMission }
  | { kind: 'busy'; holder: PlaceMission; working: boolean };

export function generalSlotOffer(board: PlaceBoard | null, currentMissionId: string | null): GeneralSlotOffer | null {
  const g = board?.places.find((p) => p.id === 'g');
  const holder = g?.mission;
  if (!g || !holder || holder.id === currentMissionId) return null;
  if (g.state === 'working') return { kind: 'busy', holder, working: true };
  if (g.state !== 'idle') return null;
  if (holder.waitingOnWork) return { kind: 'busy', holder, working: false };
  return { kind: 'end_and_retry', holder };
}

/** A launch refused because a slot is taken for now (`launch_deferred` with refusal `slot_busy`). */
export function isSlotBusyRefusal(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  return b.refusal === 'slot_busy' || b.code === 'slot_busy';
}
