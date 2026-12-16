/**
 * The one line on top of the cockpit that says what runs right now
 * (the person, 13/12/2026: "I see only that the General thinks"; again
 * 15/12/2026: up to four jobs ran under one General mission and the line named
 * one). Pure: it reads the same running missions the Jobs tab reads, so the
 * line and the tab never disagree, and it is tested headless. A helper
 * started outside Timon arrives on that same list, so it counts here
 * without a tile of its own.
 */
import type { PlaceBoard } from './places';
import { missionRunStart, workerJobHelpers, workerJobTitle, type WorkerJobMission } from './worker-jobs';

/** One running job: a helper of a mission, or a mission that runs no helper. */
export type ActivityItem = {
  /** Stable key: `helper:<task id>` or `mission:<mission id>`. */
  key: string;
  kind: 'helper' | 'mission';
  /** The agent whose mission it belongs to. */
  agent: string;
  /** Helper role (`subagent_type`); null for a mission. */
  role: string | null;
  /** What it does now: the helper's step or description, or the mission's title. */
  text: string;
  startedAt: number;
};

export type BoardActivity =
  | { kind: 'idle' }
  | {
      kind: 'busy';
      /** Every running job, newest first. Helpers and missions without helpers, never both for one mission. */
      items: ActivityItem[];
      /** Number of running jobs (`items.length`). */
      total: number;
      /** The newest job, the one the line describes. */
      latest: ActivityItem;
      /** Minutes since the newest job started. */
      minutes: number;
    };

/**
 * All running jobs. A mission that runs helpers counts through its helpers
 * (the mission itself is only their parent); a mission without helpers counts
 * once. The General's wake loop with no helper is no job, as in the Jobs tab.
 */
export function boardActivity(missions: readonly WorkerJobMission[], now: number): BoardActivity {
  const items: ActivityItem[] = [];
  for (const m of missions) {
    if (m.status && m.status !== 'running') continue;
    const helpers = workerJobHelpers(m);
    if (helpers.length > 0) {
      for (const h of helpers) {
        items.push({
          key: `helper:${h.taskId}`,
          kind: 'helper',
          agent: m.agent_name,
          role: h.role,
          text: h.step ?? h.description,
          startedAt: h.startedAt,
        });
      }
    } else if (m.source_channel !== 'wake') {
      items.push({
        key: `mission:${m.id}`,
        kind: 'mission',
        agent: m.agent_name,
        role: null,
        text: workerJobTitle(m, 60),
        // The turn running now, not the chat's first start (a chat from yesterday read "1332 min").
        startedAt: missionRunStart(m),
      });
    }
  }
  if (items.length === 0) return { kind: 'idle' };
  items.sort((a, b) => b.startedAt - a.startedAt || a.key.localeCompare(b.key));
  const latest = items[0]!;
  return {
    kind: 'busy',
    items,
    total: items.length,
    latest,
    minutes: Math.max(0, Math.floor((now - latest.startedAt) / 60_000)),
  };
}

/** Worker places taken out of the places the daemon offers. */
export type WorkerSeats = { used: number; total: number };

/**
 * "Worker x/y" from the daemon's place board (`GET /api/places`). Only the
 * worker places W1..W3 count: the General's place G does not, and neither do
 * helpers or an outside process, which take no place. A place taken is one
 * that works or idles under a mission. The total is what the daemon offers
 * now: a place past the person's ceiling or not set up is left out. Unknown
 * (no board, no worker place) is null, never 0.
 */
export function workerSeats(board: PlaceBoard | null): WorkerSeats | null {
  if (!board) return null;
  const workers = board.places.filter((p) => p.kind === 'worker');
  const offered = workers.filter(
    (p) => !(p.state === 'locked' && (p.lock?.cause === 'over_limit' || p.lock?.cause === 'not_configured')),
  );
  if (offered.length === 0) return null;
  return {
    used: offered.filter((p) => p.state === 'working' || p.state === 'idle').length,
    total: offered.length,
  };
}
