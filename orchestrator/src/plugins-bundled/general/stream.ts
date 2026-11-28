/**
 * P13 S2-2b — the person's General stream (design 2.3): `GET /api/general/stream`.
 *
 * Only General events of this one person (today: `general_turn` = a receipt's public view), each
 * with its persisted id as the SSE `id`. It does not inherit the mission visibility and carries no
 * mission event. The client opens the stream first and buffers, then reads `GET /api/general/state`
 * (`cursor`), then applies buffered events with an id above the cursor; duplicates go by id.
 *
 * Resume: `?after=<id>` or the `Last-Event-ID` header replays the person's events after that id;
 * without either the stream is live only. Pruned events (or too many waiting) answer one
 * `general_reset` frame: the client reloads the state and reconnects with its new cursor.
 *
 * The session is asked again (p13s7codex4 H2): before each delivery and on every heartbeat. Once
 * it is gone or names another person the stream ends, and logout closes it at once. The first
 * frame, `general_hello`, names the person, so a page showing someone else reloads.
 */
import type { Request, Response } from 'express';
import { generalStore } from '../../db.js';
import { trackDeviceConnection } from '../../users/device-connections.js';
import { apiError } from '../../api-error.js';
import { trackSessionConnection } from '../../users/session-connections.js';

export interface GeneralStreamOptions {
  /** Who the request's credential names now; the stream ends once that is not its owner. */
  currentUser: () => string | null;
  /** The session's token hash: its logout closes the stream at once. */
  sessionHash?: string | null;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const maxClients = () => envInt('TIMON_GENERAL_STREAM_MAX_CLIENTS', 50);
const pingMs = () => envInt('TIMON_GENERAL_STREAM_PING_MS', 15_000);
/** Events replayed at most on one (re)connect; more = reset (the state is cheaper). */
const replayLimit = () => envInt('TIMON_GENERAL_STREAM_REPLAY_LIMIT', 500);
/** A reader whose backlog grows past this is not reading: dropped, EventSource reconnects. */
const maxBufferedBytes = () => envInt('TIMON_GENERAL_STREAM_MAX_BUFFERED_BYTES', 4 * 1024 * 1024);

let activeClients = 0;

export function generalStreamClients(): number {
  return activeClients;
}

/** `?after=` wins over `Last-Event-ID`; anything but a non-negative integer = live only. */
function resumeFrom(req: Request): number | null {
  const q = req.query?.after;
  const raw = typeof q === 'string' ? q : req.get('last-event-id') ?? undefined;
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
}

export function generalStreamHandler(req: Request, res: Response, ownerUserId: string, opts: GeneralStreamOptions): void {
  if (activeClients >= maxClients()) {
    res.set('Retry-After', '5');
    res.status(503).json(apiError('general_stream_full', 'too many General streams'));
    return;
  }
  activeClients += 1;
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  let closed = false;
  let ping: ReturnType<typeof setInterval> | null = null;
  let untrackDevice: (() => void) | null = null;
  let untrackSession: (() => void) | null = null;
  let unlisten: (() => void) | null = null;
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    activeClients -= 1;
    if (ping) clearInterval(ping);
    unlisten?.();
    untrackDevice?.();
    untrackSession?.();
  };
  const evict = (): void => { cleanup(); res.destroy(); };
  /** Still this owner's session; otherwise the stream ends here. */
  const stillOwner = (): boolean => {
    if (closed) return false;
    let current: string | null = null;
    try { current = opts.currentUser(); } catch { current = null; }
    if (current === ownerUserId) return true;
    evict();
    return false;
  };

  const write = (chunk: string): boolean => {
    if (closed) return false;
    try {
      res.write(chunk);
      if ((res.writableLength ?? 0) > maxBufferedBytes()) { evict(); return false; }
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  /** Highest id written: the next read starts after it, so nothing is sent twice. */
  let last = resumeFrom(req);
  const reset = (): void => {
    write(`event: general_reset\ndata: ${JSON.stringify({ kind: 'general_reset' })}\n\n`);
    // After a reset the client reloads the state; live events from now on still flow.
    last = generalStore.eventCursor(ownerUserId);
  };
  const flush = (): void => {
    if (closed || last === null) return;
    for (;;) {
      if (!stillOwner()) return;
      const { events, gap } = generalStore.eventsAfter(ownerUserId, last, replayLimit());
      if (gap) { reset(); return; }
      if (events.length === 0) return;
      for (const ev of events) {
        if (!write(`id: ${ev.id}\nevent: ${ev.kind}\ndata: ${JSON.stringify({ kind: ev.kind, id: ev.id, payload: ev.payload })}\n\n`)) return;
        last = ev.id;
      }
    }
  };

  // Listen before reading: an event committed between the replay and the subscription is not lost.
  unlisten = generalStore.onEvents((owner) => { if (owner === ownerUserId) flush(); });
  if (req.auth?.kind === 'device' && req.auth.deviceId) {
    untrackDevice = trackDeviceConnection(req.auth.deviceId, 'events', evict);
  }
  if (opts.sessionHash) untrackSession = trackSessionConnection(opts.sessionHash, evict);
  // `retry` keeps EventSource's reconnect calm; the comment opens the body for proxies.
  write(': open\nretry: 3000\n\n');
  // The hello comes before any replay (p13s7codex5 M5): the page checks whose stream it reads
  // before it applies a single event of it.
  write(`event: general_hello\ndata: ${JSON.stringify({ kind: 'general_hello', personId: ownerUserId })}\n\n`);
  if (last === null) last = generalStore.eventCursor(ownerUserId); // live only
  else flush();
  if (closed) return;
  ping = setInterval(() => { if (stillOwner()) write(': ping\n\n'); }, pingMs());
  ping.unref?.();

  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);
}
