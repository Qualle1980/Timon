/**
 * Which General conversation belongs to which project, so that opening a project in the cockpit
 * opens its last chat (`project_conversations`, n:m). A link is written when the main agent
 * creates the project, when a person opens a chat for it, on request (`setProjectConversation`), and
 * once for the past (`backfill`).
 *
 * Every other write here is best effort: a failed link must never fail the start or the creation
 * it follows. The link is not `missions.memory_project`, which steers the memory of a whole mission.
 */
import type { Request } from 'express';
import { dbApi, type LatestMissionCandidate } from './db.js';
import { boardOwnerOfMainAgentRequest } from './board-focus.js';
import { isGeneralConversation } from './general-conversation.js';
import { mainConversationRow } from './general-permission-ceiling.js';
import { mainAgentName } from './main-agent.js';
import { listProjects } from './projects.js';
import { bootStallMark } from './boot-stall-mark.js';
import type { DbViewer } from './users/owned.js';

/** Settings key: present = the one-time backfill ran to the end. */
export const PROJECT_CONVERSATIONS_BACKFILL_KEY = 'project_conversations.backfilled';
/** Settings key: the last conversation id the backfill finished, so a restart continues after it. */
export const PROJECT_CONVERSATIONS_BACKFILL_CURSOR_KEY = 'project_conversations.backfill_cursor';

/** How long the missions module waits before the first pass, and between passes that are not done. */
export const PROJECT_CONVERSATIONS_BACKFILL_DELAY_MS = 90_000;

const SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Whether `slug` is shaped like a project slug. */
export function validProjectSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && SLUG_RE.test(slug);
}

/**
 * Whether a chat may be filed under a project on request: a conversation with the General, and also
 * one Timon opened by itself to wake it (`wake`), which the General never counts as the person's own
 * chat but which holds their work all the same. Never a worker's mission, a task or a sub-mission.
 */
export function canFileConversation(missionId: string): boolean {
  if (isGeneralConversation(missionId)) return true;
  const mission = dbApi.getMission(missionId);
  return mission?.source_channel === 'wake' && mainConversationRow({ ...mission, source_channel: null }, mainAgentName);
}

export type ProjectConversationChange =
  | { ok: true; changed: boolean; projects: string[] }
  | { ok: false; reason: 'unknown_project' };

/**
 * Links `missionId` to `project` or takes it out of it, on an explicit request: unlike the best
 * effort writers below, the outcome is reported. Linking takes a project that exists and never
 * creates one; unlinking also takes a slug whose project is gone, so a stale link can be removed.
 * The caller has checked who may change this conversation. `projects`: its links afterwards.
 */
export function setProjectConversation(project: string, missionId: string, linked: boolean): ProjectConversationChange {
  if (!validProjectSlug(project)) return { ok: false, reason: 'unknown_project' };
  let changed: boolean;
  if (linked) {
    if (!listProjects().includes(project)) return { ok: false, reason: 'unknown_project' };
    changed = dbApi.linkProjectConversation(project, missionId);
  } else {
    changed = dbApi.unlinkProjectConversation(project, missionId);
    if (!changed && !listProjects().includes(project)) return { ok: false, reason: 'unknown_project' };
  }
  return { ok: true, changed, projects: dbApi.projectsOfConversation(missionId) };
}

/** Links `missionId` to `project`; never throws. */
export function linkProjectConversation(project: string, missionId: string): void {
  try {
    if (!validProjectSlug(project)) return;
    dbApi.linkProjectConversation(project, missionId);
  } catch (err) {
    console.warn(`[project-conversations] not linked ${project} -> ${missionId.slice(0, 8)}: ${(err as Error).message}`);
  }
}

/**
 * A mission of the main agent created `project` (its request carries the mission token): that
 * conversation now belongs to the project. Same condition as the board following the creation.
 */
export function linkProjectCreatedByMainAgent(req: Request, project: string): void {
  try {
    if (!boardOwnerOfMainAgentRequest(req)) return;
    const missionId = req.auth?.missionId;
    if (missionId && isGeneralConversation(missionId)) linkProjectConversation(project, missionId);
  } catch (err) {
    console.warn(`[project-conversations] creation of ${project} not linked: ${(err as Error).message}`);
  }
}

/** A person opened a chat for `project` with the main agent: link it. Never throws. */
export function linkStartedProjectChat(project: string | null, missionId: string): void {
  if (!project) return;
  try {
    if (isGeneralConversation(missionId)) linkProjectConversation(project, missionId);
  } catch (err) {
    console.warn(`[project-conversations] started chat not linked: ${(err as Error).message}`);
  }
}

