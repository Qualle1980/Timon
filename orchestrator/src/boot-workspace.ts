/**
 * Whether the daemon has finished the work the first cockpit view needs:
 * the project list and the General's current conversation with its first page
 * of events, plus a responsive event loop. The desktop gate reads this through
 * `/api/health` (`workspace`).
 *
 * Not tied to reconcile, worktree-gc or the vault warm-ups: those run after
 * this flag (or after a short deferral limit).
 */
import { listProjects, readMeta, autoColorFor } from './projects.js';
import { mainAgentName } from './main-agent.js';
import { dbApi } from './db.js';
import { readHistoryPage } from './mission-history-page.js';
import { releaseBootWork } from './deferred-boot.js';

/** Same pick as `GET /api/missions/latest` (first running, else most recent). */
function pickLatestMission<T extends { id: string }>(
  candidates: readonly T[],
  running: (id: string) => boolean,
): T | undefined {
  return candidates.find((m) => running(m.id)) ?? candidates[0];
}

/** Same page size the chat opens on (`CHAT_HISTORY_PAGE` in the app). */
export const FIRST_VIEW_HISTORY_TAIL = 300;

/** Two consecutive ticks within this bound mean the event loop answers again. */
export const EVENT_LOOP_TICK_MS = 50;
export const EVENT_LOOP_TICK_SLACK_MS = 100;

let workspaceReady = false;

export function markWorkspaceReady(): void {
  if (workspaceReady) return;
  workspaceReady = true;
  releaseBootWork();
}

export function isWorkspaceReady(): boolean {
  return workspaceReady;
}

/** Tests only: a fresh boot must start unreadied. */
export function resetWorkspaceReadyForTests(): void {
  workspaceReady = false;
}

export type FirstViewPrimeDeps = {
  mark?: (step: string | null) => void;
  /** When there is no main agent / no conversation yet, still succeed. */
  now?: () => number;
};

/**
 * The same reads the cockpit's first requests use: project list, then the
 * General's current (or latest) conversation and its first history page.
 * Empty installs (no project, no chat) finish at once.
 */
export function readFirstViewData(): {
  projects: number;
  missionId: string | null;
  events: number;
} {
  const slugs = listProjects();
  for (const slug of slugs) {
    const meta = readMeta(slug);
    // Touch the same fields the route returns so a cold meta/cache pays here.
    void (meta.color || autoColorFor(meta.name || slug));
  }
  let missionId: string | null = null;
  let events = 0;
  let agent: string | null = null;
  try { agent = mainAgentName(); } catch { agent = null; }
  if (agent) {
    const current = dbApi.currentMainConversation(null);
    const pointed = current ? dbApi.getMission(current) : undefined;
    const pick = (pointed && pointed.agent_name.toLowerCase() === agent.toLowerCase() ? pointed : undefined)
      ?? pickLatestMission(dbApi.listLatestMissionCandidates(agent), () => false);
    if (pick) {
      missionId = pick.id;
      const page = readHistoryPage(pick.id, { tail: FIRST_VIEW_HISTORY_TAIL, before: null });
      events = page.rows.length;
    }
  }
  return { projects: slugs.length, missionId, events };
}

/**
 * Wait until two consecutive interval ticks fire close to on time.
 */
export function waitForEventLoopTicks(opts: {
  tickMs?: number;
  slackMs?: number;
  needed?: number;
  mark?: (step: string | null) => void;
}): Promise<void> {
  const tickMs = opts.tickMs ?? EVENT_LOOP_TICK_MS;
  const slackMs = opts.slackMs ?? EVENT_LOOP_TICK_SLACK_MS;
  const needed = opts.needed ?? 2;
  return new Promise((resolve) => {
    opts.mark?.('event-loop');
    let last = Date.now();
    let ok = 0;
    // Not unref'd: the caller awaits this and it ends itself (Wrong: the loop drains first and the prime never settles).
    const timer = setInterval(() => {
      const now = Date.now();
      const gap = now - last;
      last = now;
      if (gap <= tickMs + slackMs) ok += 1;
      else ok = 0;
      if (ok >= needed) {
        clearInterval(timer);
        opts.mark?.(null);
        resolve();
      }
    }, tickMs);
  });
}

/**
 * Prime the first view, then mark the workspace ready. Failures still mark
 * ready: the 90 s desktop gate is the last resort, never a trap here.
 */
export async function primeFirstView(deps: FirstViewPrimeDeps = {}): Promise<void> {
  const mark = deps.mark;
  try {
    mark?.('first-view:projects');
    const data = readFirstViewData();
    mark?.('first-view:conversation');
    // The conversation and its page were already read inside readFirstViewData;
    // keep a distinct mark so a stall names the stretch.
    if (data.missionId) {
      mark?.('first-view:history');
    }
    await waitForEventLoopTicks({ mark });
  } catch (err) {
    console.warn(`[timon] first-view prime failed: ${(err as Error).message}`);
  } finally {
    mark?.(null);
    markWorkspaceReady();
  }
}
