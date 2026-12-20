/**
 * Pure grouping and ordering for the Agents list view.
 *
 * Groups by project (no project → the General group). Inside a group: main
 * and lead agents first, then by last activity (newest first), then by name.
 */

import { compareText } from '@/lib/intl';

export type AgentListRow = {
  name: string;
  role?: string | null;
  project?: string | null;
  model?: string | null;
  reports_to?: string | null;
  emoji?: string | null;
  color?: string | null;
  icon_url?: string | null;
  look?: unknown;
  avatar?: unknown;
  main?: boolean;
  /** True for the install's main agent or a project/pole lead (orchestrator). */
  isLead: boolean;
  status: string;
  lastAction: string;
  /** Milliseconds; higher = more recent. Missing sorts after dated rows. */
  lastActivityAt: number;
  /** Read and written by its last missions, together. */
  tokens: number;
};

export type AgentListGroup = {
  /** Project slug, or `null` for agents with no project (General). */
  project: string | null;
  agents: AgentListRow[];
};

function isLeadFirst(a: AgentListRow, b: AgentListRow): number {
  const aRank = a.main || a.isLead ? 0 : 1;
  const bRank = b.main || b.isLead ? 0 : 1;
  if (aRank !== bRank) return aRank - bRank;
  // Among leads, the flagged main agent stays first.
  if (a.main !== b.main) return a.main ? -1 : 1;
  return 0;
}

function compareRows(a: AgentListRow, b: AgentListRow): number {
  const lead = isLeadFirst(a, b);
  if (lead !== 0) return lead;
  if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
  return compareText(a.name, b.name);
}

/**
 * Groups agents by project and orders each group. `null` project is its own
 * group (General). Groups: General first, then projects by slug.
 */
export function groupAgentsForList(agents: readonly AgentListRow[]): AgentListGroup[] {
  const byProject = new Map<string | null, AgentListRow[]>();
  for (const agent of agents) {
    const key = agent.project?.trim() ? agent.project.trim() : null;
    const bucket = byProject.get(key);
    if (bucket) bucket.push(agent);
    else byProject.set(key, [agent]);
  }
  const projects = [...byProject.keys()].filter((key): key is string => key !== null).sort(compareText);
  const order: Array<string | null> = byProject.has(null) ? [null, ...projects] : projects;
  return order.map((project) => ({
    project,
    agents: [...(byProject.get(project) ?? [])].sort(compareRows),
  }));
}

/** Whether an agent counts as a lead for list ordering (role, never the name). */
export function agentIsListLead(agent: {
  main?: boolean;
  role?: string | null;
  leadOfProject?: boolean;
}): boolean {
  if (agent.main === true) return true;
  if (agent.leadOfProject === true) return true;
  return agent.role === 'orchestrator';
}