type Block = { type?: unknown; name?: unknown; input?: unknown };

/** The `tool_use` blocks of one stored assistant row (a sub-agent's rows carry `parent_tool_use_id`). */
function toolUses(payload: string): Array<{ name: string; input: Record<string, unknown> }> {
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { return []; }
  const row = parsed as { parent_tool_use_id?: unknown; message?: { content?: unknown } } | null;
  if (!row || row.parent_tool_use_id || !Array.isArray(row.message?.content)) return [];
  const out: Array<{ name: string; input: Record<string, unknown> }> = [];
  for (const b of row.message.content as Block[]) {
    if (b?.type !== 'tool_use' || typeof b.name !== 'string') continue;
    const input = b.input && typeof b.input === 'object' ? b.input as Record<string, unknown> : {};
    out.push({ name: b.name, input });
  }
  return out;
}

/**
 * The project a past conversation belongs to: the slugs it created with `project_create`, else the
 * `project` argument its `mcp__timon__*` calls used most. Only known slugs count.
 */
export function projectsOfConversation(payloads: readonly string[], known: ReadonlySet<string>): string[] {
  const created = new Set<string>();
  const used = new Map<string, number>();
  for (const payload of payloads) {
    for (const use of toolUses(payload)) {
      if (use.name.endsWith('project_create')) {
        const slug = use.input.slug;
        if (typeof slug === 'string' && known.has(slug)) created.add(slug);
      } else if (use.name.startsWith('mcp__timon__')) {
        const project = use.input.project;
        if (typeof project === 'string' && known.has(project)) used.set(project, (used.get(project) ?? 0) + 1);
      }
    }
  }
  if (created.size) return [...created];
  let best: string | null = null;
  let bestCount = 0;
  for (const [slug, n] of used) if (n > bestCount) { best = slug; bestCount = n; }
  return best ? [best] : [];
}

const BACKFILL_CHUNK = 25;

/** `unreadable`: conversations this pass could not read. */
export type ProjectConversationBackfill = { linked: number; complete: boolean; unreadable: number };

/** Passes that met an unreadable conversation before the backfill ends without it. */
export const PROJECT_CONVERSATIONS_BACKFILL_TRIES = 3;

/**
 * One pass over conversations that exist already. Small chunks, and a yield after each one, so a
 * run of scans never holds the process. The cursor follows the conversations read, so a restart
 * continues there; it stops before the first one that could not be read, while the pass goes on
 * with the rest: one broken conversation must not keep the later ones unlinked. The done marker is
 * written only when every conversation was read, or on the `lastTry`, as a conversation that never
 * reads would otherwise be scanned forever. Links are idempotent.
 */
export async function backfillProjectConversations(opts: { pauseMs?: number; chunk?: number; lastTry?: boolean } = {}): Promise<ProjectConversationBackfill> {
  bootStallMark('project-conversations:backfill');
  try {
    if (dbApi.getAllSettings()[PROJECT_CONVERSATIONS_BACKFILL_KEY]) return { linked: 0, complete: true, unreadable: 0 };
    const agent = mainAgentName();
    if (!agent) return { linked: 0, complete: false, unreadable: 0 };
    const known = new Set(listProjects());
    const chunk = opts.chunk ?? BACKFILL_CHUNK;
    let linked = 0;
    let unreadable = 0;
    let after = dbApi.getAllSettings()[PROJECT_CONVERSATIONS_BACKFILL_CURSOR_KEY] ?? '';
    for (;;) {
      const ids = dbApi.listPlainConversationIdsAfter(agent, after, chunk);
      if (!ids.length) break;
      for (const id of ids) {
        try {
          if (isGeneralConversation(id)) {
            for (const slug of projectsOfConversation(dbApi.listTimonToolCallPayloads(id), known)) {
              dbApi.linkProjectConversation(slug, id);
              linked += 1;
            }
          }
        } catch (err) {
          console.warn(`[project-conversations] backfill could not read ${id.slice(0, 8)}: ${(err as Error).message}`);
          unreadable += 1;
        }
        after = id;
        if (unreadable === 0) dbApi.setSetting(PROJECT_CONVERSATIONS_BACKFILL_CURSOR_KEY, after);
        await new Promise((resolve) => setImmediate(resolve));
      }
      await new Promise((r) => setTimeout(r, opts.pauseMs ?? 50));
    }
    if (unreadable > 0 && !opts.lastTry) return { linked, complete: false, unreadable };
    dbApi.setSetting(PROJECT_CONVERSATIONS_BACKFILL_KEY, String(Date.now()));
    if (linked > 0) console.log(`[project-conversations] ${linked} past conversation link(s) filled in, once`);
    return { linked, complete: true, unreadable };
  } finally {
    bootStallMark(null);
  }
}

