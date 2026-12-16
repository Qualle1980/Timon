/**
 * The "Waiting on you" widget's rows, as a pure function: one row per mission
 * whose permission card is still open, the longest wait first.
 *
 * Two existing reads feed it. The mission list flags each mission with the
 * earliest open card (`pending_action_id`, `pending_action_at`); the open
 * cards themselves (`/api/ui/permissions`) carry the tool. Either one is
 * enough to say a mission waits: the list stops at its page, and a card
 * raised between the two reads is in one of them only.
 *
 * A mission carries no project of its own: it follows its agent's, the rule
 * of the task queue (`queue-rail-filter.ts`).
 */
import { ALL_FILTER } from './kanban-filters';

export type ApprovalMission = {
  id: string;
  agent_name: string;
  pending_action_id?: string | null;
  pending_action_at?: number | null;
  title?: string | null;
  /**
   * Projects this conversation is linked to (`project_conversations`). A
   * General belongs to no agent project; its open question still shows when
   * one of these projects is chosen (Package 0).
   */
  conversation_projects?: readonly string[] | null;
};

export type ApprovalCard = {
  id: string;
  mission_id: string;
  agent?: string | null;
  tool_name?: string | null;
  created_at?: number | null;
};

export type PendingApprovalRow = {
  missionId: string;
  agent: string;
  /** The tool of the card the mission waits on; null while only the list knows of it. */
  tool: string | null;
  /** When the oldest open card was raised (ms). */
  since: number;
  /** Open cards of the mission, at least one. */
  count: number;
  title: string | null;
};

/**
 * `slug` is the project to keep; `ALL_FILTER` (or null) keeps everything. An
 * agent absent from `projectByAgent` belongs to no project and is hidden while
 * a project is selected — unless its conversation is linked to that project
 * (`conversation_projects` / `project_conversations`).
 */
export function pendingApprovalRows(
  missions: readonly ApprovalMission[],
  cards: readonly ApprovalCard[],
  projectByAgent: ReadonlyMap<string, string | null>,
  slug: string | null,
): PendingApprovalRow[] {
  const cardsByMission = new Map<string, ApprovalCard[]>();
  for (const c of cards) {
    if (!c.mission_id) continue;
    const list = cardsByMission.get(c.mission_id);
    if (list) list.push(c);
    else cardsByMission.set(c.mission_id, [c]);
  }

  const conversationProjects = new Map<string, readonly string[]>();
  for (const m of missions) {
    if (m.conversation_projects?.length) conversationProjects.set(m.id, m.conversation_projects);
  }

  const rows: PendingApprovalRow[] = [];
  const seen = new Set<string>();
  const push = (missionId: string, agent: string, flagged: { id?: string | null; at?: number | null }, title: string | null) => {
    const own = [...(cardsByMission.get(missionId) ?? [])].sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
    if (own.length === 0 && !flagged.id) return;
    const pointed = own.find((c) => c.id === flagged.id) ?? own[0];
    const times = [flagged.at, ...own.map((c) => c.created_at)].filter((n): n is number => typeof n === 'number');
    rows.push({
      missionId,
      agent,
      tool: pointed?.tool_name || null,
      since: times.length ? Math.min(...times) : 0,
      count: Math.max(own.length, 1),
      title,
    });
  };

  for (const m of missions) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    push(m.id, m.agent_name, { id: m.pending_action_id, at: m.pending_action_at }, m.title || null);
  }
  for (const [missionId, own] of cardsByMission) {
    if (seen.has(missionId)) continue;
    const agent = own.find((c) => c.agent)?.agent;
    if (!agent) continue;
    seen.add(missionId);
    push(missionId, agent, {}, null);
  }

  const keep = !slug || slug === ALL_FILTER
    ? rows
    : rows.filter((r) => {
      if ((projectByAgent.get(r.agent) ?? null) === slug) return true;
      return (conversationProjects.get(r.missionId) ?? []).includes(slug);
    });
  return keep.sort((a, b) => a.since - b.since || a.missionId.localeCompare(b.missionId));
}
