/**
 * Singleton store for GET /api/ui/places (the slot bar and the Places card).
 *
 * Like `active-agents.ts`: the poll and the stream subscription live at module level, so the
 * bar in the top bar and the card on the cockpit share one request. The global stream asks
 * for a refetch at once on every event that moves a place (a turn starts or ends, a mission
 * starts or ends, a card opens or closes); the slow poll only keeps "idle since N min" and a
 * broker's lock current.
 */
import { useSyncExternalStore } from 'react';
import { sseOn } from './sse-stream';
import { parsePlaceBoard, type PlaceBoard } from './places';

const POLL_MS = 20_000;
const PLACE_EVENTS = [
  'turn_started', 'turn_complete', 'mission_started', 'mission_complete',
  'permission_request', 'permission_resolved', 'permission_expired',
] as const;

let board: PlaceBoard | null = null;
let serialized = 'null';
let inFlight = false;
let clock: { server: number; local: number } | null = null;
const subscribers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let unsubs: Array<() => void> = [];

export async function refreshPlaces(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const r = await fetch('/api/ui/places', { cache: 'no-store' });
    if (!r.ok) return;
    const next = parsePlaceBoard(await r.json());
    if (!next) return;
    clock = { server: next.computedAt, local: Date.now() };
    const text = JSON.stringify(next.places) + next.mode;
    if (text === serialized) return;
    serialized = text;
    board = next;
    for (const fn of subscribers) fn();
  } catch {
    /* network down: keep the last known board, the next tick retries */
  } finally {
    inFlight = false;
  }
}

function start(): void {
  void refreshPlaces();
  timer = setInterval(() => { void refreshPlaces(); }, POLL_MS);
  unsubs = PLACE_EVENTS.map((type) => sseOn(type, () => { void refreshPlaces(); }));
}

function stop(): void {
  if (timer) { clearInterval(timer); timer = null; }
  for (const u of unsubs) u();
  unsubs = [];
}

function subscribe(fn: () => void): () => void {
  subscribers.add(fn);
  if (subscribers.size === 1) start();
  return () => {
    subscribers.delete(fn);
    if (subscribers.size === 0) stop();
  };
}

/** "Now" on the daemon's clock, which stamps the board's times. */
export function placesNow(): number {
  return clock ? clock.server + (Date.now() - clock.local) : Date.now();
}

/** The last board read, outside React (the chat's General-slot offer). */
export function readPlaces(): PlaceBoard | null {
  return board;
}

export function usePlaces(): PlaceBoard | null {
  return useSyncExternalStore(subscribe, () => board, () => null);
}