let backfillTimer: ReturnType<typeof setTimeout> | null = null;
let backfillToken = 0;

function clearBackfillTimer(): void {
  if (backfillTimer) clearTimeout(backfillTimer);
  backfillTimer = null;
}

/**
 * Runs the backfill after `delayMs`, and again after the same delay while it is not finished
 * (the main agent is not known yet, or a conversation could not be read; the latter at most
 * `PROJECT_CONVERSATIONS_BACKFILL_TRIES` times in all). The returned function
 * stops the loop, including a pass that is already running.
 */
export function armProjectConversationBackfill(delayMs = PROJECT_CONVERSATIONS_BACKFILL_DELAY_MS, failedPasses = 0): () => void {
  const token = ++backfillToken;
  clearBackfillTimer();
  const timer = setTimeout(() => {
    if (token !== backfillToken) return;
    backfillTimer = null;
    backfillProjectConversations({ lastTry: failedPasses + 1 >= PROJECT_CONVERSATIONS_BACKFILL_TRIES })
      .then((result) => {
        if (token !== backfillToken) return;
        // After the links themselves: a successor takes over what its predecessor has.
        if (result.complete) linkPastSuccessors();
        if (!result.complete) armProjectConversationBackfill(delayMs, failedPasses + (result.unreadable > 0 ? 1 : 0));
      })
      .catch((err: unknown) => {
        if (token !== backfillToken) return;
        console.warn(`[project-conversations] backfill failed: ${err instanceof Error ? err.message : String(err)}`);
        armProjectConversationBackfill(delayMs, failedPasses);
      });
  }, delayMs);
  timer.unref?.();
  backfillTimer = timer;
  return () => {
    backfillToken += 1;
    clearBackfillTimer();
  };
}

/** The conversation that carries on `missionId` after a real handover; null when there is none (or a person opened a new chat). */
function successorOf(missionId: string): string | null {
  const raw = dbApi.lastConversationMovePayload(missionId);
  if (!raw) return null;
  let move: { to?: unknown; reason?: unknown } | null;
  try { move = JSON.parse(raw) as typeof move; } catch { return null; }
  return move && move.reason !== 'person_new_chat' && typeof move.to === 'string' ? move.to : null;
}

/**
 * Follows a pick that was handed over (a real move, not a person's new chat) to its successor, so
 * the project opens the conversation that carries on. `visible` decides what the caller may read;
 * a cycle or an unreadable step ends the walk on the last readable conversation.
 */
export function followHandover<T extends { id: string }>(start: T, visible: (id: string) => T | undefined): T {
  const seen = new Set<string>([start.id]);
  let current = start;
  for (;;) {
    const to = successorOf(current.id);
    if (!to || seen.has(to)) return current;
    const next = visible(to);
    if (!next) return current;
    seen.add(next.id);
    current = next;
  }
}

/** Settings key: present = the successors of chats handed over in the past are linked. */
export const PROJECT_CONVERSATIONS_SUCCESSORS_KEY = 'project_conversations.successors_linked';

function successorsLinked(): boolean {
  return !!dbApi.getAllSettings()[PROJECT_CONVERSATIONS_SUCCESSORS_KEY];
}

/**
 * Once for the past: earlier versions handed a chat over to a new one, which got no link, so the
 * project's list would miss the very chat that carries its work on (today a chat keeps its id).
 * Only once, because a person may take a successor out of the project and it must stay out.
 */
export function linkPastSuccessors(): number {
  if (successorsLinked()) return 0;
  let linked = 0;
  for (const start of dbApi.listMovedProjectConversationIds()) {
    const projects = dbApi.projectsOfConversation(start);
    const seen = new Set([start]);
    for (let to = successorOf(start); to && !seen.has(to) && isGeneralConversation(to); to = successorOf(to)) {
      seen.add(to);
      for (const project of projects) if (dbApi.linkProjectConversation(project, to)) linked += 1;
    }
  }
  dbApi.setSetting(PROJECT_CONVERSATIONS_SUCCESSORS_KEY, String(Date.now()));
  return linked;
}

