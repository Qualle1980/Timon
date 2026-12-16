/**
 * Which General conversation belongs to which project, so that opening a project in the cockpit
 * opens its last chat (`project_conversations`, n:m). A link is written when the main agent
 * creates the project, when a person opens a chat for it, and once for the past (`backfill`).
 *
 * Every write here is best effort: a failed link must never fail the start or the creation it
 * follows. The link is not `missions.memory_project`, which steers the memory of a whole mission.
 */
import type { Request } from 'express';
import { dbApi } from './db.js';
import { boardOwnerOfMainAgentRequest } from './board-focus.js';
import { isGeneralConversation } from './general-conversation.js';
import { mainAgentName } from './main-agent.js';
import { listProjects } from './projects.js';

/** Settings key: present = the one-time backfill ran to the end. */
export const PROJECT_CONVERSATIONS_BACKFILL_KEY = 'project_conversations.backfilled';

const SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Whether `slug` is shaped like a project slug. */
export function validProjectSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && SLUG_RE.test(slug);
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

/**
 * One-time fill for the conversations that exist already. Runs in small chunks with a pause
 * between them, so the daemon is never held up; the marker is written only after a full pass, so a
 * restart in the middle simply starts over (links are idempotent).
 */
export async function backfillProjectConversations(opts: { pauseMs?: number; chunk?: number } = {}): Promise<number> {
  if (dbApi.getAllSettings()[PROJECT_CONVERSATIONS_BACKFILL_KEY]) return 0;
  const agent = mainAgentName();
  if (!agent) return 0;
  const known = new Set(listProjects());
  const chunk = opts.chunk ?? BACKFILL_CHUNK;
  let linked = 0;
  let after = '';
  for (;;) {
    const ids = dbApi.listPlainConversationIdsAfter(agent, after, chunk);
    if (!ids.length) break;
    for (const id of ids) {
      after = id;
      try {
        if (!isGeneralConversation(id)) continue;
        for (const slug of projectsOfConversation(dbApi.listTimonToolCallPayloads(id), known)) {
          dbApi.linkProjectConversation(slug, id);
          linked += 1;
        }
      } catch (err) {
        console.warn(`[project-conversations] backfill skipped ${id.slice(0, 8)}: ${(err as Error).message}`);
      }
    }
    await new Promise((r) => setTimeout(r, opts.pauseMs ?? 50));
  }
  dbApi.setSetting(PROJECT_CONVERSATIONS_BACKFILL_KEY, String(Date.now()));
  if (linked > 0) console.log(`[project-conversations] ${linked} past conversation link(s) filled in, once`);
  return linked;
}

function parseMove(raw: string): { to?: unknown; reason?: unknown } | null {
  try { return JSON.parse(raw) as { to?: unknown; reason?: unknown } | null; } catch { return null; }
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
    const raw = dbApi.lastConversationMovePayload(current.id);
    if (!raw) return current;
    const move = parseMove(raw);
    if (!move || move.reason === 'person_new_chat' || typeof move.to !== 'string' || seen.has(move.to)) return current;
    const next = visible(move.to);
    if (!next) return current;
    seen.add(next.id);
    current = next;
  }
}