/** Whose chats of a project are asked for. */
export type ProjectChatScope = {
  /** The main agent: only conversations with it are filed under a project. */
  agent: string;
  /** What the caller may read at all; null: an internal job. */
  viewer: DbViewer | null;
  /** The account whose chats these are, null for chats without one. Absent (the daemon token): everything `viewer` may read. */
  ownerUserId?: string | null;
  /** Also the chats without an owner that `viewer` may read: worth reading, never written on. */
  unowned?: boolean;
  /** Only these chats count as the project's: a delivery leaves out those Timon opened to wake the General. */
  only?: (missionId: string) => boolean;
};

/** More linked chats than this and the oldest are left out. */
const PROJECT_CHAT_WINDOW = 2_000;

/** The chats of `project`, most recent activity first; those the account archived are left out. */
export function projectConversations(project: string, scope: ProjectChatScope): LatestMissionCandidate[] {
  const { agent, viewer, ownerUserId, unowned, only } = scope;
  const listed = dbApi.listLatestMissionCandidates(agent, viewer, PROJECT_CHAT_WINDOW, ownerUserId ?? undefined, project);
  const rows = only ? listed.filter((row) => only(row.id)) : listed;
  if (ownerUserId === undefined) return rows;
  return rows.filter((row) => row.owner_user_id === ownerUserId || (unowned === true && row.owner_user_id === null));
}

/**
 * The main chat of a project: the one its owner pinned, else the one with the latest activity,
 * and in either case the conversation that carried it on after a handover. Never an archived chat
 * and never one of another account. Undefined: the project has no chat yet.
 *
 * The one answer to "where does this project talk": the cockpit opens it, and whoever delivers
 * something to a project asks here too (`{ agent, viewer: null, ownerUserId }`).
 */
export function mainProjectConversation(project: string, scope: ProjectChatScope): LatestMissionCandidate | undefined {
  const rows = projectConversations(project, { ...scope, unowned: false });
  const start = rows.find((row) => row.pinned === 1) ?? rows[0];
  if (!start) return undefined;
  const linked = new Map(rows.map((row) => [row.id, row] as const));
  // A successor that is not linked was taken out of the project on purpose, unless the links of
  // the past are not filled in yet.
  const past = !successorsLinked();
  return followHandover(start, (id) => {
    const known = linked.get(id);
    if (known || !past) return known;
    const row = dbApi.getMission(id, scope.viewer);
    if (!row || (scope.ownerUserId !== undefined && row.owner_user_id !== scope.ownerUserId)) return undefined;
    if (scope.only && !scope.only(id)) return undefined;
    if (dbApi.missionArchivedAt(scope.ownerUserId, id) !== null) return undefined;
    return {
      id: row.id, agent_name: row.agent_name, status: row.status, started_at: row.started_at,
      source_channel: row.source_channel ?? null, last_event_at: dbApi.lastEventAt(id) ?? null,
      owner_user_id: row.owner_user_id, pinned: row.pinned,
    };
  });
}

/** One chat of a project, as an agent or a person reads the list. */
export type ProjectChatInfo = {
  mission_id: string;
  title: string;
  started_at: string;
  last_activity_at: string;
  running: boolean;
  /** The project's main chat for this owner. */
  main: boolean;
  /** The stored summary (`summary.ts`), cut; null when none was ever made. Nothing is generated here. */
  summary: string | null;
};

export type ProjectChatList = { chats: ProjectChatInfo[]; total: number };

const CHAT_TITLE_CHARS = 80;
const CHAT_SUMMARY_CHARS = 600;

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}\u2026` : flat;
}

/** The chats of `project` with their names, most recent activity first, at most `limit`. */
export function projectChats(project: string, scope: ProjectChatScope, limit: number): ProjectChatList {
  const rows = projectConversations(project, scope);
  const main = mainProjectConversation(project, scope)?.id;
  const chats = rows.slice(0, limit).map((row) => {
    const mission = dbApi.getMission(row.id, scope.viewer);
    return {
      mission_id: row.id,
      title: oneLine(mission?.title || mission?.mission || row.id, CHAT_TITLE_CHARS),
      started_at: new Date(row.started_at).toISOString(),
      last_activity_at: new Date(row.last_event_at ?? row.started_at).toISOString(),
      running: row.status === 'running',
      main: row.id === main,
      summary: mission?.summary ? oneLine(mission.summary, CHAT_SUMMARY_CHARS) : null,
    };
  });
  return { chats, total: rows.length };
}
